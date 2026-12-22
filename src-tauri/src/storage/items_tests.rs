// 条目(items)模块的增删查测试。文件与另两份测试一起放在 storage/ 下,
// 经 items/mod.rs 里的 `#[path = "../items_tests.rs"] mod tests;` 挂载为 items 的子模块,块内 `super` 指向 items。
use super::*;
use crate::storage::init_db_in_memory;

pub(super) fn db() -> Connection {
    init_db_in_memory().expect("内存 DB 初始化应成功")
}

/// 测试用图片目录(这里的测试不实际写图;每次调用一个新目录,离开作用域自动删)。
pub(super) fn test_images_dir() -> crate::test_support::TestDir {
    crate::test_support::TestDir::new("clipboard-items-test")
}

#[test]
fn insert_new_item() {
    let conn = db();
    let item = insert_or_update(&conn, "第一条", &test_images_dir()).expect("插入应成功");
    assert_eq!(item.title, "第一条");
    assert_eq!(item.copy_count, 1);
    assert_eq!(item.content_kind, ContentKind::Text);
}

#[test]
fn duplicate_updates_count() {
    let conn = db();
    let first = insert_or_update(&conn, "重复内容", &test_images_dir()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(10));
    let second = insert_or_update(&conn, "重复内容", &test_images_dir()).unwrap();

    assert_eq!(first.id, second.id, "相同文本应命中同一条");
    assert_eq!(second.copy_count, 2);
    assert!(second.last_copied_at >= first.last_copied_at);
}

#[test]
fn different_text_creates_separate_items() {
    let conn = db();
    let a = insert_or_update(&conn, "AAA", &test_images_dir()).unwrap();
    let b = insert_or_update(&conn, "BBB", &test_images_dir()).unwrap();
    assert_ne!(a.id, b.id);
}

#[test]
fn list_orders_by_last_copied_desc() {
    let conn = db();
    insert_or_update(&conn, "旧", &test_images_dir()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(10));
    insert_or_update(&conn, "新", &test_images_dir()).unwrap();

    let list = list(&conn, 10, 0, &test_images_dir(), None).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].title, "新", "最新复制应排第一");
}

#[test]
fn get_text_returns_stored_content() {
    let conn = db();
    let item = insert_or_update(&conn, "要回填的内容", &test_images_dir()).unwrap();
    let text = get_text(&conn, item.id).unwrap();
    assert_eq!(text, "要回填的内容");
}

#[test]
fn delete_removes_item_and_cascades_formats() {
    let conn = db();
    let item = insert_or_update(&conn, "待删除", &test_images_dir()).unwrap();

    // 删除前 formats 有行
    let fmt_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_formats WHERE item_id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fmt_count, 1);

    delete(&conn, item.id, &test_images_dir()).unwrap();

    // 删除后 items 和 formats 都没了(CASCADE)
    let item_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM clipboard_items WHERE id = ?1", params![item.id], |r| r.get(0))
        .unwrap();
    assert_eq!(item_count, 0);
    let fmt_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_formats WHERE item_id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fmt_count, 0, "CASCADE 应清空 formats");
}

#[test]
fn get_nonexistent_item_returns_not_found() {
    let conn = db();
    let err = get_item(&conn, 9999, &test_images_dir()).unwrap_err();
    assert_eq!(err.code, crate::error::codes::NOT_FOUND);
}

// ===== 置顶功能测试 =====

