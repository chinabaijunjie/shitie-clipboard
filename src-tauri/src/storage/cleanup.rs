//! 自动清理 — 保留天数 + 容量上限 + 条数上限
//!
//! 在 watcher 每次成功写入后触发。
//!
//! 策略:
//! - retention_days > 0:删除 last_copied_at < (now - days*86400000) 的条目
//! - max_storage_mb > 0:总容量超限时,从最旧(last_copied_at 最小)开始删,直到达标
//! - max_items > 0:条数超限时,从最旧开始删
//!
//! ⚠️ 删除联动图片引用计数(复用 items::delete 逻辑,含磁盘文件清理)。
//! ⚠️ 清理过程包事务(rusqlite unchecked_transaction),中途失败回滚避免半清理状态。
//!
//! 模块化(§1.21):本模块只管「按策略选 id + 逐条删」,不管触发时机(handler 决定)。

use rusqlite::params;
use rusqlite::Connection;
use std::path::Path;

use crate::error::AppError;
use crate::storage::{collect_rows_or_log, items};

/// 清理结果:实际删除的条目数 + 读不出而跳过的行数 + 真删掉的条目 id
/// (完成日志、测试断言与前端 `clipboard://removed` 事件 payload 用)。
#[derive(Debug, PartialEq, Eq)]
pub struct CleanupOutcome {
    /// 选中并删除的条目数
    pub deleted: usize,
    /// 查询行中读不出而跳过的行数
    pub skipped: usize,
    /// 真删掉的条目 id,按删除顺序(调用方据此发 `clipboard://removed`,前端剔除对应行)
    pub removed_ids: Vec<i64>,
}

/// 按保留天数清理:删除超过 N 天未使用的条目。
///
/// `days <= 0` 时不清理(0 = 不限)。
/// 返回 [`CleanupOutcome`](删除条数 + 读不出跳过的行数 + 真删掉的 id)。
pub fn cleanup_by_retention(
    conn: &Connection,
    days: i64,
    images_dir: &Path,
) -> Result<CleanupOutcome, AppError> {
    if days <= 0 {
        return Ok(CleanupOutcome { deleted: 0, skipped: 0, removed_ids: Vec::new() });
    }

    let now = items::now_epoch_ms();
    let threshold = now - days * 86_400_000; // days → ms

    // 查超期条目 id
    let (expired_ids, skipped) = collect_rows_or_log(
        conn
            .prepare("SELECT id FROM clipboard_items WHERE last_copied_at < ?1 AND pinned = 0")
            .map_err(|e| AppError::internal(format!("prepare 查超期条目失败: {e}")))?
            .query_map(params![threshold], |r| r.get::<_, i64>(0))
            .map_err(|e| AppError::internal(format!("查超期条目失败: {e}")))?,
        "[cleanup] 保留天数清理:查超期条目",
    );

    let count = expired_ids.len();
    let mut removed_ids = Vec::new();
    for id in expired_ids {
        items::delete(conn, id, images_dir)?;
        removed_ids.push(id);
    }

    if count > 0 {
        log::info!(
            "[cleanup] 保留天数 {} 天:清理了 {} 条过期记录,{} 行读不出跳过",
            days,
            count,
            skipped
        );
    }

    Ok(CleanupOutcome { deleted: count, skipped, removed_ids })
}

/// 查各未置顶条目的(id, 占用字节数)(SUM(size) GROUP BY item_id),最旧在前。
/// 返回(行, 读不出跳过的行数)。
fn items_with_sizes(conn: &Connection) -> Result<(Vec<(i64, i64)>, usize), AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT i.id, COALESCE(SUM(f.size), 0) AS item_size \
             FROM clipboard_items i \
             LEFT JOIN clipboard_formats f ON f.item_id = i.id \
             WHERE i.pinned = 0 \
             GROUP BY i.id \
             ORDER BY i.last_copied_at ASC",
        )
        .map_err(|e| AppError::internal(format!("prepare 查条目容量失败: {e}")))?;
    let mapped = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
        .map_err(|e| AppError::internal(format!("查条目容量失败: {e}")))?;
    Ok(collect_rows_or_log(mapped, "[cleanup] 容量上限清理:查条目容量"))
}

