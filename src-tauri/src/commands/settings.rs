//! 设置 command — 暴露给前端 invoke 的设置读写接口
//!
//! 两层结构(与 clipboard.rs 一致):
//! - 核心逻辑(接 AppHandle/State):可测
//! - command 包装(接 State):薄转发
//!
//! command:
//! - get_settings:读当前设置
//! - update_settings:写设置 + 联动(改快捷键→unregister/register,改自启→enable/disable)

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::Connection;
use tauri::State;

use crate::error::{codes, AppError};
use crate::settings::{self, Settings};
use crate::storage::cleanup;

/// 判断快捷键是否变化(纯函数,可单测)。
pub fn shortcut_changed(old: &Settings, new: &Settings) -> bool {
    old.shortcut != new.shortcut
}

/// 判断是否需要触发自动清理(retention 或 capacity 任一启用)(纯函数,可单测)。
pub fn should_run_cleanup(retention_days: i64, max_storage_mb: i64) -> bool {
    retention_days > 0 || max_storage_mb > 0
}

/// 三个上限(保留天数 / 容量 MB / 条数)任一变化即视为「变了」(纯函数,可单测)。
pub fn cleanup_limits_changed(old: &Settings, new: &Settings) -> bool {
    old.retention_days != new.retention_days
        || old.max_storage_mb != new.max_storage_mb
        || old.max_items != new.max_items
}

/// 设置保存后的联动:上限变了就立刻按新设置清一次。
///
/// 返回被删条目的 id 列表:上限没变 → `Ok(None)`(不动库);清理跑了 →
/// `Ok(Some(ids))`(可能为空 = 跑了但没删任何条目)。调用方拿到 `Some` 后发
/// `clipboard://removed`(事务提交成功之后才发;失败/回滚走 Err,不发),
/// 前端据此把面板列表里的对应行剔掉。
/// 清理失败**不回滚设置**(设置已持久化成功),报 `SETTINGS_CLEANUP_FAILED`——
/// 文案要说清「设置已保存」,别让用户以为没存上。
pub fn cleanup_after_settings_update(
    conn: &Connection,
    old: &Settings,
    new: &Settings,
    images_dir: &Path,
) -> Result<Option<Vec<i64>>, AppError> {
    if !cleanup_limits_changed(old, new) {
        return Ok(None);
    }
    let outcome = cleanup::run_cleanup(
        conn,
        new.retention_days,
        new.max_storage_mb,
        new.max_items,
        images_dir,
    )
    .map_err(|e| {
        log::error!("[settings] 按新上限清理失败: {} {}", e.code, e.message);
        AppError::new(
            codes::SETTINGS_CLEANUP_FAILED,
            format!("设置已保存，但按新上限清理失败：{}", e.message),
        )
    })?;
    Ok(Some(outcome.removed_ids))
}

/// 按新上限清理(上限变了才动手),有真删掉的条目再发 clipboard://removed。
/// 必须在设置锁释放之后调用(别挡住监听线程读设置);清理失败报 SETTINGS_CLEANUP_FAILED。
fn cleanup_and_notify_removed(
    conn: &Connection,
    app: &tauri::AppHandle,
    old: &Settings,
    new: &Settings,
    images_dir: &Path,
) -> Result<(), AppError> {
    if let Some(removed_ids) = cleanup_after_settings_update(conn, old, new, images_dir)? {
        crate::clipboard::events::emit_clipboard_removed(app, &removed_ids);
    }
    Ok(())
}

/// 读取设置的完整快照(命令路径专用)。
///
/// 🔒 锁中毒契约:返回 `SETTINGS_LOAD_FAILED` 错误而不是 panic——命令路径上的
/// panic 会炸掉整个 Tauri 应用(v2.0.0 教训:回填命令里一次 panic 让进程整体退出,
/// 常驻的应用直接消失,要用户手动重新启动)。读设置失败最多让前端拿到一次报错,
/// 代价远小于进程崩溃。
/// (watcher 路径与此相反:锁中毒按兜底值继续跑,见 clipboard/handler.rs 的
/// `read_settings_or`——监听线程崩不起,也无需向上传播。)
fn read_settings_snapshot(settings: &Mutex<Settings>) -> Result<Settings, AppError> {
    settings.lock().map(|guard| guard.clone()).map_err(|_| {
        log::error!("[settings] Settings Mutex 中毒,读取设置失败");
        AppError::new(
            codes::SETTINGS_LOAD_FAILED,
            "设置状态异常(读取失败),请重启应用",
        )
    })
}

