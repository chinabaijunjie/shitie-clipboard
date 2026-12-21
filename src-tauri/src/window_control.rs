//! 窗口控制 — show / hide / toggle 主窗口
//!
//! 核心职责:
//! - `toggle_window`:全局快捷键 / 托盘左键 → 根据可见性 show+focus / hide
//! - `hide_main_window`:统一 hide 入口(带 SUPPRESS_BLUR_HIDE guard 防 Focused(false) 连锁)
//! - `show_main_window`:show + focus + 清 guard;仅「不可见 → 可见」转变时发
//!   WINDOW_SHOWN_EVENT,已可见时只把面板提到前面、不发事件
//!
//! 🔴 关键陷阱(Tauri 2 已知行为):hide() 会触发 Focused(false) → 如果失焦 handler 也调
//! hide(),会连锁抖动。解决方案:全局 AtomicBool guard,程序主动 hide 前置位,Focused(false)
//! 检查该标志跳过。与 self_write_flag(防 copy_back 反馈循环)同一套原子标志套路。
//!
//! 模块化(§1.21):本模块只管窗口可见性,不管窗口创建(tauri.conf.json 配)/
//! 不管事件绑定(lib.rs on_window_event)/ 不管快捷键注册(lib.rs setup)。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager, Runtime, WindowEvent};

/// 主窗口 label(与 tauri.conf.json windows[0].label 对齐)。
pub const MAIN_WINDOW: &str = "main";

/// 面板已显示事件名(面板发起显示时发出,前端据此把选中复位到第 0 条)。
/// 与前端 TAURI_EVENTS.WINDOW_SHOWN(src/core/events/index.ts)逐字符一致,
/// 改任一端必须同一轮同步另一端(前端 index.test.ts 有镜像锁)。
pub const WINDOW_SHOWN_EVENT: &str = "window://shown";

/// 程序主动 hide 时置位,阻止 Focused(false) 连锁触发二次 hide。
///
/// - hide_main_window() 前置位 true
/// - show_main_window() 复位 false
/// - on_window_event Focused(false) 检查:若 true 则跳过(这是程序触发的 hide,不是用户失焦)
static SUPPRESS_BLUR_HIDE: AtomicBool = AtomicBool::new(false);

/// 判断当前是否应该执行失焦隐藏(纯函数,可单测)。
///
/// - hide_on_blur=false → 不隐藏(用户关了失焦隐藏)
/// - SUPPRESS_BLUR_HIDE=true → 不隐藏(程序主动 hide 触发的失焦,防连锁)
/// - 其余 → 隐藏
pub fn should_hide_on_blur(hide_on_blur: bool) -> bool {
    hide_on_blur && !SUPPRESS_BLUR_HIDE.load(Ordering::SeqCst)
}

/// 判断窗口应该 show 还是 hide(纯函数,可单测)。
///
/// - is_visible=true → 应该 hide(toggle 关闭)
/// - is_visible=false → 应该 show(toggle 打开)
#[cfg(test)]
pub fn toggle_action(is_visible: bool) -> WindowAction {
    if is_visible {
        WindowAction::Hide
    } else {
        WindowAction::Show
    }
}

/// toggle 的动作枚举(用于纯函数测试)。
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowAction {
    Show,
    Hide,
}

/// toggle 主窗口:可见 → hide,不可见 → show+focus。
///
/// 全局快捷键和托盘左键都调此函数。
pub fn toggle_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        match win.is_visible() {
            Ok(true) => hide_main_window(app),
            Ok(false) => show_main_window(app),
            Err(e) => log::warn!("[window] is_visible 失败,跳过 toggle: {e}"),
        }
    }
}

/// 隐藏主窗口(统一入口,带 SUPPRESS_BLUR_HIDE guard)。
///
/// 三条 hide 路径(快捷键 toggle / close 拦截 / 失焦隐藏)都走此函数,
/// 确保 guard 一致管理。macOS 走 NSPanel 路径。
pub fn hide_main_window<R: Runtime>(app: &AppHandle<R>) {
    // 置位 guard:阻止后续 Focused(false) 连锁触发二次 hide
    SUPPRESS_BLUR_HIDE.store(true, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    {
        crate::macos_panel::hide_panel(app);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
            if let Err(e) = win.hide() {
                log::warn!("[window] hide 失败: {e}");
            }
        }
    }
}

/// 判断这一次 show 要不要发「面板已显示」事件(纯函数,可单测)。
///
/// - Some(false):之前不可见 → 发(这是一次新的呼出)
/// - Some(true):之前已可见 → 不发(托盘「显示剪贴板」只是把面板提到前面,
///   不该冲掉用户手工选中的那条)
/// - None:可见性读不到 → 发(按刚呼出处理;宁可多复位一次,也不让呼出复位失效)
pub fn should_notify_window_shown(was_visible: Option<bool>) -> bool {
    !was_visible.unwrap_or(false)
}