#[test]
fn toggle_pin_sets_pinned_and_pinned_at() {
    let conn = db();
    let item = insert_or_update(&conn, "要置顶", &test_images_dir()).unwrap();

    let new_pinned = toggle_pin(&conn, item.id).unwrap();
    assert!(new_pinned, "首次 toggle 应返回 true(已置顶)");

    let db_pinned: i64 = conn
        .query_row(
            "SELECT pinned FROM clipboard_items WHERE id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(db_pinned, 1);

    let pinned_at: i64 = conn
        .query_row(
            "SELECT pinned_at FROM clipboard_items WHERE id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(pinned_at > 0, "pinned_at 应有值");
}

#[test]
fn toggle_pin_again_clears() {
    let conn = db();
    let item = insert_or_update(&conn, "置顶再取消", &test_images_dir()).unwrap();

    toggle_pin(&conn, item.id).unwrap();
    let new_pinned = toggle_pin(&conn, item.id).unwrap();
    assert!(!new_pinned, "二次 toggle 应返回 false(已取消)");

    let db_pinned: i64 = conn
        .query_row(
            "SELECT pinned FROM clipboard_items WHERE id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(db_pinned, 0);

    let pinned_at: Option<i64> = conn
        .query_row(
            "SELECT pinned_at FROM clipboard_items WHERE id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(pinned_at.is_none(), "取消置顶后 pinned_at 应为 NULL");
}

#[test]
fn toggle_pin_nonexistent_returns_not_found() {
    let conn = db();
    let err = toggle_pin(&conn, 9999).unwrap_err();
    assert_eq!(err.code, crate::error::codes::NOT_FOUND);
}

#[test]
fn list_pinned_items_first() {
    let conn = db();
    let item_a = insert_or_update(&conn, "普通A", &test_images_dir()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(10));
    let _item_b = insert_or_update(&conn, "普通B", &test_images_dir()).unwrap();

    // 置顶 item_a(最旧的)
    toggle_pin(&conn, item_a.id).unwrap();

    let list = list(&conn, 10, 0, &test_images_dir(), None).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(
        list[0].title, "普通A",
        "置顶项应排第一(即使它最旧)"
    );
    assert!(list[0].pinned, "置顶项 pinned 应为 true");
}

#[test]
fn list_multiple_pinned_ordered_by_pinned_at_desc() {
    let conn = db();
    let item_a = insert_or_update(&conn, "A", &test_images_dir()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(10));
    let item_b = insert_or_update(&conn, "B", &test_images_dir()).unwrap();

    // 先置顶 A,再置顶 B(B 的 pinned_at 更大)
    toggle_pin(&conn, item_a.id).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(10));
    toggle_pin(&conn, item_b.id).unwrap();

    let list = list(&conn, 10, 0, &test_images_dir(), None).unwrap();
    assert_eq!(list[0].title, "B", "最近置顶的 B 应排第一");
    assert_eq!(list[1].title, "A", "先置顶的 A 应排第二");
}

// ===== 多格式写入测试 =====

#[test]
fn insert_multi_writes_all_formats() {
    // 一次复制产生多格式(text + rtf + html),全部写入 formats 表
    let conn = db();
    let text = b"Hello world".to_vec();
    let rtf = b"{\\rtf1 Hello}".to_vec();
    let html = b"<p>Hello</p>".to_vec();
    let formats = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
        FormatInput { uti: "public.rtf", data: &rtf, file_path: None },
        FormatInput { uti: "public.html", data: &html, file_path: None },
    ];
    let item = insert_or_update_multi(&conn, &formats, ContentKind::Rich, "Hello world", &test_images_dir())
        .expect("多格式插入应成功");

    // formats 表应有 3 行
    let fmt_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_formats WHERE item_id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fmt_count, 3, "应写入 3 个格式行");

    // content_kind 应为 rich
    assert_eq!(item.content_kind, ContentKind::Rich);

    // get_formats 能读回 3 个格式
    let read_back = get_formats(&conn, item.id).unwrap();
    assert_eq!(read_back.len(), 3);
    let utis: Vec<&str> = read_back.iter().map(|(u, _, _)| u.as_str()).collect();
    assert!(utis.contains(&"public.utf8-plain-text"));
    assert!(utis.contains(&"public.rtf"));
    assert!(utis.contains(&"public.html"));
}

#[test]
fn insert_multi_writes_search_text_from_plain_text() {
    // search_text 从纯文本格式提取 → bigram
    let conn = db();
    let text = "你好世界".as_bytes().to_vec();
    let rtf = "{\\rtf1 你好世界}".as_bytes().to_vec();
    let formats = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
        FormatInput { uti: "public.rtf", data: &rtf, file_path: None },
    ];
    let item = insert_or_update_multi(&conn, &formats, ContentKind::Rich, "你好世界", &test_images_dir()).unwrap();

    // search_text 应为 bigram(你好世界 → " 你好 好世 世界 ")
    let st: String = conn
        .query_row(
            "SELECT search_text FROM clipboard_items WHERE id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(st, crate::storage::search::bigram_cjk("你好世界"));

    // FTS 触发器应已索引(搜「你好」能命中)
    let hit: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_fts WHERE clipboard_fts MATCH ?1",
            params!["\"你好\""],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hit, 1, "多格式写入后 FTS 应能搜到");
}

