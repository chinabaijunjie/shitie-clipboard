//! 测试共享助手,仅测试构建挂载(`#[cfg(test)]`)。

use crate::settings::Settings;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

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

/// 造一个已中毒的 `Mutex<Connection>`(内存库):持锁期间 panic,锁即中毒
/// (catch_unwind 吞掉这一次 panic,只留毒锁给被测对象)。
pub(crate) fn poisoned_db_mutex() -> Mutex<rusqlite::Connection> {
    let mutex =
        Mutex::new(crate::storage::init_db_in_memory().expect("内存 DB 初始化应成功"));
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = mutex.lock().expect("测试辅助:先拿锁");
        panic!("故意 panic 使锁中毒");
    }));
    mutex
}

/// 名字里的唯一后缀:进程号 + 纳秒时间戳 + 进程内自增序号。
/// 本机墙钟只有微秒精度,并行的测试会拿到同一个纳秒值,唯一性靠序号兜底。
fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("系统时间早于 UNIX_EPOCH")
        .as_nanos();
    suffix_with(nanos)
}

/// 给定纳秒值拼 `<进程号>-<纳秒>-<序号>`:并行的测试会拿到同一个纳秒值,
/// 同一纳秒值下的唯一性靠进程内自增序号兜底。
fn suffix_with(nanos: u128) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    format!(
        "{}-{}-{}",
        std::process::id(),
        nanos,
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// 测试用临时目录:创建即唯一,离开作用域时删掉整个目录(连同里面的东西)。
///
/// 用法:`let dir = TestDir::new("clipboard-items-test");` 之后 `&dir`、`dir.join(..)` 都行(自动解引用成 `Path`)。
/// 当内联实参用(`foo(&TestDir::new(..))`)时那条语句一结束目录就被删——只适合「用一下就丢」的场合。
pub(crate) struct TestDir {
    path: PathBuf,
}

impl TestDir {
    /// 在系统临时目录下建 `<prefix>-<进程号>-<纳秒>-<序号>`。前缀由各测试文件自己定,排查残留时好认。
    pub(crate) fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", unique_suffix()));
        std::fs::create_dir_all(&path).expect("创建测试临时目录失败");
        Self { path }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Deref for TestDir {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for TestDir {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

impl std::fmt::Debug for TestDir {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "TestDir({})", self.path.display())
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        // 目录已经不在了不算错;别的失败只打一行——drop 里不能 panic
        if let Err(e) = std::fs::remove_dir_all(&self.path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!(
                    "[test_support] 删测试临时目录失败 {}: {e}",
                    self.path.display()
                );
            }
        }
    }
}

/// 测试用临时文件:离开作用域时删掉。
pub(crate) struct TempFile {
    path: PathBuf,
}

impl TempFile {
    /// 在系统临时目录下建 `<prefix>-<进程号>-<纳秒>-<序号>.<ext>`,写入 `bytes`。
    pub(crate) fn create(prefix: &str, ext: &str, bytes: &[u8]) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}.{}", unique_suffix(), ext));
        std::fs::write(&path, bytes).expect("写测试临时文件失败");
        Self { path }
    }

    /// 接管一个已经存在的文件(比如被测代码自己创建的锁文件):只负责离开作用域时删掉它。
    pub(crate) fn adopt(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// 文件名(不含目录)。不是合法 UTF-8 时 panic——测试里不会出现。
    pub(crate) fn name(&self) -> &str {
        self.path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("测试临时文件名不是 UTF-8")
    }
}