/// 通知前端「面板已显示」(面板发起显示时发出)。
///
/// 前端收到后做两件事(SpotlightPanel 的 WINDOW_SHOWN 处理):把选中复位到第 0 条;
/// 退出残留搜索、回到全量列表(resetToFullList)——搜索态下失焦隐藏不清搜索词,
/// 靠这次呼出清掉,避免呼出后回车回填的是旧搜索结果。
///
/// 事实说明:macOS 上面板实际显示要晚 PANEL_SHOW_DELAY(macos_panel.rs),
/// 事件在发起显示时就发出,不是等面板真的显示出来才发。
///
/// emit 失败只记 error 不向上抛:通知失败不能挡住显示流程
/// (照 clipboard/mod.rs::notify_watcher_stopped 的写法)。
fn notify_window_shown<R: Runtime>(app: &AppHandle<R>) {
    if let Err(e) = app.emit(WINDOW_SHOWN_EVENT, ()) {
        log::error!("[window] 发送面板已显示事件失败: {e}");
    }
}

/// 先读可见性、再执行显示;返回「显示之前是否已可见」。
///
/// 顺序是契约:show 之后再读,macOS 上面板已可见,永远读到「已可见」,
/// 「不可见 → 可见」的转变永远检测不到,`window://shown` 不会发出,
/// 呼出复位 / 清残留搜索整体失效。
fn show_after_reading_visibility(
    read: impl FnOnce() -> Option<bool>,
    show: impl FnOnce(),
) -> Option<bool> {
    let was_visible = read();
    show();
    was_visible
}

/// 显示主窗口。
///
/// macOS 走 NSPanel 路径(`show_and_make_key`,内部 orderFrontRegardless,不激活 app),
/// 其他平台走 Tauri 原生 show + set_focus。
///
/// 这是「让面板出现」的唯一总入口(快捷键 toggle / 托盘 show / 启动可见都走它),
/// 仅在「不可见 → 可见」这一次转变时发 WINDOW_SHOWN_EVENT,前端据此把选中复位到第 0 条;
/// 面板本来已可见时(如托盘「显示剪贴板」)不发,只把面板提到前面,避免冲掉用户手工选中。
///
/// ⚠️ macOS 绝不能用 `set_focus()`(底层 makeKeyAndOrderFront + activateIgnoringOtherApps:YES,
/// 会激活 app → 切到 app 的 Space → 全屏应用被挤走)。
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    let was_visible = show_after_reading_visibility(
        // 显示之前先读可见性:判断这次是「新的呼出」还是「已可见时再显示」
        || app
            .get_webview_window(MAIN_WINDOW)
            .and_then(|win| win.is_visible().ok()),
        || {
            #[cfg(target_os = "macos")]
            {
                crate::macos_panel::show_panel(app);
            }
            #[cfg(not(target_os = "macos"))]
            {
                if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
                    if let Err(e) = win.show() {
                        log::warn!("[window] show 失败: {e}");
                    }
                    if let Err(e) = win.set_focus() {
                        log::warn!("[window] set_focus 失败: {e}");
                    }
                }
            }
        },
    );
    // 顺序契约由 show_after_reading_visibility 守护(read 先于 show,有单测锁定);
    // 「发不发」的判断本身在 should_notify_window_shown 里测,emit 需要真实窗口,由实弹走查覆盖。
    // 仅「不可见 → 可见」时发 window://shown,前端把选中复位到第 0 条、退出残留搜索回到全量列表;
    // 已可见时(托盘「显示剪贴板」)不发,保留用户手工选中的那条
    if should_notify_window_shown(was_visible) {
        notify_window_shown(app);
    }
    // 清 guard:窗口已显示,后续失焦是真实用户操作,应该正常响应
    SUPPRESS_BLUR_HIDE.store(false, Ordering::SeqCst);
}

