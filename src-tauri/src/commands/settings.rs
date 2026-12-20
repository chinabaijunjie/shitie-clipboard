//! 设置 command — 暴露给前端 invoke 的设置读写接口
//!
//! M3 新增。两层结构(与 clipboard.rs 一致):
//! - 核心逻辑(接 AppHandle/State):可测
//! - command 包装(接 State):薄转发
//!
//! command:
//! - get_settings:读当前设置
//! - update_settings:写设置 + 联动(改快捷键→unregister/register,改自启→enable/disable)

use std::sync::{Mutex, MutexGuard};

use tauri::State;

use crate::error::{codes, AppError};
use crate::settings::{self, Settings};

/// 判断快捷键是否变化(纯函数,可单测)。
pub fn shortcut_changed(old: &Settings, new: &Settings) -> bool {
    old.shortcut != new.shortcut
}

/// 判断是否需要触发自动清理(retention 或 capacity 任一启用)(纯函数,可单测)。
pub fn should_run_cleanup(retention_days: i64, max_storage_mb: i64) -> bool {
    retention_days > 0 || max_storage_mb > 0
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

/// 更新设置(完整替换语义)。
///
/// 联动副作用:
/// - shortcut 变化 → unregister 旧快捷键 + register 新快捷键
/// - autostart 由前端直接调 autostart 插件(不走 update_settings),此处不管
///
/// ⚠️ 快捷键 register 失败时回滚 settings(保持旧快捷键)+ 返回错误。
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

    // 快捷键变化时先注销旧的 + 注册新的(失败则回滚)
    if shortcut_changed(&old_settings, &new_settings) {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;

        let gs = app.global_shortcut();

        // 注销旧快捷键(忽略错误:旧快捷键可能已被系统其他 app 占用导致未注册成功)
        let _ = gs.unregister(old_settings.shortcut.as_str());

        // 注册新快捷键
        gs.register(new_settings.shortcut.as_str()).map_err(|e| {
            // 注册失败:尝试恢复旧快捷键
            if let Err(re) = gs.register(old_settings.shortcut.as_str()) {
                log::error!(
                    "[shortcut] 回滚旧快捷键 {} 也失败: {re}",
                    old_settings.shortcut
                );
            }
            AppError::new(
                codes::SHORTCUT_REGISTER_FAILED,
                format!("注册快捷键 {} 失败: {e}", new_settings.shortcut),
            )
        })?;
    }

    // 持久化到 settings.json
    settings::save_settings(&app, &new_settings)?;

    // 更新内存中的设置
    *current = new_settings.clone();
    drop(current); // 显式释放锁(虽然 drop guard 也行,这里清晰)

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
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn make_settings(shortcut: &str) -> Settings {
        Settings {
            shortcut: shortcut.to_string(),
            ..Settings::default()
        }
    }

    #[test]
    fn shortcut_changed_detects_difference() {
        let old = make_settings("Cmd+Shift+V");
        let new = make_settings("Cmd+Shift+Q");
        assert!(shortcut_changed(&old, &new));
    }

    #[test]
    fn shortcut_unchanged_returns_false() {
        let old = make_settings("Cmd+Shift+V");
        let new = make_settings("Cmd+Shift+V");
        assert!(!shortcut_changed(&old, &new));
    }

    #[test]
    fn shortcut_changed_other_fields_dont_matter() {
        let old = Settings {
            shortcut: "Cmd+Shift+V".into(),
            max_items: 50,
            ..Settings::default()
        };
        let new = Settings {
            shortcut: "Cmd+Shift+V".into(),
            max_items: 200,
            ..Settings::default()
        };
        assert!(!shortcut_changed(&old, &new), "只改 max_items,shortcut 没变");
    }

    #[test]
    fn should_run_cleanup_both_zero_returns_false() {
        assert!(!should_run_cleanup(0, 0));
    }

    #[test]
    fn should_run_cleanup_retention_only() {
        assert!(should_run_cleanup(7, 0));
    }

    #[test]
    fn should_run_cleanup_capacity_only() {
        assert!(should_run_cleanup(0, 50));
    }

    #[test]
    fn should_run_cleanup_both_enabled() {
        assert!(should_run_cleanup(7, 50));
    }

    // ===== 命令路径锁中毒测试(不 panic,向上传播错误) =====

    #[test]
    fn read_settings_snapshot_poisoned_returns_settings_load_failed() {
        let err = read_settings_snapshot(&crate::test_support::poisoned_settings_mutex())
            .unwrap_err();
        assert_eq!(
            err.code,
            codes::SETTINGS_LOAD_FAILED,
            "锁中毒读取应返回 SETTINGS_LOAD_FAILED,而不是 panic"
        );
    }

    #[test]
    fn read_settings_snapshot_healthy_returns_copy() {
        let s = make_settings("Cmd+Shift+V");
        let mutex = Mutex::new(s);
        let snapshot = read_settings_snapshot(&mutex).expect("健康锁应读取成功");
        let in_lock = mutex.lock().expect("测试辅助:读锁内值").clone();
        assert_eq!(
            snapshot, in_lock,
            "快照应与锁内设置相等(完整副本,不是部分字段)"
        );
    }

    #[test]
    fn lock_settings_for_update_poisoned_returns_settings_update_failed() {
        let err =
            lock_settings_for_update(&crate::test_support::poisoned_settings_mutex()).unwrap_err();
        assert_eq!(
            err.code,
            codes::SETTINGS_UPDATE_FAILED,
            "锁中毒更新应返回 SETTINGS_UPDATE_FAILED,而不是 panic"
        );
    }

    #[test]
    fn lock_settings_for_update_healthy_allows_write() {
        let mutex = Mutex::new(Settings::default());
        {
            let mut guard = lock_settings_for_update(&mutex).expect("健康锁应获取成功");
            guard.max_items = 200;
        }
        assert_eq!(
            mutex.lock().expect("测试辅助:读锁内值").max_items,
            200,
            "经守卫写入的值应落进锁内设置"
        );
    }
}
