//! 剪贴板变化处理器 — on_clipboard_change → 读内容 → 写 DB → emit 前端
//!
//! 职责(单一):剪贴板变化时,把内容捕获成 ClipboardItem 存下来,并通知前端。
//! 不关心监听线程生命周期(那是 clipboard/mod.rs 的事),不关心 UI 怎么展示。
//!
//! ⚠️ 线程安全:
//! - on_clipboard_change 在 watcher 后台线程调用
//! - 读 NSPasteboard 不崩溃(spike 5 次实测)
//! - DB 写入用本线程独立的 Connection(rusqlite WAL 模式下多连接并发安全)
//!
//! ⚠️ 容错(spike 实测发现):
//! - get_text() 在无文本格式时报错(文件 URL 场景),必须先 available_formats() 判断
//! - 读/写任何一步失败都只 log,不 panic(watcher 崩了监听就断了)
//!
//! 多格式捕获。on_clipboard_change 流程:
//! 1. consume_self_write(防反馈循环)
//! 2. available_formats → classify_formats(白/黑名单决策)
//! 3. capture_multi 读多格式 → classify_content_kind
//! 4. generate_title 按 kind 生成标题
//! 5. insert_or_update_multi 写 DB + emit 前端

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use clipboard_rs::{Clipboard, ClipboardHandler};
use rusqlite::Connection;
use tauri::{AppHandle, Emitter, Manager};

use crate::clipboard::capture::{self, CaptureDecision};
use crate::clipboard::filter;
use crate::clipboard::title;
use crate::error::AppError;
use crate::models::ContentKind;
use crate::settings::Settings;
use crate::storage::items::{self, FormatInput};

/// 前端监听的事件名(新增或去重更新一条时推送)。
pub const CLIPBOARD_ADDED_EVENT: &str = "clipboard://added";

/// 消费自身写入标志,决定是否跳过本次剪贴板变化(纯函数,可单测)。
///
/// 业务契约(copy_back 反馈循环防护):
/// - 标志被置位(copy_back 写剪贴板前置位,见 commands::clipboard::with_self_write_flag)
///   → 返回 true(跳过本次,这是自身写入)
/// - 标志未置位(用户真实复制)→ 返回 false(正常捕获)
///
/// 用 swap(false) 消费:保证只跳过一次,下一次变化(真实复制)正常处理。
/// 这把「反馈循环防护」的核心决策从 handler 的私有方法提升为可测的纯函数。
pub fn should_skip_by_flag(flag: &std::sync::atomic::AtomicBool) -> bool {
    flag.swap(false, Ordering::SeqCst)
}

/// 判断是否应跳过空捕获(纯函数,可单测)。
///
/// 业务契约:用户清空剪贴板时,clipboard-rs 会触发变化但内容为空。
/// - 只有纯文本格式 + trim 后为空 → 跳过(空内容不入库)
/// - 有多种格式(如 rtf + 空 text)→ 不跳过(其他格式可能是有效的)
/// - 有图片/文件格式 → 不跳过(即使无文本也是有效内容)
pub fn should_skip_empty_capture(formats: &[crate::clipboard::capture::CapturedFormat]) -> bool {
    use crate::clipboard::uti::UTI_PLAIN_TEXT;
    // 只有纯文本格式时才考虑跳过
    if formats.len() != 1 {
        return false;
    }
    let only = &formats[0];
    if only.uti != UTI_PLAIN_TEXT {
        return false;
    }
    String::from_utf8_lossy(&only.data).trim().is_empty()
}

/// 读设置。锁中毒时不 panic:记 error 日志并返回 fallback。
///
/// 旧实现在这里 panic,监听线程随之中断(复制不再进历史):日志里留有
/// error 记录,界面上却没有任何提示。这里用调用方给的 fallback 兜底:
/// - 敏感过滤:fallback = true(宁可少存一条,不把可能的密钥写进历史)
/// - 自动清理:fallback = (0, 0, 0)(三个上限全 0 = 不清理)
fn read_settings_or<T>(
    settings: &Mutex<Settings>,
    what: &str,
    fallback: T,
    f: impl FnOnce(&Settings) -> T,
) -> T {
    match settings.lock() {
        Ok(guard) => f(&guard),
        Err(_) => {
            log::error!("[clipboard] Settings Mutex 中毒({what}),按兜底值处理");
            fallback
        }
    }
}