/// 获取设置更新用的锁守卫(命令路径专用)。
///
/// 🔒 锁中毒契约:同 [`read_settings_snapshot`],命令路径不 panic、向上传播
/// `SETTINGS_UPDATE_FAILED`,由前端提示用户重启;watcher 路径才兜底
/// (clipboard/handler.rs 的 `read_settings_or`)。
fn lock_settings_for_update(settings: &Mutex<Settings>) -> Result<MutexGuard<'_, Settings>, AppError> {
    settings.lock().map_err(|_| {
        log::error!("[settings] Settings Mutex 中毒,更新设置失败");
        AppError::new(
            codes::SETTINGS_UPDATE_FAILED,
            "设置状态异常(保存失败),请重启应用",
        )
    })
}

/// 读当前设置。
#[tauri::command]
pub fn get_settings(state: State<'_, crate::AppState>) -> Result<Settings, AppError> {
    read_settings_snapshot(state.settings())
}

/// 快捷键这一侧的插件动作(注册/注销),由调用方传入:
/// 命令里传全局快捷键插件的真实现,测试里传可控假实现。
trait ShortcutActions {
    fn unregister(&self, shortcut: &str) -> Result<(), String>;
    fn register(&self, shortcut: &str) -> Result<(), String>;
}

/// 命令路径的真实现:转发给全局快捷键插件。
struct PluginShortcutActions<'a> {
    app: &'a tauri::AppHandle,
}

impl ShortcutActions for PluginShortcutActions<'_> {
    fn unregister(&self, shortcut: &str) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.app
            .global_shortcut()
            .unregister(shortcut)
            .map_err(|e| e.to_string())
    }

    fn register(&self, shortcut: &str) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.app
            .global_shortcut()
            .register(shortcut)
            .map_err(|e| e.to_string())
    }
}

/// 快捷键这一侧的改动:注销旧的 → 注册新的 → 保存;新的注册失败或保存失败,都把
/// 注册恢复成旧快捷键。
///
/// 三个动作由调用方传入:`actions` 管注册/注销(命令里传插件真实现,测试里传假实现),
/// `save` 是设置持久化。返回 `Err((错误, 状态值))` 时,调用方把状态值写进
/// 「快捷键注册状态」——按回滚是否成功决定(见 [`shortcut_error_after_failed_change`])。
/// 本函数不改设置,返回 Err 时内存与 settings.json 都保持旧值。
fn apply_shortcut_change(
    old: &str,
    new: &str,
    actions: &dyn ShortcutActions,
    save: impl FnOnce() -> Result<(), AppError>,
) -> Result<(), (AppError, Option<String>)> {
    // 注销旧快捷键(忽略错误:旧快捷键可能已被系统其他 app 占用导致未注册成功)
    let _ = actions.unregister(old);

    // 注册新快捷键
    if let Err(e) = actions.register(new) {
        let status = rollback_registration(old, actions);
        return Err((
            AppError::new(
                codes::SHORTCUT_REGISTER_FAILED,
                format!("注册快捷键 {new} 失败: {e}"),
            ),
            status,
        ));
    }

    // 持久化设置;保存失败 → 注销新值 + 注册回旧值,仍返回保存那个错误
    if let Err(e) = save() {
        if let Err(ue) = actions.unregister(new) {
            log::error!("[shortcut] 回滚时注销新快捷键 {new} 失败: {ue}");
        }
        let status = rollback_registration(old, actions);
        return Err((e, status));
    }

    Ok(())
}

/// 把注册恢复成旧快捷键,并算出「快捷键注册状态」该记的值(回滚成功 → None)。
fn rollback_registration(old: &str, actions: &dyn ShortcutActions) -> Option<String> {
    let rollback = actions.register(old);
    let status = shortcut_error_after_failed_change(old, rollback);
    if let Some(ref re) = status {
        log::error!("[shortcut] 回滚旧快捷键 {} 也失败: {re}", old);
    }
    status
}

