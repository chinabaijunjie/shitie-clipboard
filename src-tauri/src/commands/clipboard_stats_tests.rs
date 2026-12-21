//! storage_stats 存储统计契约测试(命令层:storage_stats_with_conn 的 total 口径)
//!
//! 挂在 clipboard_tests.rs 的 tests 模块下作子模块(`use super::*` 即 tests),
//! 复用其私有助手(init_db_in_memory 等);只放「存储统计总数」主题的用例,
//! 与父文件的列表/回填/预览用例分开。夹具直接 INSERT 控制类型/子类型,不走入库路径。

use super::*;

/// 直接 INSERT 一条条目(类型/子类型精确控制,不走入库路径;8 列全给值,
/// pinyin 给空串——统计口径与拼音无关)。返回自增 id;时间戳用递增计数器,
/// 保证 last_copied_at 不撞车。
fn insert_item(conn: &Connection, title: &str, kind: &str, subtype: Option<&str>) -> i64 {
    static TS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(1000);
    let ts = TS.fetch_add(1000, std::sync::atomic::Ordering::SeqCst);
    let st = crate::storage::search::bigram_cjk(title);
    conn.execute(
        "INSERT INTO clipboard_items \
         (first_copied_at, last_copied_at, title, search_text, content_kind, content_subtype, pinyin_full, pinyin_initials) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![ts, ts, title, &st, kind, subtype, "", ""],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// 统计口径的标准夹具:2 条 text/NULL、1 条 text/link、1 条 text/markdown、
/// 1 条 image/NULL,共 5 条(链接 / Markdown 从 text 里带子类型拆出)。
fn insert_stats_fixture(conn: &Connection) {
    insert_item(conn, "纯文字甲", "text", None);
    insert_item(conn, "纯文字乙", "text", None);
    insert_item(conn, "一条链接", "text", Some("link"));
    insert_item(conn, "一段Markdown", "text", Some("markdown"));
    insert_item(conn, "一张图片", "image", None);
}

#[test]
fn storage_stats_total_includes_link_and_markdown() {
    let conn = init_db_in_memory().expect("内存 DB");
    insert_stats_fixture(&conn);
    let stats = storage_stats_with_conn(&conn).unwrap();
    assert_eq!(stats.total, 5, "总数应含链接/Markdown,共 5 条,实际: {}", stats.total);
    assert_eq!(stats.by_kind.text, 2, "text 只计无子类型的 2 条");
    assert_eq!(stats.by_kind.link, 1);
    assert_eq!(stats.by_kind.markdown, 1);
    assert_eq!(stats.by_kind.image, 1);
    assert_eq!(stats.by_kind.rich, 0);
    assert_eq!(stats.by_kind.file, 0);
    assert_eq!(stats.by_kind.mixed, 0);
}

#[test]
fn storage_stats_total_equals_item_count_and_sum_of_by_kind() {
    let conn = init_db_in_memory().expect("内存 DB");
    insert_stats_fixture(&conn);
    let stats = storage_stats_with_conn(&conn).unwrap();
    let db_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM clipboard_items", [], |r| r.get(0))
        .unwrap();
    assert_eq!(stats.total, db_count, "total 应等于表内全部条数");
    let sum = stats.by_kind.text
        + stats.by_kind.rich
        + stats.by_kind.image
        + stats.by_kind.file
        + stats.by_kind.mixed
        + stats.by_kind.link
        + stats.by_kind.markdown;
    assert_eq!(stats.total, sum, "total 应等于七个分项之和");
}

#[test]
fn storage_stats_empty_db_total_is_zero() {
    let conn = init_db_in_memory().expect("内存 DB");
    let stats = storage_stats_with_conn(&conn).unwrap();
    assert_eq!(stats.total, 0, "空库总数应为 0");
    assert_eq!(stats.by_kind.text, 0);
    assert_eq!(stats.by_kind.rich, 0);
    assert_eq!(stats.by_kind.image, 0);
    assert_eq!(stats.by_kind.file, 0);
    assert_eq!(stats.by_kind.mixed, 0);
    assert_eq!(stats.by_kind.link, 0);
    assert_eq!(stats.by_kind.markdown, 0);
}