#[test]
fn insert_multi_dedup_by_plain_text() {
    // 去重:基于纯文本格式比对,相同文本不新增
    let conn = db();
    let text = "重复内容".as_bytes().to_vec();
    let formats = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
    ];
    let first = insert_or_update_multi(&conn, &formats, ContentKind::Text, "重复内容", &test_images_dir()).unwrap();
    let second = insert_or_update_multi(&conn, &formats, ContentKind::Text, "重复内容", &test_images_dir()).unwrap();

    assert_eq!(first.id, second.id, "相同纯文本应命中同一条");
    assert_eq!(second.copy_count, 2);
}

#[test]
fn insert_multi_image_dedup_by_file_path() {
    // 纯图片(无纯文本格式)按 file_path 去重:同一张图(同 sha256 → 同 file_path)不重复入库
    let conn = db();
    let formats = vec![
        FormatInput { uti: "public.png", data: &[], file_path: Some("ab/1234.png") },
    ];
    let first = insert_or_update_multi(&conn, &formats, ContentKind::Image, "图片 100×100", &test_images_dir()).unwrap();
    let second = insert_or_update_multi(&conn, &formats, ContentKind::Image, "图片 100×100", &test_images_dir()).unwrap();

    assert_eq!(first.id, second.id, "相同图片(file_path 相同)应去重命中同一条");
    assert_eq!(second.copy_count, 2);
}

#[test]
fn insert_multi_different_images_no_dedup() {
    // 不同图片(file_path 不同)不去重
    let conn = db();
    let f1 = vec![FormatInput { uti: "public.png", data: &[], file_path: Some("ab/1111.png") }];
    let f2 = vec![FormatInput { uti: "public.png", data: &[], file_path: Some("cd/2222.png") }];
    let first = insert_or_update_multi(&conn, &f1, ContentKind::Image, "图1", &test_images_dir()).unwrap();
    let second = insert_or_update_multi(&conn, &f2, ContentKind::Image, "图2", &test_images_dir()).unwrap();
    assert_ne!(first.id, second.id, "不同图片应各自入库");
}

#[test]
fn dedup_key_prefers_text() {
    // 有纯文本 → 按文本去重(即使还有图片)
    let text = b"hello".to_vec();
    let formats = vec![
        FormatInput { uti: UTI_PLAIN_TEXT, data: &text, file_path: None },
        FormatInput { uti: "public.png", data: &[], file_path: Some("ab/x.png") },
    ];
    assert_eq!(dedup_key(&formats), Some(DedupKey::Text(&text)));
}

#[test]
fn dedup_key_image_when_no_text() {
    // 无纯文本 + 有图片 → 按图片 file_path
    let formats = vec![
        FormatInput { uti: "public.png", data: &[], file_path: Some("ab/x.png") },
    ];
    assert_eq!(dedup_key(&formats), Some(DedupKey::Image("ab/x.png")));
}

#[test]
fn dedup_key_none_when_unknown_uti() {
    // 非白名单 UTI(无文本无图片无文件URL)→ 不去重
    let data = b"random".to_vec();
    let formats = vec![
        FormatInput { uti: "dyn.some-random", data: &data, file_path: None },
    ];
    assert_eq!(dedup_key(&formats), None);
}