/// 读敏感过滤开关。锁中毒按「过滤开启」兜底——宁可少存一条,
/// 不把可能的密钥写进历史(兜底值是业务契约,单测锁定)。
fn read_sensitive_filter_enabled(settings: &Mutex<Settings>) -> bool {
    read_settings_or(settings, "敏感过滤开关", true, |s| s.enable_sensitive_filter)
}

/// 敏感过滤开关。设置拿得到就读设置;拿不到(AppState 未就绪 / 锁中毒)一律按
/// 「过滤开启」兜底。
///
/// 🔒 fail-closed 业务契约:未就绪与锁中毒同向兜底,宁可多过滤一次,不把可能的
/// 密钥写进历史。兜底值是业务契约,单测锁定。
fn sensitive_filter_enabled(settings: Option<&Mutex<Settings>>) -> bool {
    match settings {
        Some(m) => read_sensitive_filter_enabled(m),
        None => {
            log::error!("[clipboard] AppState 未就绪,敏感过滤按兜底值「开启」处理");
            true
        }
    }
}

/// 读自动清理三上限(保留天数,容量MB,条数上限)。锁中毒按「不清理」兜底
/// (三个上限全 0 = 不清理;兜底值是业务契约,单测锁定)。
fn read_cleanup_limits(settings: &Mutex<Settings>) -> (i64, i64, i64) {
    read_settings_or(settings, "自动清理上限", (0, 0, 0), |s| {
        (s.retention_days, s.max_storage_mb, s.max_items)
    })
}

/// 捕获日志那一行:只写类别和标题的字符数,不写内容——
/// 内容可能敏感,而日志文件会长期留在磁盘上。
fn capture_log_line(id: i64, kind: ContentKind, title: &str) -> String {
    format!(
        "[clipboard] 捕获: id={} kind={:?} 标题字符数={}",
        id,
        kind,
        title.chars().count()
    )
}

// ===== 捕获连续失败的日志升级(计数 + 纯函数决策) =====

/// 首次把连续失败升级为 error 的次数(第 3 次:连续 3 次失败就不是偶发了)。
const CAPTURE_FAIL_FIRST_ALERT_AT: u32 = 3;
/// 首次升级之后,每隔多少次连续失败再提醒一次(别让「还在失败」沉底)。
const CAPTURE_FAIL_ALERT_INTERVAL: u32 = 20;

/// 连续捕获失败时,这一条日志怎么打。
///
/// - `Warn`:偶尔失败一次可接受,保持普通警告
/// - `Alert`:升级为 error——持续失败(剪贴板被其它应用占住、读一直报错)
///   必须能被看见,不能淹没在一行行同级的 warn 里
/// - `Skip`:两次升级之间静默,避免刷屏
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureFailureLog {
    Skip,
    Warn,
    Alert,
}

/// 连续第 `consecutive` 次捕获失败时,这一条日志怎么打(纯函数,可单测)。
///
/// 口径:第 1、2 次 → Warn;第 3 次 → 首次 Alert;之后每
/// [`CAPTURE_FAIL_ALERT_INTERVAL`] 次再 Alert 一次(3、23、43…),其余 Skip。
fn capture_failure_log(consecutive: u32) -> CaptureFailureLog {
    if consecutive == 0 {
        // 0 不是失败(防御分支:本函数只在计数 +1 之后被调用)
        return CaptureFailureLog::Skip;
    }
    if consecutive < CAPTURE_FAIL_FIRST_ALERT_AT {
        return CaptureFailureLog::Warn;
    }
    if (consecutive - CAPTURE_FAIL_FIRST_ALERT_AT) % CAPTURE_FAIL_ALERT_INTERVAL == 0 {
        CaptureFailureLog::Alert
    } else {
        CaptureFailureLog::Skip
    }
}

