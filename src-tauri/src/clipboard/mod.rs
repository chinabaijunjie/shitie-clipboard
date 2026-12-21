//! 剪贴板监听层 — 管理监听线程的生命周期(启动/停止)
//!
//! 职责(单一):起一个后台线程跑 clipboard-rs watcher,检测到变化时交给 handler 处理。
//! 不关心读什么内容(那是 handler.rs),不关心怎么存(那是 storage)。
//!
//! 架构(spike 验证结论,m1-research.md 第四节):
//! - 后台 std::thread 跑 ClipboardWatcherContext::start_watch(阻塞)
//! - 500ms 轮询 changeCount(macOS 无原生通知,Maccy/clipboard-master 共识值)
//! - 检测到变化 → handler.on_clipboard_change(后台线程内,读 NSPasteboard 不崩溃)
//!
//! ⚠️ 线程内构造 watcher 的原因:
//! handler 含 rusqlite::Connection(不是 Send),无法跨线程移动。
//! 所以 watcher + handler 都在监听线程内创建,只把 shutdown channel 发回主线程。
//!
//! ⚠️ 平台边界:clipboard-rs 屏蔽平台差异(M1 macOS 轮询 / M3 Windows 原生事件),
//! 本模块代码平台无关,M3 加 Windows 时此处零改动。

pub mod capture;
pub mod classify;
pub mod filter;
pub mod handler;
pub mod image_store;
pub mod title;
pub mod types;
pub mod uti;

use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    sync::Arc,
    time::Duration,
};

use clipboard_rs::{ClipboardWatcher as _, ClipboardWatcherContext, WatcherShutdown};
use tauri::{AppHandle, Emitter};

use handler::{ClipboardChangeHandler, CLIPBOARD_ADDED_EVENT};

/// 监听轮询间隔(500ms,Maccy/clipboard-master 共识值)。
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// 监听线程意外停止时通知前端的事件名。
///
/// ⚠️ 跨语言契约(两端镜像):与前端 `src/core/events/index.ts` 的
/// `TAURI_EVENTS.WATCHER_STOPPED` 必须同名。事件名跨语言,改任一端必须同一轮
/// 同步另一端——`src/core/events/index.test.ts` 有镜像锁守护:锁只读
/// clipboard/handler.rs 与 clipboard/mod.rs 两个文件里行首的 `pub const *_EVENT`,
/// 与 `Object.values(TAURI_EVENTS)` 比集合相等。别的目录加事件常量时,
/// 要把对应文件加进锁里,否则新事件不受镜像守护。
pub const WATCHER_STOPPED_EVENT: &str = "clipboard://watcher-stopped";

/// 监听线程退出原因分类(纯函数,可单测)。
#[derive(Debug, PartialEq, Eq)]
pub enum WatchExit {
    /// 正常退出:应用退出,`ClipboardWatcherHandle` 被 drop(`stopping` 已置位)。
    Normal,
    /// 意外退出:应用仍在运行,监听线程自己停了
    /// (Windows 下 clipboard-rs `recv()` 出错就 break 的静默路径,或监听线程 panic)。
    Unexpected,
}

/// 按「watch 结果 + handle 是否已被 drop」分类退出原因。
///
/// 契约:
/// - `Err`(监听线程 panic)→ 一律 Unexpected(panic 不可能是计划中的退出);
/// - `Ok` + `stopping` 已置位(handle 被 drop = 应用退出)→ Normal;
/// - `Ok` + `stopping` 未置位(应用还在运行,监听自己停了)→ Unexpected。
fn classify_exit(
    watch_result: &Result<(), Box<dyn std::any::Any + Send>>,
    stopping: bool,
) -> WatchExit {
    match watch_result {
        Err(_) => WatchExit::Unexpected,
        Ok(()) => {
            if stopping {
                WatchExit::Normal
            } else {
                WatchExit::Unexpected
            }
        }
    }
}

/// 通知前端监听线程已停止(事件负载:原因字符串)。
///
/// emit 失败只记 error 不向上抛:通知失败不能拖垮监听线程的退出流程,
/// 更不能在监听线程里再炸出第二个问题。
fn notify_watcher_stopped(app: &AppHandle, reason: &str) {
    if let Err(e) = app.emit(WATCHER_STOPPED_EVENT, reason) {
        log::error!("[clipboard] 发送监听停止事件失败: {e}");
    }
}

/// 剪贴板监听器句柄(持有停止通道,drop 即停止)。
///
/// 命名加 Handle 后缀,避免与 clipboard_rs::ClipboardWatcher trait 同名冲突。
///
/// 「handle drop = 应用退出」的语义依赖接线约定:handle 只存在 AppState 里
/// (lib.rs 的 setup 构造),别处不长期持有——存在第二份长命 handle 时,
/// 应用退出判定会提前/延后,classify_exit 会分错类。
pub struct ClipboardWatcherHandle {
    _shutdown: WatcherShutdown,
    /// 应用仍在运行时为 false;handle 被 drop(应用退出)时置 true。
    /// 监听线程退出时据此区分「正常停止」与「意外停止」(见 [`classify_exit`])。
    stopping: Arc<AtomicBool>,
}