#[test]
fn dedup_key_file_url_when_no_text_no_image() {
    // 无文本无图片 + 有文件 URL → 按文件 URL 去重
    let url = b"file:///Users/test/report.pdf".to_vec();
    let formats = vec![
        FormatInput { uti: "public.file-url", data: &url, file_path: None },
    ];
    assert_eq!(dedup_key(&formats), Some(DedupKey::File(&url)));
}

#[test]
fn insert_multi_dedup_by_file_url() {
    // 文件 URL 去重:相同 URL 复制两次 → 命中同一 item
    let conn = db();
    let url = b"file:///Users/test/report.pdf".to_vec();
    let formats = vec![
        FormatInput { uti: "public.file-url", data: &url, file_path: None },
    ];
    let first = insert_or_update_multi(&conn, &formats, ContentKind::File, "report.pdf", &test_images_dir()).unwrap();
    let second = insert_or_update_multi(&conn, &formats, ContentKind::File, "report.pdf", &test_images_dir()).unwrap();

    assert_eq!(first.id, second.id, "相同文件 URL 应命中同一条");
    assert_eq!(second.copy_count, 2);
}

#[test]
fn insert_multi_different_file_urls_no_dedup() {
    // 不同文件 URL 不去重
    let conn = db();
    let url1 = b"file:///a.pdf".to_vec();
    let url2 = b"file:///b.pdf".to_vec();
    let f1 = vec![FormatInput { uti: "public.file-url", data: &url1, file_path: None }];
    let f2 = vec![FormatInput { uti: "public.file-url", data: &url2, file_path: None }];
    let first = insert_or_update_multi(&conn, &f1, ContentKind::File, "a.pdf", &test_images_dir()).unwrap();
    let second = insert_or_update_multi(&conn, &f2, ContentKind::File, "b.pdf", &test_images_dir()).unwrap();
    assert_ne!(first.id, second.id, "不同文件 URL 应各自入库");
}

#[test]
fn dedup_replaces_formats_on_hit() {
    // G1 修复:A(带 RTF)→B→A(纯文本) 后,旧 RTF 不残留
    let conn = db();
    let text = b"hello".to_vec();
    let rtf = b"{\\rtf1 hello}".to_vec();

    // 第一次:text + rtf
    let formats_with_rtf = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
        FormatInput { uti: "public.rtf", data: &rtf, file_path: None },
    ];
    let first = insert_or_update_multi(&conn, &formats_with_rtf, ContentKind::Rich, "hello", &test_images_dir()).unwrap();

    // 确认第一次有 2 个 formats
    let fmt_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_formats WHERE item_id = ?1",
            params![first.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fmt_count, 2, "首次插入应有 2 个格式行");

    // 第二次:相同文本但只有纯文本(模拟从记事本复制)
    let formats_text_only = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
    ];
    let second = insert_or_update_multi(&conn, &formats_text_only, ContentKind::Text, "hello", &test_images_dir()).unwrap();

    // 应命中同一条
    assert_eq!(first.id, second.id, "相同文本应命中同一条");
    assert_eq!(second.copy_count, 2);

    // formats 应只有 1 行(纯文本),RTF 已被替换掉
    let read_back = get_formats(&conn, second.id).unwrap();
    assert_eq!(read_back.len(), 1, "G1:旧 RTF 应被替换,只剩纯文本");
    assert_eq!(read_back[0].0, "public.utf8-plain-text");
}

#[test]
fn dedup_replaces_formats_keeps_same_formats() {
    // G1 边界:命中去重时新旧 formats 相同 → 替换后格式不变
    let conn = db();
    let text = b"hello".to_vec();
    let rtf = b"{\\rtf1 hello}".to_vec();
    let formats = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
        FormatInput { uti: "public.rtf", data: &rtf, file_path: None },
    ];

    let first = insert_or_update_multi(&conn, &formats, ContentKind::Rich, "hello", &test_images_dir()).unwrap();
    let second = insert_or_update_multi(&conn, &formats, ContentKind::Rich, "hello", &test_images_dir()).unwrap();

    assert_eq!(first.id, second.id);
    assert_eq!(second.copy_count, 2);

    // formats 应仍然是 2 行(相同内容替换)
    let read_back = get_formats(&conn, second.id).unwrap();
    assert_eq!(read_back.len(), 2, "相同 formats 替换后行数不变");
}