/// 处理窗口事件(Focused / CloseRequested)。
///
/// 在 lib.rs 的 `.on_window_event` 里调用。
/// 读取 AppState 的 hide_on_blur 设置决定是否失焦隐藏。
///
/// macOS:NSPanel 的失焦走 delegate `window_did_resign_key`(macos_panel.rs),
/// 这里 Focused(false) 不处理(NSPanel 下不可靠)。
///
/// Windows 拖动陷阱:data-tauri-drag-region 触发 start_dragging 时,
/// Windows 会瞬间发 Focused(false) 再发 Focused(true)。
/// 如果直接在 Focused(false) 里 hide,窗口拖一下就消失了。
///
/// 解决方案:Focused(false) 后延迟 50ms,再次检查窗口是否真的有焦点。
/// 拖动的假失焦会在 50ms 内恢复(收到 Focused(true)),此时跳过隐藏。
/// 真实失焦(点击其他窗口)50ms 后仍然无焦点,正常隐藏。
pub fn handle_window_event<R: Runtime>(event: &WindowEvent, app: &AppHandle<R>) {
    match event {
        WindowEvent::Focused(false) => {
            // macOS: NSPanel 失焦走 delegate window_did_resign_key,这里不处理
            #[cfg(not(target_os = "macos"))]
            {
                if !should_hide_on_blur(read_hide_on_blur(app)) {
                    return;
                }
                // 延迟 50ms 再检查焦点——过滤 Windows 拖动产生的假失焦
                let app_handle = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    // guard 可能已被 show/toggle 置位,窗口可能已被其他路径隐藏
                    if !should_hide_on_blur(read_hide_on_blur(&app_handle)) {
                        return;
                    }
                    // 最终检查:窗口是否仍可见 + 仍无焦点
                    if let Some(win) = app_handle.get_webview_window(MAIN_WINDOW) {
                        if !win.is_visible().unwrap_or(false) {
                            return;
                        }
                        // is_focused 返回 true = 假失焦(拖动恢复),不隐藏
                        if win.is_focused().unwrap_or(false) {
                            return;
                        }
                    }
                    hide_main_window(&app_handle);
                });
            }
            // macOS 分支无操作,但引用 app 避免 unused 警告
            #[cfg(target_os = "macos")]
            {
                let _ = app;
            }
        }
        WindowEvent::Focused(true) => {
            // 窗口重新获得焦点——清除抑制 guard
            SUPPRESS_BLUR_HIDE.store(false, Ordering::SeqCst);
        }
        WindowEvent::CloseRequested { api, .. } => {
            // 拦截关闭 → 转 hide(进程常驻,除非从托盘退出)
            api.prevent_close();
            hide_main_window(app);
        }
        _ => {}
    }
}

/// 从 AppState 读取 hide_on_blur 设置(失焦隐藏 delegate 回调用)。
///
/// AppState 还没初始化(setup 早期)→ 用默认值;设置锁中毒 → 记 error 日志后
/// 用默认值 true(失焦隐藏)。调用方是窗口事件回调,错误码没处传,兜底必须留痕
/// (经 crate::lock_or_log,与 clipboard/handler.rs::read_settings_or 同一口径)。
pub fn read_hide_on_blur<R: Runtime>(app: &AppHandle<R>) -> bool {
    match app.try_state::<crate::AppState>() {
        Some(state) => {
            crate::lock_or_log(state.settings(), "hide_on_blur 读取", true, |s| s.hide_on_blur)
        }
        None => true, // AppState 还没初始化(setup 早期)→ 用默认值
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggle_action_visible_to_hide() {
        assert_eq!(toggle_action(true), WindowAction::Hide);
    }

    #[test]
    fn toggle_action_hidden_to_show() {
        assert_eq!(toggle_action(false), WindowAction::Show);
    }

    #[test]
    fn should_hide_when_blur_enabled_and_not_suppressed() {
        // 测试前确保 guard 是 false
        SUPPRESS_BLUR_HIDE.store(false, Ordering::SeqCst);
        assert!(should_hide_on_blur(true));
    }

    #[test]
    fn should_not_hide_when_blur_disabled() {
        assert!(!should_hide_on_blur(false));
    }

    #[test]
    fn should_not_hide_when_suppressed() {
        SUPPRESS_BLUR_HIDE.store(true, Ordering::SeqCst);
        assert!(!should_hide_on_blur(true));
        // 恢复
        SUPPRESS_BLUR_HIDE.store(false, Ordering::SeqCst);
    }

    #[test]
    fn should_notify_window_shown_hidden_before_show() {
        // 之前不可见 → 这是一次新的呼出,要发
        assert_eq!(should_notify_window_shown(Some(false)), true);
    }

    #[test]
    fn should_notify_window_shown_visible_before_show() {
        // 之前已可见 → 托盘「显示剪贴板」只是提到前面,不发(不冲掉手工选中)
        assert_eq!(should_notify_window_shown(Some(true)), false);
    }

    #[test]
    fn should_notify_window_shown_unknown_visibility() {
        // 可见性读不到 → 按刚呼出处理,发(宁可多复位一次,不让呼出复位失效)
        assert_eq!(should_notify_window_shown(None), true);
    }

    // ===== show_after_reading_visibility(「先读可见性再显示」的顺序契约)=====

    #[test]
    fn show_after_reading_visibility_reads_before_showing() {
        let calls = std::cell::RefCell::new(Vec::new());
        let was_visible = show_after_reading_visibility(
            || {
                calls.borrow_mut().push("read");
                Some(false)
            },
            || calls.borrow_mut().push("show"),
        );
        assert_eq!(
            calls.into_inner(),
            vec!["read", "show"],
            "必须先读可见性再显示:show 之后再读,macOS 上面板已可见,永远读到「已可见」"
        );
        assert_eq!(was_visible, Some(false), "read 的读数应原样返回");
    }

    #[test]
    fn show_after_reading_visibility_passes_visibility_through() {
        // Some(false)/Some(true)/None 三种读数都要原样传出,判断交给 should_notify_window_shown
        for expected in [Some(false), Some(true), None] {
            let was = show_after_reading_visibility(|| expected, || {});
            assert_eq!(was, expected, "{expected:?} 应原样传出");
        }
    }
}
