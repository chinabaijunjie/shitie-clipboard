//! 快捷键注册状态 command — 前端据此在面板上提示「快捷键未生效」
//!
//! 状态的来源:启动时注册(见 lib.rs)与改快捷键(见 settings.rs)。本文件只读。

use std::sync::Mutex;

use tauri::State;

use crate::error::{codes, AppError};
use crate::models::ShortcutStatus;

/// 读快捷键注册状态(接 `&Mutex<Option<String>>`,可单测)。
///
/// 🔒 锁中毒契约:命令路径不 panic、返回 `SETTINGS_LOAD_FAILED`,由前端提示用户重启
/// (同 settings.rs 的 read_settings_snapshot)。
pub fn shortcut_status_from(shared: &Mutex<Option<String>>) -> Result<ShortcutStatus, AppError> {
    let error = shared.lock().map(|guard| guard.clone()).map_err(|_| {
        log::error!("[shortcut] 快捷键状态 Mutex 中毒,读取失败");
        AppError::new(codes::SETTINGS_LOAD_FAILED, "设置状态异常(读取失败),请重启应用")
    })?;
    Ok(ShortcutStatus::from_error(error))
}

/// 读全局快捷键的注册状态(前端面板用)。
#[tauri::command]
pub fn get_shortcut_status(state: State<'_, crate::AppState>) -> Result<ShortcutStatus, AppError> {
    shortcut_status_from(state.shortcut_error())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_status_from_shared_none() {
        let mutex = Mutex::new(None::<String>);
        let status = shortcut_status_from(&mutex).expect("健康锁应读取成功");
        assert!(status.registered, "状态为 None(无错误)→ 已注册");
        assert_eq!(status.error, None);
    }

    #[test]
    fn shortcut_status_from_shared_some() {
        let mutex = Mutex::new(Some("x".to_string()));
        let status = shortcut_status_from(&mutex).expect("健康锁应读取成功");
        assert!(!status.registered, "状态为 Some(错误)→ 未注册");
        assert_eq!(status.error, Some("x".to_string()));
    }

    #[test]
    fn shortcut_status_poisoned_mutex_is_load_failed() {
        // 造毒锁:持锁期间 panic,catch_unwind 吞掉这一次 panic(同 test_support 的
        // poisoned_settings_mutex 模式;类型不同故在本地造 Mutex<Option<String>>)。
        let mutex = Mutex::new(None::<String>);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = mutex.lock().expect("测试辅助:先拿锁");
            panic!("故意 panic 使锁中毒");
        }));
        let err = shortcut_status_from(&mutex).unwrap_err();
        assert_eq!(
            err.code,
            codes::SETTINGS_LOAD_FAILED,
            "锁中毒应返回 SETTINGS_LOAD_FAILED,而不是 panic"
        );
    }
}