impl Drop for ClipboardWatcherHandle {
    fn drop(&mut self) {
        // ⚠️ 时序依据:Drop::drop 先于字段析构执行——随后 _shutdown 被 drop、
        // 停止信号发出、监听线程醒来时,本标志已经是 true,classify_exit 判 Normal。
        self.stopping.store(true, Ordering::SeqCst);
    }
}

impl ClipboardWatcherHandle {
    /// 启动剪贴板监听后台线程。
    ///
    /// `db_path`:数据库文件路径(handler 在 watcher 线程内开独立连接,WAL 模式并发安全)。
    /// `images_dir`:图片存储根目录(M2 阶段 C 图片捕获存盘用)。
    /// `self_write_flag`:自身写入标志(与 copy_back 共享;copy_back 置位,handler 消费跳过)。
    ///
    /// 返回的 handle drop 时自动停止监听(通过 WatcherShutdown 的 Drop 语义)。
    pub fn start(
        app: AppHandle,
        db_path: &Path,
        images_dir: &Path,
        self_write_flag: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        let (tx_shutdown, rx_shutdown) = std::sync::mpsc::channel::<WatcherShutdown>();
        let db_path = db_path.to_path_buf();
        let images_dir = images_dir.to_path_buf();
        let app_for_thread = app;
        // 停止判定标志:线程持克隆,handle 持本体(drop 时置位)
        let stopping = Arc::new(AtomicBool::new(false));
        let stopping_for_thread = stopping.clone();

        std::thread::Builder::new()
            .name("clipboard-watcher".into())
            .spawn(move || {
                run_watcher(
                    app_for_thread,
                    &db_path,
                    &images_dir,
                    self_write_flag,
                    tx_shutdown,
                    stopping_for_thread,
                )
            })
            .map_err(|e| format!("spawn clipboard-watcher 线程失败: {e}"))?;

        // 等待线程内把 shutdown channel 发回来。
        // 线程启动后立即创建 watcher 并发回 shutdown,此处几乎不阻塞。
        // 若收到 None 表示线程 panic 或提前 return(启动失败),rx_shutdown 会返回 Err。
        let shutdown = rx_shutdown
            .recv()
            .map_err(|_| "监听线程未返回 shutdown channel(启动失败,见日志)".to_string())?;

        Ok(ClipboardWatcherHandle {
            _shutdown: shutdown,
            stopping,
        })
    }
}

