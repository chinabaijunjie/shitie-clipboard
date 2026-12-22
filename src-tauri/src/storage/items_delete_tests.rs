//! delete 置顶拦截测试 — 置顶条目不允许删除。
//!
//! 拦截必须在删磁盘图片之前(items::delete 现在先删图片文件再删 DB 行),
//! 否则置顶图片条目被拦下但原图已经没了 → delete_pinned_image_keeps_files_on_disk 钉这条。
//!
//! 单独成文件的原因:items.rs 已 1500+ 行(已知大块头债),不再往里塞测试。
//! 挂载点在 items.rs 末尾(`#[cfg(test)] #[path = "items_delete_tests.rs"] mod delete_tests;`)。

use super::*;
use crate::storage::init_db_in_memory;

fn db() -> Connection {
    init_db_in_memory().expect("内存 DB 初始化应成功")
}

/// 测试用图片目录(每次调用一个新目录,离开作用域自动删)。
fn test_images_dir() -> crate::test_support::TestDir {
    crate::test_support::TestDir::new("clipboard-items-deltest")
}

/// 测试用 PNG(2x2 红色,通过 image crate 生成,可靠)。样板同 items.rs tests。
fn test_png_bytes() -> Vec<u8> {
    use image::{ImageBuffer, Rgba};
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_fn(2, 2, |_, _| Rgba([255, 0, 0, 255]));
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut bytes), image::ImageFormat::Png)
        .unwrap();
    bytes
}