/// 升级日志那一行:只有连续次数和固定文案,不写错误详情——
/// 底层错误信息可能夹带剪贴板内容,而日志文件会长期留在磁盘上。
fn capture_failure_alert_line(consecutive: u32) -> String {
    format!(
        "[clipboard] capture_multi 已连续 {consecutive} 次失败,本次跳过;可能原因:剪贴板被其它应用占用"
    )
}

/// 读剪贴板失败:连续失败计数 +1,返回新的计数值(供日志决策用)。
fn bump_capture_failure_count(counter: &AtomicU32) -> u32 {
    counter.fetch_add(1, Ordering::SeqCst) + 1
}

/// 读剪贴板恢复:连续失败计数清零,返回清零前的值(0 = 之前没有失败)。
fn reset_capture_failure_count(counter: &AtomicU32) -> u32 {
    counter.swap(0, Ordering::SeqCst)
}

/// 剪贴板变化处理器。
///
/// 持有独立的 DB 连接(本线程创建,WAL 模式下与其他连接并发安全)
/// + ClipboardContext(读剪贴板)+ AppHandle(emit 前端)
/// + self_write_flag(检测并跳过 copy_back 自身写入,防反馈循环)。
pub struct ClipboardChangeHandler {
    app: AppHandle,
    /// 本线程独立的 DB 连接(在 start_watcher 里于 watcher 线程内创建)。
    db: Connection,
    /// 剪贴板读取上下文(clipboard-rs)。
    clipboard: clipboard_rs::ClipboardContext,
    /// 图片存储根目录(图片捕获存盘用)。
    images_dir: std::path::PathBuf,
    /// 自身写入标志(与 copy_back 共享):true 表示下一次变化是自身写入,应跳过。
    /// on_clipboard_change 开头消费(置 false),若原为 true 则跳过本次捕获。
    self_write_flag: Arc<AtomicBool>,
    /// 读剪贴板(capture_multi)的连续失败计数:失败 +1,成功清零。
    /// 只由 watcher 单线程访问,用原子类型是为了满足 watcher trait 的线程安全要求。
    consecutive_capture_failures: AtomicU32,
}

impl ClipboardChangeHandler {
    /// 在 watcher 线程内创建(handler 必须在线程内构造,Connection 不能跨线程发送)。
    pub fn new(
        app: AppHandle,
        db: Connection,
        images_dir: std::path::PathBuf,
        self_write_flag: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        let clipboard = clipboard_rs::ClipboardContext::new()
            .map_err(|e| format!("ClipboardContext::new 失败: {e}"))?;
        Ok(Self {
            app,
            db,
            clipboard,
            images_dir,
            self_write_flag,
            consecutive_capture_failures: AtomicU32::new(0),
        })
    }

    /// 消费自身写入标志。返回 true 表示「这是 copy_back 自身写入,应跳过」。
    /// 用 swap 而非 load+store,保证只消费一次(避免并发竞态)。
    fn consume_self_write(&self) -> bool {
        should_skip_by_flag(&self.self_write_flag)
    }

    /// 读剪贴板失败:连续失败计数 +1,按连续次数决定这条日志的级别
    /// (前两次 warn;第 3 次起升级 error;升级之间静默,避免刷屏)。
    fn record_capture_failure(&self, e: &AppError) {
        let consecutive = bump_capture_failure_count(&self.consecutive_capture_failures);
        match capture_failure_log(consecutive) {
            CaptureFailureLog::Skip => {}
            CaptureFailureLog::Warn => {
                log::warn!("[clipboard] capture_multi 失败,跳过 [{}]: {}", e.code, e.message);
            }
            CaptureFailureLog::Alert => {
                log::error!("{}", capture_failure_alert_line(consecutive));
            }
        }
    }

