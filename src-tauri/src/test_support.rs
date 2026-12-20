//! 测试共享助手,仅测试构建挂载(`#[cfg(test)]`)。

use crate::settings::Settings;
use std::sync::Mutex;

/// 造一个已中毒的 Mutex<Settings>:持锁期间 panic,锁即中毒(catch_unwind 吞掉
/// 这一次 panic,只留毒锁给被测对象)。
pub(crate) fn poisoned_settings_mutex() -> Mutex<Settings> {
    let mutex = Mutex::new(Settings::default());
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = mutex.lock().expect("测试辅助:先拿锁");
        panic!("故意 panic 使锁中毒");
    }));
    mutex
}