#[test]
fn dedup_replaces_formats_drops_old_image() {
    // G1 + 图片引用计数:图片 item 命中去重,新 formats 无图片 → 旧图片磁盘文件应删
    let conn = db();
    let images_dir = test_images_dir();
    let png = test_png_bytes();

    // 存图
    let meta = crate::clipboard::image_store::save_image(&png, &images_dir).unwrap();
    let orig_path = images_dir.join(meta.rel_path.as_str());
    assert!(orig_path.exists(), "原图应存在");

    // 第一次:文本 + 图片(mixed)
    let text = b"screenshot".to_vec();
    let rel_path_str = meta.rel_path.as_str().to_string();
    let formats_with_image = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
        FormatInput { uti: crate::clipboard::uti::UTI_PNG, data: &[], file_path: Some(&rel_path_str) },
    ];
    let first = insert_or_update_multi(
        &conn, &formats_with_image, ContentKind::Mixed, "screenshot", &images_dir,
    ).unwrap();

    // 确认引用数为 1
    assert_eq!(
        crate::clipboard::image_store::count_references(&conn, &meta.rel_path).unwrap(),
        1
    );

    // 第二次:相同文本但只有纯文本(图片被丢弃)
    let formats_text_only = vec![
        FormatInput { uti: "public.utf8-plain-text", data: &text, file_path: None },
    ];
    let second = insert_or_update_multi(
        &conn, &formats_text_only, ContentKind::Text, "screenshot", &images_dir,
    ).unwrap();

    // 命中同一条
    assert_eq!(first.id, second.id);
    assert_eq!(second.copy_count, 2);

    // formats 应只有 1 行(纯文本),PNG 已被替换掉
    let read_back = get_formats(&conn, second.id).unwrap();
    assert_eq!(read_back.len(), 1, "图片 format 应被替换掉");
    assert_eq!(read_back[0].0, "public.utf8-plain-text");

    // 旧图片磁盘文件应被删(引用计数归 0)
    assert!(!orig_path.exists(), "旧图片应被引用计数删除");
}

#[test]
fn single_text_insert_indexes_fts() {
    // 单文本入口(insert_or_update)也应写 search_text + 索引 FTS
    let conn = db();
    let item = insert_or_update(&conn, "搜索测试文本", &test_images_dir()).unwrap();

    let hit: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_fts WHERE clipboard_fts MATCH ?1",
            params!["\"搜索\""],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hit, 1, "M1 单文本入口也应索引 FTS");
    // search_text 写入了
    let st: String = conn
        .query_row(
            "SELECT search_text FROM clipboard_items WHERE id = ?1",
            params![item.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(st, crate::storage::search::bigram_cjk("搜索测试文本"));
}

// ===== 图片引用计数 delete 端到端 =====

/// 测试用 PNG(2x2 红色,通过 image crate 生成,可靠)。
pub(super) fn test_png_bytes() -> Vec<u8> {
    use image::{ImageBuffer, Rgba};
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
        ImageBuffer::from_fn(2, 2, |_, _| Rgba([255, 0, 0, 255]));
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut bytes), image::ImageFormat::Png)
        .unwrap();
    bytes
}