/// 按容量上限清理:总容量超限时从最旧开始删,直到达标。
///
/// `max_mb <= 0` 时不清理(0 = 不限)。
/// 返回 [`CleanupOutcome`](删除条数 + 读不出跳过的行数 + 真删掉的 id)。
///
/// 性能优化:累计已删除字节数,避免每删一条都全表 SUM。
pub fn cleanup_by_capacity(
    conn: &Connection,
    max_mb: i64,
    images_dir: &Path,
) -> Result<CleanupOutcome, AppError> {
    if max_mb <= 0 {
        return Ok(CleanupOutcome { deleted: 0, skipped: 0, removed_ids: Vec::new() });
    }

    let max_bytes = max_mb * 1024 * 1024;
    let total = total_storage_bytes(conn)?;

    if total <= max_bytes {
        return Ok(CleanupOutcome { deleted: 0, skipped: 0, removed_ids: Vec::new() }); // 未超限
    }

    let (items_with_size, skipped) = items_with_sizes(conn)?;

    let excess = total - max_bytes;
    let mut freed: i64 = 0;
    let mut deleted = 0;
    let mut removed_ids = Vec::new();

    for (id, size) in items_with_size {
        if freed >= excess {
            break;
        }
        items::delete(conn, id, images_dir)?;
        removed_ids.push(id);
        freed += size;
        deleted += 1;
    }

    if deleted > 0 {
        log::info!(
            "[cleanup] 容量上限 {}MB(实际 {}MB):清理了 {} 条最旧记录,释放 {}MB,{} 行读不出跳过",
            max_mb,
            total / 1024 / 1024,
            deleted,
            freed / 1024 / 1024,
            skipped
        );
    }

    Ok(CleanupOutcome { deleted, skipped, removed_ids })
}

/// 按条数上限清理:条数超限时从最旧开始删,直到达标。
///
/// `max_items <= 0` 时不清理(0 = 不限)。
/// 返回 [`CleanupOutcome`](删除条数 + 读不出跳过的行数 + 真删掉的 id)。
pub fn cleanup_by_count(
    conn: &Connection,
    max_items: i64,
    images_dir: &Path,
) -> Result<CleanupOutcome, AppError> {
    if max_items <= 0 {
        return Ok(CleanupOutcome { deleted: 0, skipped: 0, removed_ids: Vec::new() });
    }

    let total_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM clipboard_items WHERE pinned = 0",
            [],
            |r| r.get(0),
        )
        .map_err(|e| AppError::internal(format!("查条目总数失败: {e}")))?;

    if total_count <= max_items {
        return Ok(CleanupOutcome { deleted: 0, skipped: 0, removed_ids: Vec::new() });
    }

    let excess = (total_count - max_items) as usize;

    // 查最旧的 excess 条(置顶项豁免)
    let (oldest_ids, skipped) = collect_rows_or_log(
        conn
            .prepare("SELECT id FROM clipboard_items WHERE pinned = 0 ORDER BY last_copied_at ASC LIMIT ?1")
            .map_err(|e| AppError::internal(format!("prepare 查超限条目失败: {e}")))?
            .query_map(params![excess as i64], |r| r.get::<_, i64>(0))
            .map_err(|e| AppError::internal(format!("查超限条目失败: {e}")))?,
        "[cleanup] 条数上限清理:查超限条目",
    );

    let mut removed_ids = Vec::new();
    for id in &oldest_ids {
        items::delete(conn, *id, images_dir)?;
        removed_ids.push(*id);
    }

    if !oldest_ids.is_empty() {
        log::info!(
            "[cleanup] 条数上限 {} 条(实际 {} 条):清理了 {} 条最旧记录,{} 行读不出跳过",
            max_items,
            total_count,
            oldest_ids.len(),
            skipped
        );
    }

    Ok(CleanupOutcome { deleted: oldest_ids.len(), skipped, removed_ids })
}

