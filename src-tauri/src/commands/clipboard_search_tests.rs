//! search_items 类型筛选契约测试(命令层:search_page_with_conn 的 kinds 参数)
//!
//! 挂在 clipboard_tests.rs 的 tests 模块下作子模块(`use super::*` 即 tests),
//! 复用其私有助手(test_images_dir / init_db_in_memory 等);
//! 只放「搜索 + 类型筛选」主题的用例,与父文件的列表/回填/预览用例分开。

use super::*;

/// 直接 INSERT 三条可被「苹果」搜到的条目(类型/子类型精确控制;FTS 由触发器自动索引):
/// 苹果文字 text/NULL(ts=1000)、苹果图片 image/NULL(ts=2000)、苹果链接 text/link(ts=3000)
fn setup_kind_page_data() -> Connection {
    let conn = init_db_in_memory().expect("内存 DB");
    let rows: [(&str, &str, Option<&str>); 3] = [
        ("苹果文字", "text", None),
        ("苹果图片", "image", None),
        ("苹果链接", "text", Some("link")),
    ];
    for (i, (title, kind, subtype)) in rows.iter().enumerate() {
        let st = crate::storage::search::bigram_cjk(title);
        let ts = ((i as i64) + 1) * 1000;
        conn.execute(
            "INSERT INTO clipboard_items \
             (first_copied_at, last_copied_at, title, search_text, content_kind, content_subtype, pinyin_full, pinyin_initials) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![ts, ts, title, &st, kind, subtype, "", ""],
        )
        .unwrap();
    }
    conn
}

#[test]
fn search_page_with_kinds_filters_items_and_total() {
    let conn = setup_kind_page_data();
    let dir = test_images_dir();
    // 带 kinds:image → 当前页 items 与 total 都只含筛选后的条目
    let image_page = search_page_with_conn(
        &conn,
        "苹果",
        50,
        0,
        &dir,
        Some(&["image".to_string()]),
    )
    .unwrap();
    assert_eq!(image_page.total, 1, "total 应只计筛选后的条目,实际: {}", image_page.total);
    assert_eq!(image_page.items.len(), 1);
    assert_eq!(image_page.items[0].title, "苹果图片");
}

#[test]
fn search_page_none_and_empty_slice_same_result() {
    let conn = setup_kind_page_data();
    let dir = test_images_dir();
    // 不带 kinds 与带空切片结果必须相同(空 = 不过滤,与 list_items 同约定)
    let no_filter = search_page_with_conn(&conn, "苹果", 50, 0, &dir, None).unwrap();
    let empty: &[String] = &[];
    let empty_filter = search_page_with_conn(&conn, "苹果", 50, 0, &dir, Some(empty)).unwrap();
    assert_eq!(no_filter.total, empty_filter.total);
    let no_ids: Vec<i64> = no_filter.items.iter().map(|i| i.id).collect();
    let empty_ids: Vec<i64> = empty_filter.items.iter().map(|i| i.id).collect();
    assert_eq!(no_ids, empty_ids);
    assert_eq!(no_filter.total, 3, "三份「苹果」都应命中");
}

// ===== 列表路径(list_page_with_conn)的筛选口径守护 =====
// 「文字」筛选不得把 text+link 的条目带出来(kind_where 对普通值要求无子类型)。
// 与搜索路径共用同一 WHERE 构建,但列表这条路径单独守着,防止只改了搜索侧的回归。

#[test]
fn list_page_with_plain_text_kind_excludes_link_items() {
    let conn = setup_kind_page_data();
    let dir = test_images_dir();
    let page = list_page_with_conn(
        &conn,
        50,
        0,
        &dir,
        Some(&["text".to_string()]),
    )
    .unwrap();
    assert_eq!(page.items.len(), 1, "「文字」筛选不应把 text+link 条目带出来");
    assert_eq!(page.items[0].title, "苹果文字");
    assert_eq!(page.total, 1, "total 同口径,只计无子类型的 text");
}

#[test]
fn list_page_with_subtype_kind_returns_only_link() {
    let conn = setup_kind_page_data();
    let dir = test_images_dir();
    let page = list_page_with_conn(
        &conn,
        50,
        0,
        &dir,
        Some(&["subtype:link".to_string()]),
    )
    .unwrap();
    assert_eq!(page.items.len(), 1, "「链接」筛选只应命中 text+link 那条");
    assert_eq!(page.items[0].title, "苹果链接");
    assert_eq!(page.total, 1);
}

#[test]
fn list_page_with_plain_and_subtype_kinds_is_union() {
    let conn = setup_kind_page_data();
    let dir = test_images_dir();
    let page = list_page_with_conn(
        &conn,
        50,
        0,
        &dir,
        Some(&["text".to_string(), "subtype:link".to_string()]),
    )
    .unwrap();
    assert_eq!(page.items.len(), 2, "文字 + 链接 = 并集两条");
    let mut titles: Vec<&str> = page.items.iter().map(|i| i.title.as_str()).collect();
    titles.sort();
    assert_eq!(titles, vec!["苹果文字", "苹果链接"], "不应混入苹果图片");
    assert_eq!(page.total, 2);
}