#[test]
fn delete_image_end_to_end_reference_counting() {
    // 端到端:两张图共享同一 file_path(去重命中)→ 删一个保留磁盘,删第二个清盘。
    // test-analyzer 评 8/10 的关键缺口:items::delete 有图片时从未测过(只测纯文本)。
    let conn = db();
    let images_dir = test_images_dir();
    let png = test_png_bytes();

    // 存图(sha256 决定 file_path)
    let meta = crate::clipboard::image_store::save_image(&png, &images_dir).unwrap();
    let orig_path = images_dir.join(meta.rel_path.as_str());
    assert!(orig_path.exists(), "原图应存在");

    // 两个 item 都引用同一图片 file_path(模拟同一张图被两次复制)
    let rel_path_str = meta.rel_path.as_str();
    let formats = vec![FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some(rel_path_str),
    }];
    let item1 = insert_or_update_multi(&conn, &formats, ContentKind::Image, "图1", &images_dir).unwrap();
    // 第二个 item:insert_or_update_multi 会按 Image file_path 去重命中 item1,
    // 所以直接插第二个真实 item + formats 行(模拟两条历史引用同一张图)。
    let item2_id: i64 = conn
        .query_row(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
             VALUES (2,2,'图2','image') RETURNING id",
            [],
            |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1,'public.png',?2,0)",
        params![item2_id, meta.rel_path.as_str()],
    )
    .unwrap();

    // 引用数应为 2
    assert_eq!(
        crate::clipboard::image_store::count_references(&conn, &meta.rel_path).unwrap(),
        2
    );

    // 删 item1:引用数 2 → 1,磁盘文件保留
    delete(&conn, item1.id, &images_dir).unwrap();
    assert!(orig_path.exists(), "引用数仍 1,磁盘文件应保留");

    // 删 item2:引用数 1 → 0,磁盘文件清除
    delete(&conn, item2_id, &images_dir).unwrap();
    assert!(!orig_path.exists(), "引用数归 0,磁盘文件应清除");
}

#[test]
fn delete_image_missing_disk_file_is_ok() {
    // 磁盘文件已不存在(孤儿/手动删)时,delete 不应报错(NotFound 豁免)
    let conn = db();
    let images_dir = test_images_dir();
    // 插一个指向不存在文件的图片 item
    let formats = vec![FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some("ab/nonexistent.png"),
    }];
    let item = insert_or_update_multi(&conn, &formats, ContentKind::Image, "孤儿图", &images_dir).unwrap();
    // delete 应成功(磁盘文件不存在不算错误)
    delete(&conn, item.id, &images_dir).unwrap();
}

// ===== count_by_kind / delete_all 测试 =====

#[test]
fn count_by_kind_groups_correctly() {
    let conn = db();
    let dir = test_images_dir();

    // 插入 2 条纯文本
    insert_or_update(&conn, "text1", &dir).unwrap();
    insert_or_update(&conn, "text2", &dir).unwrap();
    // 插入 1 条链接(会被识别为 text+link)
    insert_or_update(&conn, "https://github.com", &dir).unwrap();
    // 插入 1 条 file
    let file_url = b"file:///tmp/test.pdf".to_vec();
    insert_or_update_multi(
        &conn,
        &[FormatInput {
            uti: crate::clipboard::uti::UTI_FILE_URL,
            data: &file_url,
            file_path: None,
        }],
        ContentKind::File,
        "test.pdf",
        &dir,
    )
    .unwrap();

    let map = count_by_kind(&conn).unwrap();
    // text 无 subtype:2 条
    assert_eq!(*map.get(&("text".to_string(), None)).unwrap_or(&0), 2);
    // text + link:1 条
    assert_eq!(*map.get(&("text".to_string(), Some("link".to_string()))).unwrap_or(&0), 1);
    // file:1 条
    assert_eq!(*map.get(&("file".to_string(), None)).unwrap_or(&0), 1);
}

#[test]
fn count_by_kind_empty_db() {
    let conn = db();
    let map = count_by_kind(&conn).unwrap();
    assert!(map.is_empty(), "空 DB 应返回空 map");
}

#[test]
fn storage_by_kind_splits_subtypes() {
    let mut map = HashMap::new();
    map.insert(("text".to_string(), None), 5);
    map.insert(("text".to_string(), Some("link".to_string())), 3);
    map.insert(("text".to_string(), Some("markdown".to_string())), 2);
    map.insert(("rich".to_string(), Some("link".to_string())), 1);
    map.insert(("image".to_string(), None), 4);

    let bk = storage_by_kind_from_map(&map);
    assert_eq!(bk.text, 5, "纯 text(无 subtype)");
    assert_eq!(bk.link, 4, "text+rich 的 link 合计: 3+1");
    assert_eq!(bk.markdown, 2, "text 的 markdown");
    assert_eq!(bk.image, 4);
    assert_eq!(bk.rich, 0, "无纯 rich(有 link 的被拆走了)");
}

