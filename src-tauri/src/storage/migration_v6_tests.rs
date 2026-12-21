//! v6 迁移(存量图片字节数回填)专用测试 — 文件级挂载于 migration.rs 末尾。
//!
//! 夹具做法:`init_db_in_memory()`(建到 v6 结构)→ `write_version(5)` 把版本拨回 5 →
//! 手插条目 + 若干「v5 时代的格式行」→ 调被测函数。
//! 格式行用绑定参数插,`data_blob` 绑 NULL(`None::<Vec<u8>>`),不用 SQL 字面量 `''`
//! (字面量存成 TEXT,读 blob 时类型不匹配)。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use rusqlite::{params, Connection};

use super::*;
use crate::storage::{init_db_in_memory, init_db_in_memory_v1};

/// 极小临时文件守卫:在系统临时目录下建文件,Drop 时删。
/// 不建子目录、不另写临时目录助手。
struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn create(bytes: &[u8]) -> Self {
        // 进程号 + 纳秒时间戳 + 序号,保证同进程内连续建文件也不重名
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("系统时间早于 UNIX_EPOCH")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "shitie-v6-{}-{}-{}.png",
            std::process::id(),
            nanos,
            SEQ.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::write(&path, bytes).expect("写临时图片文件失败");
        TempFileGuard { path }
    }

    /// file_path 列存相对路径,这里只取文件名。
    fn name(&self) -> &str {
        self.path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("临时文件名非 UTF-8")
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// 插一条条目,返回 item id。
fn insert_item(conn: &Connection) -> i64 {
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
         VALUES (1000, 1000, 'v6 图片', 'image')",
        [],
    )
    .expect("插入条目失败");
    conn.last_insert_rowid()
}

/// 插一条「v5 时代的格式行」,返回格式行 id。
fn insert_format_row(conn: &Connection, item_id: i64, file_path: Option<&str>, size: i64) -> i64 {
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, data_blob, file_path, size) \
         VALUES (?1, 'public.png', ?2, ?3, ?4)",
        params![item_id, None::<Vec<u8>>, file_path, size],
    )
    .expect("插入格式行失败");
    conn.last_insert_rowid()
}

/// 读某格式行的 size。
fn read_size(conn: &Connection, id: i64) -> i64 {
    conn.query_row(
        "SELECT size FROM clipboard_formats WHERE id = ?1",
        [id],
        |r| r.get(0),
    )
    .expect("读 size 失败")
}

/// v5 时代夹具:内存库建到最新结构后把版本拨回 5。
fn conn_at_v5() -> Connection {
    let conn = init_db_in_memory().expect("init 失败");
    write_version(&conn, 5).expect("拨回 v5 失败");
    conn
}

/// V6-1:存量图片行(有路径、size=0)回填为磁盘文件实际大小,版本到 6。
#[test]
fn v5_to_v6_backfills_image_size_from_file() {
    let file = TempFileGuard::create(&[0u8; 1234]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let row = insert_format_row(&conn, item, Some(file.name()), 0);

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("migrate 应成功");

    assert_eq!(read_size(&conn, row), 1234, "size 应回填为磁盘文件大小");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// V6-2:文件读不到 → 该行保持 0,迁移整体仍成功(读盘错误不该挡住应用启动)。
#[test]
fn v6_missing_file_keeps_zero_and_succeeds() {
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let row = insert_format_row(&conn, item, Some("no-such-file-shitie-v6.png"), 0);

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("文件读不到不应让迁移失败");

    assert_eq!(read_size(&conn, row), 0, "读不到的行保持 0");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// V6-3:只动「有 file_path 且 size=0」的行,其余行原样。
#[test]
fn v6_only_touches_zero_size_file_rows() {
    let file_a = TempFileGuard::create(&[0u8; 100]);
    let file_b = TempFileGuard::create(&[0u8; 200]); // 磁盘 200 字节,≠ 777
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let a = insert_format_row(&conn, item, Some(file_a.name()), 0); // 应回填
    let b = insert_format_row(&conn, item, Some(file_b.name()), 777); // 不动
    let c = insert_format_row(&conn, item, None, 0); // 不动
    let d = insert_format_row(&conn, item, None, 55); // 不动

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("migrate 应成功");

    assert_eq!(read_size(&conn, a), 100, "(a) 有路径且 0 → 回填为文件大小");
    assert_eq!(read_size(&conn, b), 777, "(b) size 非 0 → 不动");
    assert_eq!(read_size(&conn, c), 0, "(c) 无路径 → 不动");
    assert_eq!(read_size(&conn, d), 55, "(d) 无路径且非 0 → 不动");
}

/// V6-4:迁移完重跑一次,结果不变(不累加、版本不回退)。
#[test]
fn v6_rerun_changes_nothing() {
    let file = TempFileGuard::create(&[0u8; 1234]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let row = insert_format_row(&conn, item, Some(file.name()), 0);

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("第一次 migrate");
    migrate(&conn, &tmp).expect("第二次 migrate 应幂等");

    assert_eq!(read_size(&conn, row), 1234, "重跑不累加");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// V6-5:回填中途失败(触发器拦 UPDATE)→ 返回 Err、版本仍 5、size 仍 0;
/// 解除拦截后重跑能成功(不会卡死在半截)。
#[test]
fn v6_failure_rolls_back_version_and_sizes() {
    let file = TempFileGuard::create(&[0u8; 1234]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let row = insert_format_row(&conn, item, Some(file.name()), 0);

    conn.execute_batch(
        "CREATE TRIGGER v6_block_size_update \
         BEFORE UPDATE OF size ON clipboard_formats \
         BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    )
    .expect("建触发器失败");

    let tmp = std::env::temp_dir();
    let result = migrate_to_v6(&conn, &tmp);
    assert!(result.is_err(), "UPDATE 被触发器拦下应返回 Err");

    assert_eq!(read_version(&conn).unwrap(), 5, "失败后版本仍是 5");
    assert_eq!(read_size(&conn, row), 0, "失败后 size 仍 0");

    conn.execute_batch("DROP TRIGGER v6_block_size_update;")
        .expect("删触发器失败");
    migrate(&conn, &tmp).expect("解除拦截后重跑应成功");
    assert_eq!(read_size(&conn, row), 1234, "失败后能重来");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// V6-6:新库(版本 0)一路升到 v6,`images_dir` 传空路径也成功(无存量行,不会读盘)。
#[test]
fn fresh_db_reaches_v6_without_touching_images_dir() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    migrate(&conn, Path::new("")).expect("migrate 应成功(目录不存在也不报错)");
    assert_eq!(read_version(&conn).unwrap(), 6);
}