fn count(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

/// 用例 1:置顶 → delete → Err(ITEM_PINNED),DB 行与 formats 行都保留。
#[test]
fn delete_pinned_returns_item_pinned_and_keeps_row() {
    let conn = db();
    let dir = test_images_dir();
    let item = insert_or_update(&conn, "置顶文本", &dir).unwrap();
    assert!(toggle_pin(&conn, item.id).unwrap(), "置顶应返回 true");

    let err = delete(&conn, item.id, &dir).unwrap_err();
    assert_eq!(
        err.code,
        crate::error::codes::ITEM_PINNED,
        "删除置顶条目应返回 ITEM_PINNED,实际: {} ({})",
        err.code,
        err.message
    );

    assert_eq!(count(&conn, "SELECT COUNT(*) FROM clipboard_items"), 1, "条目行应保留");
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM clipboard_formats"), 1, "formats 行应保留");
}

/// 用例 2:置顶 → 取消置顶 → delete → Ok,行数归 0。
#[test]
fn delete_after_unpin_succeeds() {
    let conn = db();
    let dir = test_images_dir();
    let item = insert_or_update(&conn, "取消置顶后删", &dir).unwrap();
    toggle_pin(&conn, item.id).unwrap();
    assert!(!toggle_pin(&conn, item.id).unwrap(), "再切一次应取消置顶(返回 false)");

    delete(&conn, item.id, &dir).unwrap();
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM clipboard_items"), 0);
}

/// 用例 3:置顶图片条目 delete 被拦时,磁盘原图与缩略图零改动;
/// 取消置顶后 delete 成功,两个文件都清除。
#[test]
fn delete_pinned_image_keeps_files_on_disk() {
    let conn = db();
    let images_dir = test_images_dir();
    let png = test_png_bytes();

    let meta = crate::clipboard::image_store::save_image(&png, &images_dir).unwrap();
    let orig_path = images_dir.join(meta.rel_path.as_str());
    let thumb_path = images_dir.join(meta.thumb_rel_path.as_str());
    assert!(orig_path.exists(), "原图应存在");
    assert!(thumb_path.exists(), "缩略图应存在");

    let formats = vec![FormatInput {
        uti: crate::clipboard::uti::UTI_PNG,
        data: &[],
        file_path: Some(meta.rel_path.as_str()),
    }];
    let item =
        insert_or_update_multi(&conn, &formats, ContentKind::Image, "置顶图", &images_dir).unwrap();
    toggle_pin(&conn, item.id).unwrap();

    // 拦截:Err(ITEM_PINNED),磁盘文件零改动
    let err = delete(&conn, item.id, &images_dir).unwrap_err();
    assert_eq!(err.code, crate::error::codes::ITEM_PINNED);
    assert!(orig_path.exists(), "置顶被拦后原图应还在");
    assert!(thumb_path.exists(), "置顶被拦后缩略图应还在");

    // 取消置顶 → 删除成功,原图与缩略图都清除
    toggle_pin(&conn, item.id).unwrap();
    delete(&conn, item.id, &images_dir).unwrap();
    assert!(!orig_path.exists(), "删除后原图应清除");
    assert!(!thumb_path.exists(), "删除后缩略图应清除");
}

/// 钉「删不存在的 id 仍返回 Ok」:COALESCE 查询对不存在的行返回 0(pinned=0),放行。
#[test]
fn delete_nonexistent_still_ok_with_pinned_check() {
    let conn = db();
    let dir = test_images_dir();
    delete(&conn, 9999, &dir).unwrap();
}

/// 删除路径上图片路径行读不出(非法 UTF-8)→ 跳过并计数,行照删;好行照常引用计数清盘。
///
/// 选「行照删 + 日志留痕」:坏格式行不该让条目永远删不掉(否则清理事务也会被卡);
/// 读不出的路径无法清盘,孤儿风险靠 error 日志(带条目 id)归因。
#[test]
fn delete_counts_unreadable_image_path_row_and_still_deletes() {
    let conn = db();
    let images_dir = test_images_dir();
    let png = test_png_bytes();
    let meta = crate::clipboard::image_store::save_image(&png, &images_dir).unwrap();
    let orig_path = images_dir.join(meta.rel_path.as_str());
    assert!(orig_path.exists(), "原图应存在");

    // 手插 image 条目 + 两行格式:一行好路径(真文件)、一行非法 UTF-8 路径
    let item_id: i64 = conn
        .query_row(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
             VALUES (1, 1, '坏路径图', 'image') RETURNING id",
            [],
            |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, 'public.png', ?2, 0)",
        params![item_id, meta.rel_path.as_str()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, 'public.png', CAST(X'FF' AS TEXT), 0)",
        params![item_id],
    )
    .unwrap();

    // 引用数为 1(只有那行好路径指向这张图)
    assert_eq!(
        crate::clipboard::image_store::count_references(&conn, &meta.rel_path).unwrap(),
        1
    );

    let skipped = delete(&conn, item_id, &images_dir).unwrap();
    assert_eq!(skipped, 1, "读不出的图片路径行应计数跳过");

    // 行照删:条目与 formats 全清(CASCADE);好行指向的原图照常引用计数删除
    let left: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_items WHERE id = ?1",
            params![item_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(left, 0, "条目行照删");
    assert!(!orig_path.exists(), "好行指向的原图应照常清盘");
}

/// 清空历史:含非法 UTF-8 图片路径行时整体仍成功,其余行(好路径的文件)照常清理。
#[test]
fn delete_all_with_unreadable_path_row_still_clears() {
    let conn = db();
    let images_dir = test_images_dir();
    let png = test_png_bytes();
    let meta = crate::clipboard::image_store::save_image(&png, &images_dir).unwrap();
    let orig_path = images_dir.join(meta.rel_path.as_str());
    let good_item = insert_or_update_multi(
        &conn,
        &[FormatInput {
            uti: crate::clipboard::uti::UTI_PNG,
            data: &[],
            file_path: Some(meta.rel_path.as_str()),
        }],
        ContentKind::Image,
        "好图",
        &images_dir,
    )
    .unwrap();
    // 一行指向非法 UTF-8 路径的格式行(挂在一个手插的 image 条目上)
    let bad_item: i64 = conn
        .query_row(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, title, content_kind) \
             VALUES (2, 2, '坏路径', 'image') RETURNING id",
            [],
            |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO clipboard_formats (item_id, uti, file_path, size) VALUES (?1, 'public.png', CAST(X'FF' AS TEXT), 0)",
        params![bad_item],
    )
    .unwrap();

    let deleted = delete_all(&conn, &images_dir).unwrap();
    assert_eq!(deleted.len(), 2, "两条条目都计入删除数");
    assert!(deleted.contains(&good_item.id), "好图那条的 id 应在返回列表里");
    assert!(deleted.contains(&bad_item), "坏路径那条的 id 也应在返回列表里");
    assert!(!orig_path.exists(), "好路径的原图应照常清盘");
    let left: i64 = conn
        .query_row("SELECT COUNT(*) FROM clipboard_items", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0, "DB 应完全清空");
}