/// 命令路径的快捷键联动:编排注册/注销/保存,并把「快捷键注册状态」写进 AppState。
/// 成功 → 清空;失败 → 写编排算出的状态,错误向上传。
fn shortcut_change_in_command(
    app: &tauri::AppHandle,
    state: &crate::AppState,
    old_shortcut: &str,
    new_shortcut: &str,
    save: impl FnOnce() -> Result<(), AppError>,
) -> Result<(), AppError> {
    let actions = PluginShortcutActions { app };
    match apply_shortcut_change(old_shortcut, new_shortcut, &actions, save) {
        Ok(()) => {
            set_shortcut_error(state, None);
            Ok(())
        }
        Err((e, status)) => {
            set_shortcut_error(state, status);
            Err(e)
        }
    }
}

/// 写「快捷键注册状态」。锁中毒按兜底值继续:状态只是给人看的提示,不该让命令失败。
fn set_shortcut_error(state: &crate::AppState, error: Option<String>) {
    match state.shortcut_error().lock() {
        Ok(mut guard) => *guard = error,
        Err(_) => log::error!("[shortcut] 快捷键状态 Mutex 中毒,更新失败"),
    }
}

/// 新快捷键注册失败之后,「快捷键注册状态」该记什么(纯函数,可单测)。
///
/// 设置已经(将要)回滚成旧快捷键,所以状态取决于旧快捷键能否注册回来:
/// 回滚成功 → None(已注册);回滚也失败 → Some(旧快捷键注册失败的原因)。
fn shortcut_error_after_failed_change(
    old_shortcut: &str,
    rollback: Result<(), String>,
) -> Option<String> {
    rollback
        .err()
        .map(|re| format!("注册快捷键 {old_shortcut} 失败: {re}"))
}

/// 更新设置(完整替换语义)。
///
/// 联动副作用:
/// - shortcut 变化 → unregister 旧快捷键 + register 新快捷键
/// - 上限(保留天数 / 容量 / 条数)变化 → 立刻按新设置清一次;清理失败不回滚设置,
///   返回 `SETTINGS_CLEANUP_FAILED`(文案说明「设置已保存」)
/// - autostart 由前端直接调 autostart 插件(不走 update_settings),此处不管
///
/// ⚠️ 快捷键注册或保存失败时,注册回滚成旧快捷键 + 返回错误;结果同步进「快捷键注册状态」。
///
/// 🔒 并发安全(C1 修复):整个「读旧值 + unregister/register + save + 写内存」
/// 纳入一次 settings Mutex 锁保护,避免并发调用导致 unregister/register 交错。
#[tauri::command]
pub fn update_settings(
    app: tauri::AppHandle,
    state: State<'_, crate::AppState>,
    new_settings: Settings,
) -> Result<Settings, AppError> {
    // 整个临界区持锁:读旧值 → 快捷键联动 → 持久化 → 写内存
    let mut current = lock_settings_for_update(state.settings())?;

    let old_settings = current.clone();

    // 快捷键变化时:注销旧 + 注册新 + 保存(失败则回滚注册),状态同步到「快捷键注册状态」;
    // 没变时只保存设置
    if shortcut_changed(&old_settings, &new_settings) {
        shortcut_change_in_command(
            &app,
            &state,
            &old_settings.shortcut,
            &new_settings.shortcut,
            || settings::save_settings(&app, &new_settings),
        )?;
    } else {
        // 持久化到 settings.json
        settings::save_settings(&app, &new_settings)?;
    }

    // 更新内存中的设置
    *current = new_settings.clone();
    drop(current); // 显式释放锁(虽然 drop guard 也行,这里清晰)

    // 联动:上限变了就立刻按新设置清一次(放锁之后做,别挡住监听线程读设置);
    // 有真删掉的条目 → 发 clipboard://removed(空列表时事件层不发),前端把对应行剔掉
    let conn = state.db()?;
    cleanup_and_notify_removed(&conn, &app, &old_settings, &new_settings, state.images_dir())?;

    log::info!(
        "[settings] 更新设置: shortcut={} launch_visible={} max_items={} retention_days={} max_storage_mb={} hide_on_blur={}",
        new_settings.shortcut,
        new_settings.launch_visible,
        new_settings.max_items,
        new_settings.retention_days,
        new_settings.max_storage_mb,
        new_settings.hide_on_blur
    );

    Ok(new_settings)
}

#[cfg(test)]
#[path = "settings_tests.rs"]
mod tests;
