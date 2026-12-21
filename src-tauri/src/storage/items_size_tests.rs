// items 大小记录测试(WP-6 F3 入库半)。
//
// 目标:图片格式行入库时按磁盘文件大小记 `clipboard_formats.size`,
// 「存储占用」与容量上限清理才认图片字节。存量数据回填是下一包(迁移),不在本文件范围。
//
// 挂载点:items.rs 内联 `mod tests` 体内最后一行
// (`mod size_tests { include!("items_size_tests.rs"); }`,见挂载处注释)。
// 挂在 tests 里是为了 `use super::*;` 直接复用父模块的私有助手
// `db()` / `test_images_dir()` / `test_png_bytes()`,不另复制临时目录助手。
// 注:本文件经 include! 内联,不能用 //! 文档注释(宏展开不接受内部文档注释,E0753)。

use super::*;

// ===== format_row_size 纯函数 =====

#[test]
fn format_row_size_non_empty_data_uses_data_len() {
    // 字节内容非空(文本类格式)→ 按内容长度
    let dir = test_images_dir();
    let fmt = FormatInput { uti: UTI_PLAIN_TEXT, data: b"hello", file_path: None };
    assert_eq!(format_row_size(&dir, &fmt), 5, "字节内容非空按长度记");
}

#[test]
fn format_row_size_empty_data_reads_file_size() {
    // 内容为空 + file_path 指向真实文件 → 按文件大小
    let dir = test_images_dir();
    std::fs::write(dir.join("real.png"), b"0123456789").unwrap();
    let fmt = FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some("real.png"),
    };
    assert_eq!(format_row_size(&dir, &fmt), 10, "应等于文件字节数");
}

#[test]
fn format_row_size_empty_data_no_file_path_is_zero() {
    // 内容为空 + 无 file_path → 0
    let dir = test_images_dir();
    let fmt = FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: None,
    };
    assert_eq!(format_row_size(&dir, &fmt), 0, "无内容无文件按 0 记");
}

// ===== 入库(insert_formats 路径)=====

#[test]
fn insert_image_row_records_disk_file_size() {
    let conn = db();
    let dir = test_images_dir();
    let png = test_png_bytes();

    // 生产时序:图片先由 image_store 写盘,再入库(data 为空、file_path 指向磁盘)
    let meta = crate::clipboard::image_store::save_image(&png, &dir).unwrap();
    let orig_path = dir.join(meta.rel_path.as_str());
    let file_len = std::fs::metadata(&orig_path).unwrap().len() as i64;

    let text = b"hello".to_vec();
    let rel = meta.rel_path.as_str().to_string();
    let formats = vec![
        FormatInput { uti: crate::clipboard::uti::UTI_PNG, data: &[], file_path: Some(rel.as_str()) },
        FormatInput { uti: UTI_PLAIN_TEXT, data: &text, file_path: None },
    ];
    let item = insert_or_update_multi(&conn, &formats, ContentKind::Image, "截图", &dir).unwrap();

    let png_size: i64 = conn
        .query_row(
            "SELECT size FROM clipboard_formats WHERE item_id = ?1 AND uti = ?2",
            params![item.id, crate::clipboard::uti::UTI_PNG],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(png_size, file_len, "图片行 size 应等于磁盘文件大小");
    assert_eq!(png_size, png.len() as i64, "也等于 PNG 字节数");

    let text_size: i64 = conn
        .query_row(
            "SELECT size FROM clipboard_formats WHERE item_id = ?1 AND uti = ?2",
            params![item.id, UTI_PLAIN_TEXT],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(text_size, 5, "同批纯文本行仍按字节长度记");
}

// ===== 去重替换路径(replace_formats)=====

#[test]
fn dedup_replace_keeps_image_file_size() {
    let conn = db();
    let dir = test_images_dir();
    let png = test_png_bytes();
    let meta = crate::clipboard::image_store::save_image(&png, &dir).unwrap();
    let file_len = std::fs::metadata(dir.join(meta.rel_path.as_str())).unwrap().len() as i64;

    let rel = meta.rel_path.as_str().to_string();
    let formats = vec![FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some(rel.as_str()),
    }];

    let first = insert_or_update_multi(&conn, &formats, ContentKind::Image, "同一张图", &dir).unwrap();
    // 第二次同图同格式 → 命中去重,formats 整体替换(走 replace_formats)
    let second = insert_or_update_multi(&conn, &formats, ContentKind::Image, "同一张图", &dir).unwrap();
    assert_eq!(first.id, second.id, "同图(file_path 相同)应去重命中同一条");
    assert_eq!(second.copy_count, 2);

    let size: i64 = conn
        .query_row(
            "SELECT size FROM clipboard_formats WHERE item_id = ?1 AND uti = ?2",
            params![second.id, crate::clipboard::uti::UTI_PNG],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(size, file_len, "替换后图片行 size 仍应为文件大小,不能被写回 0");
}

// ===== 图片文件不存在 =====

#[test]
fn insert_image_row_with_missing_file_records_zero() {
    // file_path 指向不存在的文件 → 入库 Ok(只告警),size 按 0 记
    let conn = db();
    let dir = test_images_dir();
    let formats = vec![FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some("zz/missing.png"),
    }];
    let item = insert_or_update_multi(&conn, &formats, ContentKind::Image, "孤儿图", &dir)
        .expect("文件读不到只告警,入库仍应 Ok");
    let size: i64 = conn
        .query_row(
            "SELECT size FROM clipboard_formats WHERE item_id = ?1 AND uti = ?2",
            params![item.id, crate::clipboard::uti::UTI_PNG],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(size, 0, "文件读不到按 0 记");
}

// ===== 容量清理认图片字节 =====

#[test]
fn cleanup_by_capacity_counts_image_bytes() {
    let conn = db();
    let dir = test_images_dir();

    // 1_500_000 字节文件(任意内容,不必是合法 PNG)
    let rel = "bb/big.png";
    std::fs::create_dir_all(dir.join("bb")).unwrap();
    std::fs::write(dir.join(rel), vec![0u8; 1_500_000]).unwrap();

    let formats = vec![FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some(rel),
    }];
    let item = insert_or_update_multi(&conn, &formats, ContentKind::Image, "大图", &dir).unwrap();

    let row_size: i64 = conn
        .query_row(
            "SELECT size FROM clipboard_formats WHERE item_id = ?1 AND uti = ?2",
            params![item.id, crate::clipboard::uti::UTI_PNG],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(row_size, 1_500_000, "该图片行的 size 应等于文件字节数");
    assert_eq!(
        crate::storage::cleanup::total_storage_bytes(&conn).unwrap(),
        1_500_000,
        "图片字节应计入总占用"
    );

    // 上限 1MB < 1.5MB → 应删 1 条
    let deleted = crate::storage::cleanup::cleanup_by_capacity(&conn, 1, &dir).unwrap();
    assert_eq!(deleted, 1, "容量上限应因图片字节触发删 1 条");
    assert_eq!(
        crate::storage::cleanup::total_storage_bytes(&conn).unwrap(),
        0,
        "删除后总占用应为 0"
    );
}
