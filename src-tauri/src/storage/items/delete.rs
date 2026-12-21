//! items 删除:单条删除(置顶拦截 + 图片引用计数)与清空历史。

use rusqlite::{params, Connection};
use std::path::Path;

use crate::clipboard::types::RelPath;
use crate::error::{codes, AppError};

use crate::storage::collect_rows_or_log;

/// 删除某条(ON DELETE CASCADE 自动清 formats)。
///
/// 图片场景:删 DB 行前,对该 item 的图片格式做引用计数删除
/// (引用数 == 1 时删磁盘原图 + 缩略图)。`images_dir` 为图片根目录。
pub fn delete(conn: &Connection, id: i64, images_dir: &Path) -> Result<(), AppError> {
    delete_with_stats(conn, id, images_dir).map(|_| ())
}

/// [`delete`] 带跳过计数版:图片路径行读不出时跳过,返回跳过的行数(测试断言用)。
pub(super) fn delete_with_stats(conn: &Connection, id: i64, images_dir: &Path) -> Result<usize, AppError> {
    // 第一道:置顶条目不允许删除。必须在删磁盘图片/删 DB 行之前拦下,
    // 否则置顶图片条目被拦时原图已经没了。
    ensure_not_pinned(conn, id)?;

    // 删 DB 前:查该 item 的图片格式 file_path,引用计数删除磁盘文件
    let (image_paths, skipped) = collect_rows_or_log(
        conn
            .prepare("SELECT file_path FROM clipboard_formats WHERE item_id = ?1 AND file_path IS NOT NULL")
            .map_err(|e| AppError::internal(format!("prepare 查图片 file_path 失败: {e}")))?
            .query_map(params![id], |r| {
                let s: String = r.get(0)?;
                Ok(RelPath::new(s))
            })
            .map_err(|e| AppError::internal(format!("查图片 file_path 失败: {e}")))?,
        &format!("[storage] 删除条目 {id}:查图片 file_path"),
    );
    for fp in image_paths {
        // 引用计数删除(此时 DB 行还在,引用数含当前 item)
        crate::clipboard::image_store::delete_if_last_reference(conn, &fp, images_dir)?;
    }

    // 删 DB 行(CASCADE 清 formats)
    conn.execute("DELETE FROM clipboard_items WHERE id = ?1", params![id])
        .map_err(|e| AppError::internal(format!("删除条目 {} 失败: {}", id, e)))?;
    Ok(skipped)
}

/// 置顶拦截:行存在且 pinned=1 → Err(ITEM_PINNED)。
///
/// 行不存在时放行(COALESCE 兜底为 0),保住「删不存在的 id 返回 Ok」的存量契约。
fn ensure_not_pinned(conn: &Connection, id: i64) -> Result<(), AppError> {
    let pinned: i64 = conn
        .query_row(
            "SELECT COALESCE((SELECT pinned FROM clipboard_items WHERE id = ?1), 0)",
            params![id],
            |r| r.get(0),
        )
        .map_err(|e| AppError::internal(format!("查条目 {id} 置顶状态失败: {e}")))?;
    if pinned != 0 {
        return Err(AppError::new(
            codes::ITEM_PINNED,
            format!("条目 {id} 已置顶,请先取消置顶再删除"),
        ));
    }
    Ok(())
}

/// 清空所有历史(DB 行 + 图片文件)。
///
/// 先逐条引用计数删除图片,再 `DELETE FROM clipboard_items`(CASCADE 清 formats)。
/// 包 unchecked_transaction,中途失败回滚。
/// 返回删除的条目数。
pub fn delete_all(conn: &Connection, images_dir: &Path) -> Result<usize, AppError> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| AppError::internal(format!("开启清空事务失败: {e}")))?;

    // 查所有图片 file_path → 逐个引用计数删除磁盘文件
    let (image_paths, skipped) = collect_rows_or_log(
        tx
            .prepare("SELECT DISTINCT file_path FROM clipboard_formats WHERE file_path IS NOT NULL")
            .map_err(|e| AppError::internal(format!("prepare 查图片路径失败: {e}")))?
            .query_map([], |r| {
                let s: String = r.get(0)?;
                Ok(RelPath::new(s))
            })
            .map_err(|e| AppError::internal(format!("查图片路径失败: {e}")))?,
        "[storage] 清空历史:查图片路径",
    );

    for fp in &image_paths {
        // 引用计数删除(此时 DB 行还在,每张图至少引用 ≥ 1)
        crate::clipboard::image_store::delete_if_last_reference(&tx, fp, images_dir)?;
    }

    // 统计条数(删之前)
    let count: i64 = tx
        .query_row("SELECT COUNT(*) FROM clipboard_items", [], |r| r.get(0))
        .map_err(|e| AppError::internal(format!("统计条数失败: {e}")))?;

    // 清空 DB(CASCADE 自动清 formats)
    tx.execute("DELETE FROM clipboard_items", [])
        .map_err(|e| AppError::internal(format!("清空 clipboard_items 失败: {e}")))?;

    tx.commit()
        .map_err(|e| AppError::internal(format!("提交清空事务失败: {e}")))?;

    log::info!(
        "[storage] 清空历史:删除了 {} 条记录, {} 个图片文件,{} 行图片路径读不出跳过",
        count, image_paths.len(), skipped
    );
    Ok(count as usize)
}
