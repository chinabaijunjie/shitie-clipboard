//! migration 增量迁移测试 — 文件级挂载于 migration.rs 末尾。
//!
//! 主体是 v6 回填(存量图片字节数):夹具做法:`init_db_in_memory()`(建到 v6 结构)
//! → `write_version(5)` 把版本拨回 5 → 手插条目 + 若干「v5 时代的格式行」→ 调被测函数。
//! 格式行用绑定参数插,`data_blob` 绑 NULL(`None::<Vec<u8>>`),不用 SQL 字面量 `''`
//! (字面量存成 TEXT,读 blob 时类型不匹配)。
//! 另含 v2/v3/v5 回填与 v6 收行的坏行回归:行读不出要计数跳过、非 UTF-8 按有损转换。

use std::path::Path;

use rusqlite::{params, Connection};

use super::*;
use crate::storage::{init_db_in_memory, init_db_in_memory_v1};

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

/// 存量图片行(有路径、size=0)回填为磁盘文件实际大小,版本到 6。
#[test]
fn v5_to_v6_backfills_image_size_from_file() {
    let file = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 1234]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let row = insert_format_row(&conn, item, Some(file.name()), 0);

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("migrate 应成功");

    assert_eq!(read_size(&conn, row), 1234, "size 应回填为磁盘文件大小");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// 文件读不到 → 该行保持 0,迁移整体仍成功(读盘错误不该挡住应用启动)。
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

/// 只动「有 file_path 且 size=0」的行,其余行原样。
#[test]
fn v6_only_touches_zero_size_file_rows() {
    let file_a = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 100]);
    let file_b = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 200]); // 磁盘 200 字节,≠ 777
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

/// 迁移完重跑一次,结果不变(不累加、版本不回退)。
#[test]
fn v6_rerun_changes_nothing() {
    let file = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 1234]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let row = insert_format_row(&conn, item, Some(file.name()), 0);

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("第一次 migrate");
    migrate(&conn, &tmp).expect("第二次 migrate 应幂等");

    assert_eq!(read_size(&conn, row), 1234, "重跑不累加");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// 回填中途失败(触发器拦 UPDATE)→ 返回 Err、版本仍 5、size 仍 0;
/// 解除拦截后重跑能成功(不会卡死在半截)。
#[test]
fn v6_failure_rolls_back_version_and_sizes() {
    let file = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 1234]);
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

/// 新库(版本 0)一路升到 v6,`images_dir` 传空路径也成功(无存量行,不会读盘)。
#[test]
fn fresh_db_reaches_v6_without_touching_images_dir() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    migrate(&conn, Path::new("")).expect("migrate 应成功(目录不存在也不报错)");
    assert_eq!(read_version(&conn).unwrap(), 6);
}

/// v6 收行:file_path 非法 UTF-8 的行读不出 → 计数跳过,好行照常收。
#[test]
fn v6_zero_size_rows_count_unreadable_path() {
    let file = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 100]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let good = insert_format_row(&conn, item, Some(file.name()), 0);
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, 'public.png', CAST(X'FF' AS TEXT), 0)",
        params![item],
    )
    .expect("插入坏行失败");

    let (rows, skipped) = zero_size_file_rows(&conn).expect("查询应成功");
    assert_eq!(skipped, 1, "读不出的行应计数跳过");
    assert_eq!(rows, vec![(good, file.name().to_string())], "其余行照常收");
}

/// 迁移遇读不出的路径行:该行保持 size=0,其余行照常回填,版本照常升到 6。
#[test]
fn v6_unreadable_path_row_skipped_still_migrates() {
    let file = crate::test_support::TempFile::create("shitie-v6", "png", &[0u8; 4321]);
    let conn = conn_at_v5();
    let item = insert_item(&conn);
    let good = insert_format_row(&conn, item, Some(file.name()), 0);
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, 'public.png', CAST(X'FF' AS TEXT), 0)",
        params![item],
    )
    .expect("插入坏行失败");

    let tmp = std::env::temp_dir();
    migrate(&conn, &tmp).expect("migrate 应成功");

    assert_eq!(read_size(&conn, good), 4321, "好行照常回填");
    assert_eq!(read_version(&conn).unwrap(), 6, "版本照常升到 6");
}