impl Deref for TempFile {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for TempFile {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

impl std::fmt::Debug for TempFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "TempFile({})", self.path.display())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        // 文件已经不在了不算错;别的失败只打一行——drop 里不能 panic
        if let Err(e) = std::fs::remove_file(&self.path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!(
                    "[test_support] 删测试临时文件失败 {}: {e}",
                    self.path.display()
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// 建出来的目录存在,名字是 `<前缀>-<进程号>-<纳秒>-<序号>` 的形状
    /// (去前缀后拆 `-` 恰 3 段、后 3 段都是数字)。
    #[test]
    fn test_dir_new_creates_dir_with_unique_suffix_shape() {
        let dir = TestDir::new("x-test");
        assert!(dir.path().is_dir(), "TestDir::new 应建出目录: {}", dir.path().display());
        let name = dir
            .path()
            .file_name()
            .and_then(|n| n.to_str())
            .expect("目录名不是 UTF-8");
        let rest = name
            .strip_prefix("x-test-")
            .expect("目录名应以 x-test- 开头");
        let parts: Vec<&str> = rest.split('-').collect();
        assert_eq!(parts.len(), 3, "去前缀后应恰 3 段,实际: {name}");
        for part in &parts {
            assert!(
                part.parse::<u64>().is_ok(),
                "后 3 段都应是数字,段 {part} 不是(名字: {name})"
            );
        }
    }

    /// 连续建 200 个,名字互不相同。
    #[test]
    fn test_dir_names_distinct_across_repeated_creation() {
        let mut names = HashSet::new();
        for _ in 0..200 {
            let dir = TestDir::new("x-test");
            assert!(
                names.insert(dir.path().to_path_buf()),
                "目录名重复: {}",
                dir.path().display()
            );
        }
        assert_eq!(names.len(), 200, "200 个目录名应互不相同");
    }

    /// drop 后目录连同里面的文件一起消失。
    #[test]
    fn test_dir_drop_removes_directory_and_contents() {
        let dir = TestDir::new("x-test");
        let path = dir.path().to_path_buf();
        std::fs::write(path.join("inner.txt"), b"payload").expect("写目录内文件失败");
        assert!(path.is_dir(), "前提:目录存在");
        drop(dir);
        assert!(!path.exists(), "drop 后目录连同内容应一起消失");
    }

    /// 目录在 drop 之前已被手动删掉 → drop 不 panic。
    #[test]
    fn test_dir_drop_tolerates_missing_directory() {
        let dir = TestDir::new("x-test");
        let path = dir.path().to_path_buf();
        std::fs::remove_dir_all(&path).expect("手动删目录失败");
        drop(dir);
        assert!(!path.exists(), "手动删掉的目录不应复活");
    }

    /// 写入的内容读出来一致;name() 以扩展名结尾且不含目录。
    #[test]
    fn temp_file_create_writes_content_and_exposes_name() {
        let file = TempFile::create("x", "png", b"abc");
        assert_eq!(
            std::fs::read(file.path()).expect("读临时文件失败"),
            b"abc",
            "写入内容应原样可读"
        );
        let name = file.name();
        assert!(name.ends_with(".png"), "name 应以 .png 结尾,实际: {name}");
        assert!(!name.contains('/') && !name.contains(std::path::MAIN_SEPARATOR),
            "name 不应含目录,实际: {name}");
    }

    /// adopt 接管的文件在 drop 后消失。
    #[test]
    fn temp_file_adopt_deletes_file_on_drop() {
        let dir = TestDir::new("x-test");
        let inner = dir.path().join("adopted.bin");
        std::fs::write(&inner, b"keepme").expect("写被接管文件失败");
        assert!(inner.exists(), "前提:被接管文件存在");
        {
            let guard = TempFile::adopt(inner.clone());
            assert!(guard.path().exists(), "接管后文件应仍在");
        }
        assert!(!inner.exists(), "adopt 接管的文件在 drop 后应消失");
    }

    /// 同一个纳秒值连续取 200 次后缀:200 个互不相同,且都以 `<进程号>-<纳秒>-` 开头。
    /// 并行测试确实会拿到同一纳秒值,该值下的唯一性完全靠序号兜底。
    #[test]
    fn suffix_with_same_nanos_yields_distinct_values() {
        let nanos: u128 = 1_700_000_000_123_456_789;
        let prefix = format!("{}-{nanos}-", std::process::id());
        let mut seen = HashSet::new();
        for _ in 0..200 {
            let suffix = suffix_with(nanos);
            assert!(
                seen.insert(suffix.clone()),
                "同一纳秒值下后缀重复: {suffix}"
            );
        }
        assert_eq!(seen.len(), 200, "200 个后缀应互不相同");
        for suffix in &seen {
            assert!(
                suffix.starts_with(&prefix),
                "后缀应以 {prefix} 开头,实际: {suffix}"
            );
        }
    }
}