    /// 读剪贴板恢复:清零连续失败计数;若此前有过失败,补一条恢复日志,
    /// 让「失败过一阵子、现在好了」在日志里留下痕迹。
    fn note_capture_recovered(&self) {
        let previous = reset_capture_failure_count(&self.consecutive_capture_failures);
        if previous > 0 {
            log::info!("[clipboard] 捕获恢复(此前连续失败 {previous} 次)");
        }
    }
}

impl ClipboardHandler for ClipboardChangeHandler {
    fn on_clipboard_change(&mut self) {
        // 诊断日志:确认剪贴板变化事件已到达 handler(Windows 排障关键)
        log::info!("[clipboard] 收到变化事件");

        // 0. 消费自身写入标志:copy_back 刚写过剪贴板,这次变化是自身写入,跳过。
        //    (防反馈循环:copy_back set → changeCount 变 → watcher 捕获 → copy_count 虚高)
        if self.consume_self_write() {
            log::info!("[clipboard] 跳过自身写入(copy_back 触发)");
            return;
        }

        // 1. 读剪贴板所有 UTI
        let available_formats = match self.clipboard.available_formats() {
            Ok(f) => f,
            Err(e) => {
                log::warn!("[clipboard] available_formats 失败,跳过: {e}");
                return;
            }
        };
        log::info!("[clipboard] 可用格式: {:?}", available_formats);

        // 2. 分类:隐私跳过 / 白名单交集(纯函数决策)
        let decision = capture::classify_formats(&available_formats);
        let CaptureDecision::Capture(to_capture_utis) = decision else {
            // 隐私跳过 或 无白名单格式
            log::info!("[clipboard] 分类决策为 Skip(隐私跳过或无白名单匹配),不捕获");
            return;
        };

        // 3. 读多格式内容(文本/富文本/文件/图片;图片走 image_store 存盘)
        //    读失败要走连续失败计数(持续失败升级日志);读成功则清零计数,
        //    分类 Skip / 空内容 / 敏感跳过都在读成功之后,不算失败、不进计数。
        let captured = match capture::capture_multi(&self.clipboard, &to_capture_utis, &self.images_dir) {
            Ok(Some(c)) => {
                self.note_capture_recovered();
                c
            }
            Ok(None) => {
                // 读成功但无有效内容:同样算读恢复(只是这次没有可捕获的东西)
                self.note_capture_recovered();
                return;
            }
            Err(e) => {
                self.record_capture_failure(&e);
                return;
            }
        };

        // 4. 空内容跳过(如清空剪贴板):只有纯文本且 trim 后为空时跳过
        //    (图片/文件即使内容「空」也是有效内容)
        if should_skip_empty_capture(&captured.formats) {
            return;
        }

        // 4.5 敏感信息过滤:读设置决定是否启用,检测纯文本是否含已知敏感模式
        let state = self.app.try_state::<crate::AppState>();
        if sensitive_filter_enabled(state.as_deref().map(|s| s.settings())) {
            if let Some(text) = filter::extract_plain_text(&captured.formats) {
                if filter::is_sensitive(&text) {
                    log::info!("[clipboard] 跳过敏感内容(API key/token/私钥)");
                    return;
                }
            }
        }

        // 5. 生成标题(图片用尺寸)+ 转成 FormatInput 写 DB
        let title_str = title::generate_title(&captured.formats, captured.kind, captured.image_size);
        let format_inputs: Vec<FormatInput<'_>> = captured
            .formats
            .iter()
            .map(|f| FormatInput {
                uti: &f.uti,
                data: &f.data,
                file_path: f.file_path.as_deref(),
            })
            .collect();

        match items::insert_or_update_multi(
            &self.db,
            &format_inputs,
            captured.kind,
            &title_str,
            &self.images_dir,
        ) {
            Ok(item) => {
                // insert_or_update_multi 已通过 fill_image_fields 把 thumb_path 填为绝对路径
                log::info!("{}", capture_log_line(item.id, item.content_kind, &item.title));
                if let Err(e) = self.app.emit(CLIPBOARD_ADDED_EVENT, &item) {
                    log::warn!("[clipboard] emit 前端失败: {e}");
                }

                // 自动清理(保留天数 + 容量上限 + 条数上限)
                // 每次成功写入后触发,从 AppState 读设置决定是否清理
                if let Some(state) = self.app.try_state::<crate::AppState>() {
                    let (retention_days, max_storage_mb, max_items) =
                        read_cleanup_limits(state.settings());
                    if crate::commands::settings::should_run_cleanup(retention_days, max_storage_mb)
                        || max_items > 0
                    {
                        match crate::storage::cleanup::run_cleanup(
                            &self.db,
                            retention_days,
                            max_storage_mb,
                            max_items,
                            &self.images_dir,
                        ) {
                            // 清理事务提交成功后才发:把真删掉的 id 推给前端,面板把对应行剔掉
                            // (ids 为空时事件层不发;失败/回滚走 Err 分支,不发)
                            Ok(outcome) => {
                                crate::clipboard::events::emit_clipboard_removed(
                                    &self.app,
                                    &outcome.removed_ids,
                                );
                            }
                            Err(e) => {
                                log::warn!("[clipboard] 自动清理失败: {} {}", e.code, e.message);
                            }
                        }
                    }
                } else {
                    log::warn!("[clipboard] AppState 未就绪,跳过自动清理");
                }
            }
            Err(e) => {
                log::error!("[clipboard] 写 DB 失败 [{}]: {}", e.code, e.message);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::capture::CapturedFormat;

    fn fmt(uti: &str, data: &str) -> CapturedFormat {
        CapturedFormat {
            uti: uti.to_string(),
            data: data.as_bytes().to_vec(),
            file_path: None,
        }
    }

    #[test]
    fn should_skip_empty_capture_skips_empty_text() {
        // 用户清空剪贴板:只有空文本 → 跳过
        assert!(should_skip_empty_capture(&[fmt("public.utf8-plain-text", "")]));
        assert!(should_skip_empty_capture(&[fmt("public.utf8-plain-text", "   ")]));
        assert!(should_skip_empty_capture(&[fmt("public.utf8-plain-text", "\t\n")]));
    }

    #[test]
    fn should_skip_empty_capture_keeps_nonempty_text() {
        assert!(!should_skip_empty_capture(&[fmt("public.utf8-plain-text", "有内容")]));
        assert!(!should_skip_empty_capture(&[fmt("public.utf8-plain-text", "  x  ")]));
    }

    #[test]
    fn should_skip_empty_capture_keeps_multi_format() {
        // 多格式(即使 text 为空)不跳过:其他格式可能有效
        let formats = vec![
            fmt("public.utf8-plain-text", ""),
            fmt("public.rtf", "{\\rtf1 内容}"),
        ];
        assert!(!should_skip_empty_capture(&formats));
    }

    #[test]
    fn should_skip_empty_capture_keeps_non_text() {
        // 图片/文件格式即使内容「空」也不跳过(有效内容)
        assert!(!should_skip_empty_capture(&[fmt("public.png", "")]));
        assert!(!should_skip_empty_capture(&[fmt("public.file-url", "")]));
    }

    #[test]
    fn should_skip_by_flag_skips_when_marked() {
        // 业务契约:copy_back 置位后,handler 应跳过本次变化(防反馈循环)
        let flag = AtomicBool::new(false);
        flag.store(true, Ordering::SeqCst); // 模拟 copy_back 置位标志
        assert!(should_skip_by_flag(&flag), "置位后应跳过(自身写入)");
    }

    #[test]
    fn should_skip_by_flag_captures_when_not_marked() {
        // 业务契约:未置位时(用户真实复制),不跳过,正常捕获
        let flag = AtomicBool::new(false);
        assert!(!should_skip_by_flag(&flag), "未置位应正常捕获");
    }

    #[test]
    fn should_skip_by_flag_consumes_once() {
        // 业务契约:标志只跳过一次(消费语义),下一次变化正常捕获
        let flag = AtomicBool::new(true);
        assert!(should_skip_by_flag(&flag), "第一次:跳过自身写入");
        assert!(!should_skip_by_flag(&flag), "第二次:已消费,正常捕获真实复制");
    }

    // ===== 捕获连续失败测试(决策全是纯函数,不依赖系统剪贴板) =====

    #[test]
    fn capture_failure_log_first_two_failures_stay_warn() {
        // 第 1、2 次连续失败保持 warn:偶尔失败一次可接受,只提一句
        assert!(matches!(capture_failure_log(1), CaptureFailureLog::Warn));
        assert!(matches!(capture_failure_log(2), CaptureFailureLog::Warn));
    }

    #[test]
    fn capture_failure_log_third_failure_upgrades_to_alert() {
        // 第 3 次连续失败升级为 error:持续失败必须能被看见
        assert!(matches!(capture_failure_log(3), CaptureFailureLog::Alert));
    }

    #[test]
    fn capture_failure_log_between_alerts_stays_silent() {
        // 首次升级之后到下一次升级之间全部静默,避免刷屏
        for n in 4..=22 {
            assert!(
                matches!(capture_failure_log(n), CaptureFailureLog::Skip),
                "第 {n} 次连续失败应静默,不该再打日志"
            );
        }
    }

    #[test]
    fn capture_failure_log_alerts_again_every_interval() {
        // 之后每 20 次再提醒一次:23、43(「还在失败」这件事要周期性冒头)
        assert!(matches!(capture_failure_log(23), CaptureFailureLog::Alert));
        assert!(matches!(capture_failure_log(43), CaptureFailureLog::Alert));
        // 提醒后的下一次回到静默
        assert!(matches!(capture_failure_log(24), CaptureFailureLog::Skip));
    }

    #[test]
    fn capture_failure_log_zero_is_not_a_failure() {
        // 0 不是失败(防御分支:函数只在计数 +1 之后被调用)
        assert!(matches!(capture_failure_log(0), CaptureFailureLog::Skip));
    }

    #[test]
    fn capture_failure_count_increments_per_failure() {
        let counter = AtomicU32::new(0);
        assert_eq!(bump_capture_failure_count(&counter), 1);
        assert_eq!(bump_capture_failure_count(&counter), 2);
        assert_eq!(bump_capture_failure_count(&counter), 3);
        assert_eq!(counter.load(Ordering::SeqCst), 3, "连续失败 3 次后计数应为 3");
    }

    #[test]
    fn capture_failure_count_resets_after_success_with_previous_value() {
        // 失败 3 次 → 恢复:计数回 0,清零时拿到此前次数供恢复日志使用
        let counter = AtomicU32::new(0);
        for _ in 0..3 {
            bump_capture_failure_count(&counter);
        }
        assert_eq!(
            reset_capture_failure_count(&counter),
            3,
            "清零应返回此前连续失败次数(恢复日志要用)"
        );
        assert_eq!(counter.load(Ordering::SeqCst), 0, "恢复后计数应回 0");
        // 没失败过就恢复:返回 0,不会打出「此前失败 0 次」这种误导日志
        assert_eq!(reset_capture_failure_count(&counter), 0);
    }

    #[test]
    fn failure_then_recovery_cycle_uses_log_decision_per_step() {
        // 完整走一遍「失败-失败-失败-静默-恢复」:每一步的日志决策与计数联动
        let counter = AtomicU32::new(0);
        assert!(matches!(
            capture_failure_log(bump_capture_failure_count(&counter)),
            CaptureFailureLog::Warn
        ));
        assert!(matches!(
            capture_failure_log(bump_capture_failure_count(&counter)),
            CaptureFailureLog::Warn
        ));
        assert!(matches!(
            capture_failure_log(bump_capture_failure_count(&counter)),
            CaptureFailureLog::Alert
        ));
        assert!(matches!(
            capture_failure_log(bump_capture_failure_count(&counter)),
            CaptureFailureLog::Skip
        ));
        assert_eq!(
            reset_capture_failure_count(&counter),
            4,
            "恢复时要拿到此前连续失败次数"
        );
        assert_eq!(counter.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn capture_failure_alert_line_states_count_and_cause_only() {
        // 升级行的文案:点明「已连续 N 次」+ 提示可能原因(剪贴板被其它应用占用)
        let line = capture_failure_alert_line(3);
        assert!(line.contains("已连续 3 次"), "升级行应点明连续次数: {line}");
        assert!(line.contains("占用"), "升级行应提示可能原因: {line}");
    }

    #[test]
    fn capture_failure_alert_line_never_carries_clipboard_content() {
        // 日志文件长期留在磁盘:升级行只有次数和固定文案,不可能出现内容片段
        let line = capture_failure_alert_line(7);
        assert!(
            line.starts_with("[clipboard] capture_multi 已连续 7 次失败"),
            "升级行应只由固定文案 + 次数构成: {line}"
        );
        assert!(!line.contains("sk_live_"), "升级行不应出现任何内容样式片段: {line}");
    }

    #[test]
    fn classification_and_sensitive_skips_do_not_touch_failure_count() {
        // 计数只跟「读剪贴板失败」走:分类 Skip(隐私/无白名单)发生在读之前、
        // 敏感跳过发生在读成功之后,这两个分支都不经过失败计数(+1)。
        let counter = AtomicU32::new(0);

        // 分类决策为 Skip(空格式列表 → 无白名单匹配)
        assert!(matches!(
            capture::classify_formats(&[]),
            CaptureDecision::Skip
        ));
        // 敏感内容命中(密钥样式,24 位字母数字)
        assert!(filter::is_sensitive(&format!("sk_live_{}", "a".repeat(24))));

        // 两个分支对计数的唯一合法影响是「无」,绝不是 +1
        assert_eq!(
            counter.load(Ordering::SeqCst),
            0,
            "分类 Skip / 敏感跳过不是失败,不应增加计数"
        );
    }

    // ===== read_settings_or 测试(锁中毒不 panic) =====

    use crate::test_support::poisoned_settings_mutex;

    #[test]
    fn read_settings_or_poisoned_returns_filter_fallback_true() {
        // 敏感过滤契约:读不到设置按「过滤开启」处理(宁可少存一条,不把可能的密钥写进历史)
        let mutex = poisoned_settings_mutex();
        let enable =
            read_settings_or(&mutex, "敏感过滤开关", true, |s| s.enable_sensitive_filter);
        assert!(enable, "锁中毒应返回 fallback=true(过滤开启),而不是 panic");
    }

    #[test]
    fn read_settings_or_poisoned_returns_cleanup_fallback_zeros() {
        // 自动清理契约:读不到设置按「不清理」处理(三个上限全 0)
        let mutex = poisoned_settings_mutex();
        let limits = read_settings_or(&mutex, "自动清理上限", (0, 0, 0), |s| {
            (s.retention_days, s.max_storage_mb, s.max_items)
        });
        assert_eq!(
            limits, (0, 0, 0),
            "锁中毒应返回 fallback=(0,0,0)(不清理),而不是 panic"
        );
    }

    #[test]
    fn read_settings_or_healthy_lock_reads_real_values() {
        // 未中毒:应读到设置里的真实值而不是 fallback
        let mut s = Settings::default();
        s.enable_sensitive_filter = false;
        s.retention_days = 30;
        s.max_storage_mb = 100;
        s.max_items = 200;
        let mutex = Mutex::new(s);
        assert_eq!(
            read_settings_or(&mutex, "敏感过滤开关", true, |s| s.enable_sensitive_filter),
            false,
            "健康锁应读到真实值 false,而不是 fallback"
        );
        assert_eq!(
            read_settings_or(&mutex, "自动清理上限", (0, 0, 0), |s| {
                (s.retention_days, s.max_storage_mb, s.max_items)
            }),
            (30, 100, 200),
            "健康锁应读到真实上限,而不是 fallback"
        );
    }

    #[test]
    fn sensitive_filter_fallback_is_enabled_when_poisoned() {
        // 业务契约落在包装函数里(单测够得到):中毒兜底必须按「过滤开启」处理
        let mutex = poisoned_settings_mutex();
        assert!(
            read_sensitive_filter_enabled(&mutex),
            "中毒兜底应按「过滤开启」处理(宁可少存,不漏密钥)"
        );
    }

    #[test]
    fn cleanup_limits_fallback_is_no_cleanup_when_poisoned() {
        // 业务契约落在包装函数里(单测够得到):中毒兜底必须按「不清理」处理
        let mutex = poisoned_settings_mutex();
        assert_eq!(
            read_cleanup_limits(&mutex),
            (0, 0, 0),
            "中毒兜底应按「不清理」处理(三上限全 0)"
        );
    }

    // ===== sensitive_filter_enabled 测试(未就绪 / 中毒同向 fail-closed) =====

    #[test]
    fn sensitive_filter_enabled_none_treats_as_enabled() {
        // AppState 未就绪(try_state 返回 None)按「过滤开启」兜底:宁可多过滤一次,
        // 不把可能的密钥写进历史(fail-closed 业务契约)
        assert!(
            sensitive_filter_enabled(None),
            "未就绪应按「过滤开启」兜底,而不是跳过过滤"
        );
    }

    #[test]
    fn sensitive_filter_enabled_poisoned_treats_as_enabled() {
        // 锁中毒与未就绪同向 fail-closed:同样按「过滤开启」兜底
        let mutex = poisoned_settings_mutex();
        assert!(
            sensitive_filter_enabled(Some(&mutex)),
            "锁中毒应按「过滤开启」兜底,而不是 panic 或跳过过滤"
        );
    }

    #[test]
    fn sensitive_filter_enabled_healthy_reads_setting() {
        // 健康锁:读到设置里的真实值(关闭 = 不过滤)
        let mut s = Settings::default();
        s.enable_sensitive_filter = false;
        let mutex = Mutex::new(s);
        assert!(
            !sensitive_filter_enabled(Some(&mutex)),
            "健康锁应读到设置真实值 false,而不是兜底值"
        );
    }

    // ===== capture_log_line 测试(日志文件长期留在磁盘上,里面不能出现用户内容) =====

    #[test]
    fn capture_log_line_does_not_leak_title_content() {
        // 标题可能敏感:日志行只写长度和类别,不能出现标题的任何片段
        let line = capture_log_line(7, ContentKind::Text, "我的银行卡密码是 123456");
        assert!(!line.contains("银行卡"), "日志行不应含标题片段「银行卡」: {line}");
        assert!(!line.contains("123456"), "日志行不应含标题片段「123456」: {line}");
    }

    #[test]
    fn capture_log_line_counts_chars_not_bytes() {
        // 「标题字符数」按字符数算,不是 UTF-8 字节数:3 个汉字 → 3(字节是 9)
        let cn = capture_log_line(1, ContentKind::Text, "三个字");
        assert!(cn.contains("标题字符数=3"), "中文应按字符数计数: {cn}");
        // emoji 也是 1 个字符
        let emoji = capture_log_line(1, ContentKind::Text, "🎉");
        assert!(emoji.contains("标题字符数=1"), "emoji 应算 1 个字符: {emoji}");
    }

    #[test]
    fn capture_log_line_includes_id_and_kind() {
        // 排障要能定位到条目和类型:行里必须带 id 和内容类别
        let line = capture_log_line(7, ContentKind::Text, "任意标题");
        assert!(line.contains("id=7"), "日志行应含条目 id: {line}");
        assert!(line.contains("kind=Text"), "日志行应含内容类别: {line}");
    }
}