/// 查总存储字节数(SUM(size) from clipboard_formats)。
pub fn total_storage_bytes(conn: &Connection) -> Result<i64, AppError> {
    conn.query_row("SELECT COALESCE(SUM(size), 0) FROM clipboard_formats", [], |r| {
        r.get(0)
    })
    .map_err(|e| AppError::internal(format!("查总容量失败: {e}")))
}

/// 执行完整清理(保留天数 + 容量上限 + 条数上限)。
///
/// 便捷函数,在 watcher handler 与设置保存命令里调用。
/// ⚠️ 包事务(unchecked_transaction),中途失败回滚。
/// 返回三策略合计的 [`CleanupOutcome`](`deleted` / `skipped` 为三策略之和,
/// `removed_ids` 为三策略按执行顺序拼接);三策略全没启用时返回全 0 / 空列表,不动库。
pub fn run_cleanup(
    conn: &Connection,
    retention_days: i64,
    max_storage_mb: i64,
    max_items: i64,
    images_dir: &Path,
) -> Result<CleanupOutcome, AppError> {
    // 三策略任一启用才执行
    if retention_days <= 0 && max_storage_mb <= 0 && max_items <= 0 {
        return Ok(CleanupOutcome { deleted: 0, skipped: 0, removed_ids: Vec::new() });
    }

    // 包事务:中途失败回滚(避免半清理状态与前端不一致)
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| AppError::internal(format!("开启清理事务失败: {e}")))?;

    let by_retention = cleanup_by_retention(&tx, retention_days, images_dir)?;
    let by_capacity = cleanup_by_capacity(&tx, max_storage_mb, images_dir)?;
    let by_count = cleanup_by_count(&tx, max_items, images_dir)?;

    tx.commit()
        .map_err(|e| AppError::internal(format!("提交清理事务失败: {e}")))?;

    let deleted = by_retention.deleted + by_capacity.deleted + by_count.deleted;
    let skipped = by_retention.skipped + by_capacity.skipped + by_count.skipped;
    let mut removed_ids = by_retention.removed_ids;
    removed_ids.extend(by_capacity.removed_ids);
    removed_ids.extend(by_count.removed_ids);

    Ok(CleanupOutcome { deleted, skipped, removed_ids })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::init_db_in_memory;

    /// 插入一条 item + 一个 format 行,返回新条目的 id(断言 removed_ids 用)。
    fn make_item(conn: &Connection, text: &str, age_ms: i64, size: i64) -> i64 {
        let now = items::now_epoch_ms();
        let last_copied = now - age_ms;
        conn.execute(
            "INSERT INTO clipboard_items (first_copied_at, last_copied_at, copy_count, title, content_kind) \
             VALUES (?1, ?2, 1, ?3, 'text')",
            params![last_copied, last_copied, text],
        )
        .unwrap();
        let item_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, file_path, size) \
             VALUES (?1, 'public.utf8-plain-text', ?2, NULL, ?3)",
            params![item_id, text.as_bytes(), size],
        )
        .unwrap();
        item_id
    }

    /// 测试用图片目录(每次调用一个新目录,离开作用域自动删)。
    fn test_images_dir() -> crate::test_support::TestDir {
        crate::test_support::TestDir::new("clipboard-cleanup-test")
    }

    fn count_items(conn: &Connection) -> usize {
        conn.query_row("SELECT COUNT(*) FROM clipboard_items", [], |r| r.get::<_, i64>(0))
            .unwrap() as usize
    }

    #[test]
    fn cleanup_by_retention_zero_days_noop() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 0, 100);

        let outcome = cleanup_by_retention(&conn, 0, &dir).unwrap();
        assert_eq!(outcome.deleted, 0);
        assert!(outcome.removed_ids.is_empty(), "没删任何条目,removed_ids 应为空");
        assert_eq!(count_items(&conn), 1);
    }

    #[test]
    fn cleanup_by_retention_deletes_expired() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        // 3 天前的(保留 2 天 → 应删)
        let old_id = make_item(&conn, "旧", 3 * 86_400_000, 100);
        // 1 天前的(保留 2 天 → 保留)
        let new_id = make_item(&conn, "新", 1 * 86_400_000, 100);

        let outcome = cleanup_by_retention(&conn, 2, &dir).unwrap();
        assert_eq!(outcome.deleted, 1, "应删 1 条超期");
        assert_eq!(outcome.deleted, outcome.removed_ids.len(), "不变量:deleted 与 removed_ids 一一对应");
        assert_eq!(outcome.removed_ids, vec![old_id], "removed_ids 应就是真删掉的那条(旧的)");
        assert_ne!(outcome.removed_ids, vec![new_id], "未过期的不该出现在 removed_ids");
        assert_eq!(count_items(&conn), 1, "应剩 1 条");
    }

    #[test]
    fn cleanup_by_retention_keeps_within_window() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 86_400_000, 100); // 1 天前
        make_item(&conn, "B", 86_400_000, 100); // 1 天前

        let outcome = cleanup_by_retention(&conn, 7, &dir).unwrap();
        assert_eq!(outcome.deleted, 0);
        assert!(outcome.removed_ids.is_empty(), "没删任何条目,removed_ids 应为空");
        assert_eq!(count_items(&conn), 2);
    }

    #[test]
    fn cleanup_by_capacity_zero_mb_noop() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 0, 100_000_000);

        let outcome = cleanup_by_capacity(&conn, 0, &dir).unwrap();
        assert_eq!(outcome.deleted, 0);
        assert!(outcome.removed_ids.is_empty(), "没删任何条目,removed_ids 应为空");
    }

    #[test]
    fn cleanup_by_capacity_deletes_oldest_until_under_limit() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        // 总共 3 条,每条 1MB,上限 2MB → 应删 1 条最旧的
        let oldest_id = make_item(&conn, "最旧", 3 * 86_400_000, 1024 * 1024); // 1MB
        let middle_id = make_item(&conn, "中等", 2 * 86_400_000, 1024 * 1024); // 1MB
        make_item(&conn, "最新", 1 * 86_400_000, 1024 * 1024); // 1MB

        let total = total_storage_bytes(&conn).unwrap();
        assert_eq!(total, 3 * 1024 * 1024, "初始总容量 3MB");

        let outcome = cleanup_by_capacity(&conn, 2, &dir).unwrap();
        assert_eq!(outcome.deleted, 1, "应删 1 条使总量降到 2MB");
        assert_eq!(outcome.deleted, outcome.removed_ids.len(), "不变量:deleted 与 removed_ids 一一对应");
        assert_eq!(outcome.removed_ids, vec![oldest_id], "removed_ids 应就是真删掉的那条(最旧的)");
        assert_ne!(outcome.removed_ids, vec![middle_id], "删到达标即停,中等的不该被删");
        assert_eq!(count_items(&conn), 2);

        let remaining = total_storage_bytes(&conn).unwrap();
        assert!(remaining <= 2 * 1024 * 1024, "剩余应 ≤ 2MB");
    }

    #[test]
    fn cleanup_by_capacity_under_limit_noop() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 0, 100); // 100 字节,远小于 50MB

        let outcome = cleanup_by_capacity(&conn, 50, &dir).unwrap();
        assert_eq!(outcome.deleted, 0);
        assert!(outcome.removed_ids.is_empty(), "未超限不删,removed_ids 应为空");
    }

    #[test]
    fn cleanup_by_count_deletes_excess() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        // 5 条,上限 3 → 删 2 条最旧的
        let id_a = make_item(&conn, "A", 5 * 86_400_000, 100);
        let id_b = make_item(&conn, "B", 4 * 86_400_000, 100);
        make_item(&conn, "C", 3 * 86_400_000, 100);
        make_item(&conn, "D", 2 * 86_400_000, 100);
        make_item(&conn, "E", 1 * 86_400_000, 100);

        let outcome = cleanup_by_count(&conn, 3, &dir).unwrap();
        assert_eq!(outcome.deleted, 2, "应删 2 条超限");
        assert_eq!(outcome.deleted, outcome.removed_ids.len(), "不变量:deleted 与 removed_ids 一一对应");
        assert_eq!(outcome.removed_ids, vec![id_a, id_b], "removed_ids 应就是真删掉的两条最旧(A、B),按删除顺序");
        assert_eq!(count_items(&conn), 3, "应剩 3 条");

        // 最旧的 A、B 被删,C/D/E 保留
        let titles: Vec<String> = conn
            .prepare("SELECT title FROM clipboard_items ORDER BY last_copied_at DESC")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(titles, vec!["E", "D", "C"]);
    }

    #[test]
    fn cleanup_by_count_zero_noop() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 0, 100);

        let outcome = cleanup_by_count(&conn, 0, &dir).unwrap();
        assert_eq!(outcome.deleted, 0);
        assert!(outcome.removed_ids.is_empty(), "没删任何条目,removed_ids 应为空");
    }

    #[test]
    fn cleanup_by_count_under_limit_noop() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 0, 100);
        make_item(&conn, "B", 0, 100);

        let outcome = cleanup_by_count(&conn, 10, &dir).unwrap();
        assert_eq!(outcome.deleted, 0);
        assert!(outcome.removed_ids.is_empty(), "未超限不删,removed_ids 应为空");
    }

    #[test]
    fn total_storage_bytes_empty_is_zero() {
        let conn = init_db_in_memory().unwrap();
        assert_eq!(total_storage_bytes(&conn).unwrap(), 0);
    }

    #[test]
    fn run_cleanup_retention_strategy() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        // 10 天前的 + 1 天前的,各 1MB
        let old_id = make_item(&conn, "旧", 10 * 86_400_000, 1024 * 1024);
        make_item(&conn, "新", 1 * 86_400_000, 1024 * 1024);

        // 保留 7 天 → 删旧的那条
        let outcome = run_cleanup(&conn, 7, 0, 0, &dir).unwrap();
        assert_eq!(count_items(&conn), 1, "应只剩 1 条(7天保留删了旧的)");
        assert_eq!(outcome.deleted, 1);
        assert_eq!(outcome.deleted, outcome.removed_ids.len(), "不变量:deleted 与 removed_ids 一一对应");
        assert_eq!(outcome.removed_ids, vec![old_id], "汇总的 removed_ids 应就是真删掉的那条");
    }

    #[test]
    fn run_cleanup_all_disabled_noop() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 0, 100);

        let outcome = run_cleanup(&conn, 0, 0, 0, &dir).unwrap();
        assert_eq!(outcome.deleted, 0, "三策略全禁用应返回全 0");
        assert_eq!(outcome.skipped, 0, "三策略全禁用应返回全 0");
        assert!(outcome.removed_ids.is_empty(), "三策略全禁用 removed_ids 应为空(不动库)");
        assert_eq!(count_items(&conn), 1);
    }

    #[test]
    fn run_cleanup_count_strategy() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        let id_a = make_item(&conn, "A", 5 * 86_400_000, 100);
        let id_b = make_item(&conn, "B", 3 * 86_400_000, 100);
        make_item(&conn, "C", 1 * 86_400_000, 100);

        // 上限 1 条 → 删 2 条最旧
        let outcome = run_cleanup(&conn, 0, 0, 1, &dir).unwrap();
        assert_eq!(count_items(&conn), 1);
        assert_eq!(outcome.deleted, outcome.removed_ids.len(), "不变量:deleted 与 removed_ids 一一对应");
        assert_eq!(outcome.removed_ids, vec![id_a, id_b], "汇总的 removed_ids 应就是真删掉的两条最旧");
    }

    #[test]
    fn run_cleanup_aggregates_ids_across_strategies() {
        // 两策略同时命中:保留天数删超期的那条,条数上限再删最旧一条 →
        // removed_ids 按策略执行顺序拼接(retention 在前,count 在后)
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        let expired_id = make_item(&conn, "超期", 10 * 86_400_000, 100);
        let oldest_id = make_item(&conn, "最旧", 5 * 86_400_000, 100);
        make_item(&conn, "中间", 3 * 86_400_000, 100);
        make_item(&conn, "最新", 1 * 86_400_000, 100);

        // 保留 7 天删掉「超期」;剩 3 条,条数上限 2 → 再删「最旧」
        let outcome = run_cleanup(&conn, 7, 0, 2, &dir).unwrap();
        assert_eq!(count_items(&conn), 2);
        assert_eq!(outcome.deleted, 2, "两策略各删 1 条");
        assert_eq!(outcome.deleted, outcome.removed_ids.len(), "不变量:deleted 与 removed_ids 一一对应");
        assert_eq!(
            outcome.removed_ids,
            vec![expired_id, oldest_id],
            "removed_ids 应按策略执行顺序拼接(retention 在前,count 在后)"
        );
    }

    // ===== 置顶豁免清理测试 =====

    /// 辅助:把指定 item 置项(按 title 查找)。
    fn pin_by_title(conn: &Connection, title: &str) {
        conn.execute(
            "UPDATE clipboard_items SET pinned = 1, pinned_at = ?1 WHERE title = ?2",
            params![items::now_epoch_ms(), title],
        )
        .unwrap();
    }

    #[test]
    fn cleanup_by_retention_skips_pinned() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "过期置顶", 10 * 86_400_000, 100);
        make_item(&conn, "过期普通", 10 * 86_400_000, 100);

        // 把「过期置顶」置顶
        pin_by_title(&conn, "过期置顶");

        // 保留 1 天 → 两条都过期(10 天),但置顶的豁免
        let outcome = cleanup_by_retention(&conn, 1, &dir).unwrap();
        assert_eq!(outcome.deleted, 1, "只删 1 条(置顶的豁免)");
        assert_eq!(count_items(&conn), 1);

        // 剩下的应该是置顶的
        let remaining_title: String = conn
            .query_row("SELECT title FROM clipboard_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_title, "过期置顶");
    }

    #[test]
    fn cleanup_by_count_skips_pinned() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        make_item(&conn, "A", 5 * 86_400_000, 100);
        make_item(&conn, "B", 3 * 86_400_000, 100);
        make_item(&conn, "C", 1 * 86_400_000, 100);

        // 把最旧的 A 置顶
        pin_by_title(&conn, "A");

        // 上限 1 条:普通项只有 B/C(2 条),删到剩 1 条 → 删 1 条(B 最旧)
        // 置顶的 A 不计入配额,不会被删
        cleanup_by_count(&conn, 1, &dir).unwrap();
        assert_eq!(count_items(&conn), 2, "A(置顶)+ C(普通)存活");

        // A 还在
        let a_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM clipboard_items WHERE title = 'A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(a_exists, 1, "置顶的 A 不应被删");
    }

    #[test]
    fn cleanup_by_capacity_skips_pinned() {
        let conn = init_db_in_memory().unwrap();
        let dir = test_images_dir();
        // 两条各 1MB,总 2MB
        let one_mb: i64 = 1024 * 1024;
        make_item(&conn, "大A", 5 * 86_400_000, one_mb);
        make_item(&conn, "大B", 3 * 86_400_000, one_mb);

        // 把最旧的「大A」置顶
        pin_by_title(&conn, "大A");

        // 容量上限 1MB → 总 2MB 超限
        // 普通项只有「大B」,删它后总量 = 1MB(只剩置顶的 A)≤ 上限
        let outcome = cleanup_by_capacity(&conn, 1, &dir).unwrap();
        assert!(outcome.deleted >= 1, "应至少删 1 条普通项");
        assert_eq!(count_items(&conn), 1, "只剩置顶的「大A」");

        let remaining: String = conn
            .query_row("SELECT title FROM clipboard_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, "大A", "置顶项应存活");
    }
}