/// 库里全部条目 id 升序(SELECT 无 ORDER BY,顺序不保证,断言前排序)。
fn all_ids_sorted(conn: &Connection) -> Vec<i64> {
    let mut ids: Vec<i64> = conn
        .prepare("SELECT id FROM clipboard_items")
        .unwrap()
        .query_map([], |r| r.get::<_, i64>(0))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    ids.sort_unstable();
    ids
}

#[test]
fn delete_all_clears_everything() {
    let conn = db();
    let dir = test_images_dir();

    // 插入若干条
    insert_or_update(&conn, "text1", &dir).unwrap();
    insert_or_update(&conn, "text2", &dir).unwrap();
    let file_url = b"file:///tmp/a.pdf".to_vec();
    insert_or_update_multi(
        &conn,
        &[FormatInput {
            uti: crate::clipboard::uti::UTI_FILE_URL,
            data: &file_url,
            file_path: None,
        }],
        ContentKind::File,
        "a.pdf",
        &dir,
    )
    .unwrap();

    // 删前把库里的 id 记下来,与返回值比对(能钉住返回的就是真删掉的那些 id)
    let ids_before = all_ids_sorted(&conn);
    assert_eq!(ids_before.len(), 3, "前提:库里应有 3 条");

    let deleted = delete_all(&conn, &dir).unwrap();
    assert_eq!(deleted.len(), 3, "应返回 3 个 id");
    let mut returned_sorted = deleted.clone();
    returned_sorted.sort_unstable();
    assert_eq!(returned_sorted, ids_before, "返回的 id 应与库里的 id 一致(集合相等)");

    // DB 应完全清空
    let item_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM clipboard_items", [], |r| r.get(0))
        .unwrap();
    assert_eq!(item_count, 0);
    let fmt_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM clipboard_formats", [], |r| r.get(0))
        .unwrap();
    assert_eq!(fmt_count, 0, "formats 也应被 CASCADE 清空");
}

#[test]
fn delete_all_on_empty_db() {
    let conn = db();
    let dir = test_images_dir();
    let deleted = delete_all(&conn, &dir).unwrap();
    assert!(deleted.is_empty(), "空 DB 清空应返回空列表");
}

#[test]
fn delete_all_also_removes_pinned_items() {
    // 清空历史的契约:置顶条目不豁免,连置顶一起删(否则清空后残留置顶条目)
    let conn = db();
    let dir = test_images_dir();
    insert_or_update(&conn, "普通条目", &dir).unwrap();
    insert_or_update(&conn, "置顶条目", &dir).unwrap();

    // 前提:置顶其中一条成功,且确实计入了置顶数
    let items_before = list(&conn, 10, 0, &dir, None).unwrap();
    let pinned_id = items_before[0].id;
    assert!(toggle_pin(&conn, pinned_id).unwrap(), "置顶应返回 true");
    assert_eq!(count_pinned(&conn).unwrap(), 1, "前提:应有 1 条置顶");

    let ids_before = all_ids_sorted(&conn);

    let deleted = delete_all(&conn, &dir).unwrap();
    assert_eq!(deleted.len(), 2, "置顶条目不豁免,2 条应全部计入删除数");
    let mut returned_sorted = deleted.clone();
    returned_sorted.sort_unstable();
    assert_eq!(returned_sorted, ids_before, "返回的 id 应含置顶那条在内的全部 id");
    assert!(deleted.contains(&pinned_id), "置顶条目的 id 也在返回列表里(不豁免)");
    assert_eq!(count_pinned(&conn).unwrap(), 0, "清空后置顶数应为 0");
    assert!(
        list(&conn, 10, 0, &dir, None).unwrap().is_empty(),
        "清空后列表应为空"
    );
}
