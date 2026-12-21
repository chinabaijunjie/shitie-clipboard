//! items 置顶:切换置顶状态与置顶计数。

use rusqlite::Connection;

use crate::error::AppError;

use super::now_epoch_ms;

/// 统计置顶条数(pinned = 1)。
pub fn count_pinned(conn: &Connection) -> Result<i64, AppError> {
    conn.query_row(
        "SELECT COUNT(*) FROM clipboard_items WHERE pinned = 1",
        [],
        |r| r.get(0),
    )
    .map_err(|e| AppError::internal(format!("count_pinned 失败: {e}")))
}

/// 切换置顶状态:未置顶 → 置顶,已置顶 → 取消。
///
/// 返回切换后的新状态(true=已置顶)。
/// 不存在 id 返回 NotFound。
pub fn toggle_pin(conn: &Connection, id: i64) -> Result<bool, AppError> {
    use rusqlite::params;

    // 查当前状态(同时验证 id 存在)
    let current: i64 = conn
        .query_row(
            "SELECT pinned FROM clipboard_items WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => AppError::new(
                crate::error::codes::NOT_FOUND,
                format!("toggle_pin: id={} 不存在", id),
            ),
            other => AppError::internal(format!("查 pinned 状态失败: {other}")),
        })?;

    let new_pinned = current == 0; // 0 → true(置顶), 1 → false(取消)

    if new_pinned {
        // 置顶:设 pinned=1 + 记录时间
        let now = now_epoch_ms();
        conn.execute(
            "UPDATE clipboard_items SET pinned = 1, pinned_at = ?1 WHERE id = ?2",
            params![now, id],
        )
        .map_err(|e| AppError::internal(format!("置顶更新失败: {e}")))?;
    } else {
        // 取消置顶:设 pinned=0 + 清时间
        conn.execute(
            "UPDATE clipboard_items SET pinned = 0, pinned_at = NULL WHERE id = ?1",
            params![id],
        )
        .map_err(|e| AppError::internal(format!("取消置顶更新失败: {e}")))?;
    }

    Ok(new_pinned)
}
