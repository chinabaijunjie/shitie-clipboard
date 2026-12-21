//! 回填准备专项测试 — 正文缺失的格式一律跳过 + 组装后无内容报 ITEM_CONTENT_UNAVAILABLE
//!
//! 挂在 clipboard_tests.rs 的 tests 模块下作子模块(`use super::*` 即 tests),
//! 复用其私有助手(test_images_dir / text_row / init_db_in_memory 等);
//! 只放回填(prepare / assemble)主题的用例,与父文件的列表/搜索/预览用例分开。

use super::*;

// ===== blob_is_missing 纯函数(NULL 与 0 长都算缺失) =====

#[test]
fn blob_is_missing_null_and_empty_true_nonempty_false() {
    assert!(blob_is_missing(&None), "NULL → 缺失");
    assert!(blob_is_missing(&Some(vec![])), "长度 0 → 缺失");
    assert!(!blob_is_missing(&Some(b"x".to_vec())), "非空 → 不缺");
}

// ===== assemble_contents:富文本 / HTML / 文件链接正文缺失一律跳过(与纯文本同一口径) =====
// 条目编号固定 7,只进缺失告警日志,不影响断言。

#[test]
fn assemble_rich_text_null_blob_is_skipped() {
    let formats: [items::FormatRow; 1] = [(uti::UTI_RTF.to_string(), None, None)];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "NULL blob 富文本应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

#[test]
fn assemble_rich_text_empty_blob_is_skipped() {
    let formats: [items::FormatRow; 1] = [(uti::UTI_RTF.to_string(), Some(vec![]), None)];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "0 长富文本应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

#[test]
fn assemble_html_null_blob_is_skipped() {
    let formats: [items::FormatRow; 1] = [(uti::UTI_HTML.to_string(), None, None)];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "NULL blob HTML 应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

#[test]
fn assemble_html_empty_blob_is_skipped() {
    let formats: [items::FormatRow; 1] = [(uti::UTI_HTML.to_string(), Some(vec![]), None)];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "0 长 HTML 应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

#[test]
fn assemble_file_url_null_blob_is_skipped() {
    let formats: [items::FormatRow; 1] = [(uti::UTI_FILE_URL.to_string(), None, None)];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "NULL blob 文件链接应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

#[test]
fn assemble_file_url_empty_blob_is_skipped() {
    let formats: [items::FormatRow; 1] = [(uti::UTI_FILE_URL.to_string(), Some(vec![]), None)];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "0 长文件链接应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

#[test]
fn assemble_plain_text_empty_blob_is_skipped() {
    // 纯文本 0 长(合法 UTF-8 的空串)同样按缺失跳过,不回填空文本
    let formats = [text_row(uti::UTI_PLAIN_TEXT, b"")];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "0 长纯文本应跳过,不进 contents");
    assert!(result.title.is_empty(), "跳过的格式不应贡献 title");
}

#[test]
fn assemble_plain_text_with_null_rtf_keeps_text_only() {
    // 合法纯文本 + NULL 富文本 → 富文本跳过,只剩 1 个 Text,title 是纯文本内容
    let formats: [items::FormatRow; 2] = [
        text_row(uti::UTI_PLAIN_TEXT, b"Hello"),
        (uti::UTI_RTF.to_string(), None, None),
    ];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert_eq!(result.contents.len(), 1, "NULL 富文本应跳过,只留纯文本 1 个");
    match &result.contents[0] {
        ClipboardContent::Text(s) => assert_eq!(s, "Hello", "应保留纯文本内容"),
        _ => panic!("应保留 Text 变体"),
    }
    assert_eq!(result.title, "Hello", "title 取纯文本内容");
}

#[test]
fn assemble_empty_html_with_valid_rtf_keeps_rtf_only() {
    // 0 长 HTML + 合法富文本 → HTML 跳过,只剩 1 个 Rtf(RTF 格式本身不产 title)
    let formats: [items::FormatRow; 2] = [
        (uti::UTI_HTML.to_string(), Some(vec![]), None),
        text_row(uti::UTI_RTF, b"{\\rtf1 Hello}"),
    ];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert_eq!(result.contents.len(), 1, "空 HTML 应跳过,只留富文本 1 个");
    match &result.contents[0] {
        ClipboardContent::Rtf(s) => assert_eq!(s, "{\\rtf1 Hello}", "应保留 RTF 内容"),
        _ => panic!("应保留 Rtf 变体"),
    }
    assert!(result.title.is_empty(), "跳过的 HTML 不应贡献 title");
}

#[test]
fn assemble_all_four_formats_missing_yield_empty_result() {
    // 四种格式全缺失(纯文本 0 长 / 富文本 NULL / HTML 0 长 / 文件链接 NULL)
    // → contents 空、title 空、image_read_error 为 None(prepare 据此报内容不可用)
    let formats: [items::FormatRow; 4] = [
        (uti::UTI_PLAIN_TEXT.to_string(), Some(vec![]), None),
        (uti::UTI_RTF.to_string(), None, None),
        (uti::UTI_HTML.to_string(), Some(vec![]), None),
        (uti::UTI_FILE_URL.to_string(), None, None),
    ];
    let result = assemble_contents(7, &formats, &test_images_dir());

    assert!(result.contents.is_empty(), "四种格式全缺失 → contents 应空");
    assert!(result.title.is_empty(), "全被跳过 → title 应空");
    assert!(result.image_read_error.is_none(), "文本格式缺失不应报图片读盘错误");
}

// ===== prepare_copy_back:组装后无内容 → ITEM_CONTENT_UNAVAILABLE =====

/// 手插一条条目 + 指定格式行(绕过入库路径,构造 NULL / 0 长 blob 这类入库路径产不出的形态)。
/// blob 传 `Some(&[])` 即 0 长 BLOB,传 `None` 即 NULL;file_path 供图片格式行用。
fn insert_item_with_raw_formats(
    conn: &Connection,
    title: &str,
    rows: &[(&str, Option<&[u8]>, Option<&str>)],
) -> i64 {
    conn.execute(
        "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title) VALUES (1, 1, ?1)",
        rusqlite::params![title],
    )
    .unwrap();
    let id = conn.last_insert_rowid();
    for (uti_str, blob, file_path) in rows {
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, file_path, size) \
             VALUES (?1, ?2, ?3, ?4, 0)",
            rusqlite::params![id, uti_str, blob, file_path],
        )
        .unwrap();
    }
    id
}

#[test]
fn prepare_copy_back_with_all_zero_length_formats_returns_item_content_unavailable() {
    // 两行格式都是 0 长 blob(纯文本 / 富文本)→ 全被跳过 → 内容不可用
    // (0 长正文用空 BLOB 绑定构造;'' 文本字面量会存成 TEXT,rusqlite 读 blob 会类型不匹配)
    let conn = init_db_in_memory().unwrap();
    let id = insert_item_with_raw_formats(
        &conn,
        "全 0 长条目",
        &[
            (uti::UTI_PLAIN_TEXT, Some(b"".as_slice()), None),
            (uti::UTI_RTF, Some(b"".as_slice()), None),
        ],
    );

    let err = prepare_copy_back(&conn, id, &test_images_dir())
        .err()
        .expect("全部格式 0 长应返回 Err");
    assert_eq!(err.code, codes::ITEM_CONTENT_UNAVAILABLE);
    assert!(
        err.message.contains("内容缺失"),
        "message 应含「内容缺失」,实际: {}",
        err.message
    );
    assert!(
        err.message.contains("可删除"),
        "message 应含「可删除」,实际: {}",
        err.message
    );
}

#[test]
fn prepare_copy_back_with_only_missing_image_returns_item_content_unavailable() {
    // 只有一行图片格式、file_path 指向不存在的文件 → 读不出 → 内容不可用,
    // 沿用图片读盘错误原文,句尾补「可删除」指引
    let conn = init_db_in_memory().unwrap();
    let id = insert_item_with_raw_formats(
        &conn,
        "图片缺失条目",
        &[(uti::UTI_PNG, None, Some("ab/nonexistent_copyback.png"))],
    );

    let err = prepare_copy_back(&conn, id, &test_images_dir())
        .err()
        .expect("图片读不出应返回 Err");
    assert_eq!(err.code, codes::ITEM_CONTENT_UNAVAILABLE);
    assert!(
        err.message.contains("图片"),
        "message 应含「图片」,实际: {}",
        err.message
    );
    assert!(
        err.message.contains("可删除"),
        "message 应含「可删除」,实际: {}",
        err.message
    );
}