/// v2 回填遇非 UTF-8 存量行:按有损转换写回(含 U+FFFD),不再静默变空串;
/// 其余好行照常回填。
#[test]
fn migrate_v1_to_v2_backfill_lossy_bytes_keep_content() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    // 坏行:data_blob 是非法 UTF-8 字节(绑定 BLOB,字节读得出、转不成串)
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
         VALUES (1000, 1000, '坏字节', 'text')",
        [],
    )
    .unwrap();
    let bad_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) VALUES (?1, 'public.utf8-plain-text', ?2, 2)",
        rusqlite::params![bad_id, vec![0xFFu8, 0xFEu8]],
    )
    .unwrap();
    // 好行:正常存量数据
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
         VALUES (1001, 1001, '好世界', 'text')",
        [],
    )
    .unwrap();
    let good_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) VALUES (?1, 'public.utf8-plain-text', ?2, ?3)",
        rusqlite::params![good_id, "好世界".as_bytes(), "好世界".len() as i64],
    )
    .unwrap();

    migrate(&conn, Path::new("")).expect("migrate 应成功");

    // 坏行:有损转换,含 U+FFFD,而不是空串
    let bad_st: String = conn
        .query_row(
            "SELECT search_text FROM clipboard_items WHERE id = ?1",
            rusqlite::params![bad_id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        bad_st.contains('\u{FFFD}'),
        "非 UTF-8 存量行应按有损转换回填(含 U+FFFD),实际: {bad_st:?}"
    );
    // 好行:照常回填
    let good_st: String = conn
        .query_row(
            "SELECT search_text FROM clipboard_items WHERE id = ?1",
            rusqlite::params![good_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(good_st, bigram_cjk("好世界"));
}

/// v3 回填遇非 UTF-8 存量行:按有损转换识别子类型(URL 前缀在坏字节后仍保留),
/// 不再因转串失败静默按空串处理。
#[test]
fn migrate_v2_to_v3_backfill_lossy_bytes_keep_subtype() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    migrate_to_v2(&conn).expect("先升到 v2");

    // 坏行:URL + 非法 UTF-8 尾字节
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind, search_text) \
         VALUES (1000, 1000, '坏 URL', 'text', '')",
        [],
    )
    .unwrap();
    let bad_id = conn.last_insert_rowid();
    let bad_bytes = b"https://github.com/a\xFF".to_vec();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) VALUES (?1, 'public.utf8-plain-text', ?2, ?3)",
        rusqlite::params![bad_id, bad_bytes, bad_bytes.len() as i64],
    )
    .unwrap();

    migrate_to_v3(&conn).expect("升到 v3");

    let subtype: String = conn
        .query_row(
            "SELECT content_subtype FROM clipboard_items WHERE id = ?1",
            rusqlite::params![bad_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(subtype, "link", "有损转换后 URL 前缀应仍被识别为 link");
}

/// 回填统计:updated / lossy / skipped 分别计数。读不出的行指 data_blob
/// 存了非 BLOB 值(如整数),按字节读会失败。直接调回填函数断言返回的统计。
#[test]
fn backfill_search_text_counts_updated_lossy_skipped() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    migrate_to_v2(&conn).expect("先建到 v2 结构");

    // 三行:正常字节、非法 UTF-8 字节(有损)、data_blob 存整数(读行失败)
    for (title, blob) in [
        ("正常行", rusqlite::types::Value::Blob(b"hello".to_vec())),
        ("有损行", rusqlite::types::Value::Blob(vec![0xFFu8, 0xFEu8])),
        ("坏行", rusqlite::types::Value::Integer(12345)),
    ] {
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
             VALUES (1000, 1000, ?1, 'text')",
            params![title],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) VALUES (?1, 'public.utf8-plain-text', ?2, 0)",
            params![id, blob],
        )
        .unwrap();
    }

    let stats = backfill_search_text(&conn).expect("回填应成功");
    assert_eq!(
        stats,
        BackfillStats { updated: 2, lossy: 1, skipped: 1 },
        "正常+有损行照常回填(updated=2,其中有损 1),读不出的行计数跳过"
    );
}

/// content_subtype 回填统计:同上口径;纯文本无子类型不计入 updated。
#[test]
fn backfill_content_subtype_counts_updated_lossy_skipped() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    migrate_to_v2(&conn).expect("先建到 v2 结构");
    // 复刻 v3 进入回填前的状态:列已加、存量行待回填
    conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN content_subtype TEXT",
        [],
    )
    .expect("加 content_subtype 列失败");

    // 四行:普通文本、好 URL、URL+坏字节(有损,仍识别为 link)、blob 存整数(读行失败)
    for (title, blob) in [
        ("纯文本", rusqlite::types::Value::Blob(b"just text".to_vec())),
        ("好链接", rusqlite::types::Value::Blob(b"https://github.com".to_vec())),
        ("坏链接", rusqlite::types::Value::Blob(b"https://github.com/\xFF".to_vec())),
        ("坏行", rusqlite::types::Value::Integer(7)),
    ] {
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
             VALUES (1000, 1000, ?1, 'text')",
            params![title],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) VALUES (?1, 'public.utf8-plain-text', ?2, 0)",
            params![id, blob],
        )
        .unwrap();
    }

    let stats = backfill_content_subtype(&conn).expect("回填应成功");
    assert_eq!(
        stats,
        BackfillStats { updated: 2, lossy: 1, skipped: 1 },
        "两个 URL 计入 updated(其一有损),纯文本无子类型不计,读不出的行计数跳过"
    );
}

/// v5 拼音回填收行:非法 UTF-8 的 title 行读不出 → 计数跳过,其余行照常收。
#[test]
fn pinyin_backfill_rows_counts_unreadable_title() {
    let conn = init_db_in_memory_v1().expect("init v1 失败");
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
         VALUES (1000, 1000, '可以搜索', 'text')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
         VALUES (1001, 1001, CAST(X'FF' AS TEXT), 'text')",
        [],
    )
    .unwrap();

    let (rows, skipped) = pinyin_backfill_rows(&conn).expect("查询应成功");
    assert_eq!(skipped, 1, "非法 UTF-8 的 title 行应计数跳过");
    assert_eq!(rows.len(), 1, "其余行照常收");
    assert_eq!(rows[0].1, "可以搜索");
}