/// watcher 线程主体:开 DB → 建 handler → 创建 watcher → 发回 shutdown → start_watch(阻塞)。
///
/// 任一步失败都 log 后 return(线程退出,不 panic)。shutdown 通过 channel 发回主线程。
///
/// ⚠️ 启动失败路径上的停止通知送不到前端:启动失败发生在 setup 阶段,WebView 还没
/// 创建,emit 即发即弃无缓冲(constraints.md「Tauri v2 setup 时序坑」)。不过 start()
/// 随即返回 Err,lib.rs 的 setup 里 `.expect("剪贴板监听启动失败")` 会中止启动,
/// 所以不存在「应用照常运行却没人监听」的状态。真正指望送达前端的,是最后一处
/// 「意外停止」的通知——那时应用已运行,WebView 已就绪。
fn run_watcher(
    app: AppHandle,
    db_path: &Path,
    images_dir: &Path,
    self_write_flag: Arc<AtomicBool>,
    tx_shutdown: std::sync::mpsc::Sender<WatcherShutdown>,
    stopping: Arc<AtomicBool>,
) {
    log::info!("[clipboard] 监听线程启动");

    // handler::new 会吃掉 AppHandle,先留一个克隆给停止通知用
    let app_for_notify = app.clone();

    // 线程内开独立 DB 连接(WAL 模式与主连接并发安全)
    let db = match crate::storage::init_db(db_path, images_dir) {
        Ok(c) => c,
        Err(e) => {
            log::error!("[clipboard] 线程内开 DB 连接失败: {}", e.message);
            notify_watcher_stopped(&app_for_notify, "监听启动失败:线程内开 DB 连接失败");
            return;
        }
    };

    // 线程内构造 handler(传入 self_write_flag + images_dir)
    let handler = match ClipboardChangeHandler::new(app, db, images_dir.to_path_buf(), self_write_flag) {
        Ok(h) => h,
        Err(e) => {
            log::error!("[clipboard] 构造 handler 失败: {e}");
            notify_watcher_stopped(&app_for_notify, "监听启动失败:构造 handler 失败");
            return;
        }
    };

    // 创建 watcher 并发回 shutdown channel
    let mut watcher = match ClipboardWatcherContext::new_with_interval(POLL_INTERVAL) {
        Ok(w) => w,
        Err(e) => {
            log::error!("[clipboard] 创建 watcher 失败: {e}");
            notify_watcher_stopped(&app_for_notify, "监听启动失败:创建 watcher 失败");
            return;
        }
    };
    let shutdown = watcher.get_shutdown_channel();
    if tx_shutdown.send(shutdown).is_err() {
        log::error!("[clipboard] 发送 shutdown channel 失败(主线程已放弃启动)");
        notify_watcher_stopped(&app_for_notify, "监听启动失败:发送 shutdown channel 失败");
        return;
    }

    watcher.add_handler(handler);
    log::info!(
        "[clipboard] 开始监听(macOS:500ms 轮询 / Windows:WM_CLIPBOARDUPDATE 事件),event={CLIPBOARD_ADDED_EVENT}"
    );
    // start_watch 阻塞,直到 shutdown channel 触发(drop handle → WatcherShutdown drop → 停止)。
    //
    // ⚠️ Windows 排障:clipboard-rs 内部 start_watch 有两个静默失败路径:
    //   1. Monitor::new().expect(...) — AddClipboardFormatListener 注册失败时 panic
    //   2. recv() 出错时 eprintln!(不是 log::error!),打包应用里 stderr 不可见
    // 用 catch_unwind 捕获 panic,确保至少能看到日志而非线程悄无声息死掉。
    let watch_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        watcher.start_watch();
    }));
    // 退出分类:handle 已被 drop(应用退出)= 正常;否则监听在应用还活着时自己停了 = 意外。
    // (Drop::drop 先于字段析构,_shutdown 唤醒监听线程时 stopping 已置位,判定无窗口期。)
    match classify_exit(&watch_result, stopping.load(Ordering::SeqCst)) {
        WatchExit::Normal => {
            log::info!("[clipboard] 监听线程正常退出(应用退出)");
        }
        WatchExit::Unexpected => {
            if let Err(panic_info) = watch_result {
                let msg = panic_info
                    .downcast_ref::<String>()
                    .map(|s| s.as_str())
                    .or_else(|| panic_info.downcast_ref::<&str>().copied())
                    .unwrap_or("(非字符串 panic)");
                log::error!(
                    "[clipboard] 监听线程 panic(可能是 AddClipboardFormatListener 注册失败): {msg}"
                );
            } else {
                // Windows 下 clipboard-rs recv() 出错 break 的静默路径落在这里
                log::error!("[clipboard] 监听线程意外停止,应用仍在运行(复制不再进历史)");
            }
            notify_watcher_stopped(&app_for_notify, "监听线程意外停止,复制不再进历史,请重启应用");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造 catch_unwind 的返回值(纯测试辅助,不碰真实监听)。
    fn ok_watch_result() -> Result<(), Box<dyn std::any::Any + Send>> {
        Ok(())
    }
    fn panic_watch_result() -> Result<(), Box<dyn std::any::Any + Send>> {
        Err(Box::new("模拟 panic".to_string()))
    }

    #[test]
    fn classify_exit_ok_with_stopping_is_normal() {
        // 应用退出:handle 已 drop(stopping=true)→ 正常
        assert_eq!(classify_exit(&ok_watch_result(), true), WatchExit::Normal);
    }

    #[test]
    fn classify_exit_ok_without_stopping_is_unexpected() {
        // 应用还在运行,监听自己停了(Windows recv() 出错 break 的静默路径)→ 意外
        assert_eq!(
            classify_exit(&ok_watch_result(), false),
            WatchExit::Unexpected
        );
    }

    #[test]
    fn classify_exit_panic_is_unexpected_regardless_of_stopping() {
        // panic 一律意外(handle 已 drop 与否都不该把它当正常退出)
        assert_eq!(
            classify_exit(&panic_watch_result(), false),
            WatchExit::Unexpected
        );
        assert_eq!(
            classify_exit(&panic_watch_result(), true),
            WatchExit::Unexpected
        );
    }

    #[test]
    fn handle_drop_sets_stopping_flag() {
        // 不启动监听(start_watch 不调)、不读剪贴板内容(changeCount 不调):
        // 仅创建 watcher 上下文拿 shutdown channel(WatcherShutdown 字段私有,无法凭空构造)。
        // new_with_interval 内部只取 NSPasteboard 引用,不读不写内容。
        let watcher = ClipboardWatcherContext::<ClipboardChangeHandler>::new_with_interval(POLL_INTERVAL)
            .expect("创建 watcher 上下文");
        let shutdown = watcher.get_shutdown_channel();
        let stopping = Arc::new(AtomicBool::new(false));

        let handle = ClipboardWatcherHandle {
            _shutdown: shutdown,
            stopping: stopping.clone(),
        };
        assert!(!stopping.load(Ordering::SeqCst), "未 drop 前标志应为 false");
        drop(handle);
        assert!(
            stopping.load(Ordering::SeqCst),
            "handle 被 drop 后标志应已置位(应用退出语义,供 classify_exit 判 Normal)"
        );
    }
}
