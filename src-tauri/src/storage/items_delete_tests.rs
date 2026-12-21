//! delete 置顶拦截测试 — 置顶条目不允许删除(体检 I2)。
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

/// 测试用 images_dir(独立前缀 `clipboard-items-deltest-`,便于测后清理甄别)。
fn test_images_dir() -> std::path::PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "clipboard-items-deltest-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// 测完删掉自己建的临时目录(失败会留 panic 残留,变异跑完后按前缀手工清)。
fn cleanup_dir(dir: &std::path::Path) {
    let _ = std::fs::remove_dir_all(dir);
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
    cleanup_dir(&dir);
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
    cleanup_dir(&dir);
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
    cleanup_dir(&images_dir);
}

/// 钉「删不存在的 id 仍返回 Ok」:COALESCE 查询对不存在的行返回 0(pinned=0),放行。
#[test]
fn delete_nonexistent_still_ok_with_pinned_check() {
    let conn = db();
    let dir = test_images_dir();
    delete(&conn, 9999, &dir).unwrap();
    cleanup_dir(&dir);
}
