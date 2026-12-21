//! items 统计:按类型分组计数与存储占用汇总。

use rusqlite::Connection;
use std::collections::HashMap;

use crate::error::AppError;
use crate::models::StorageByKind;

use crate::storage::collect_rows_or_log;

/// 按 contentKind + content_subtype 分组统计条数。
///
/// 返回 HashMap<(kind, subtype), i64>(key = ("text", Some("link")) / ("image", None) 等)。
pub fn count_by_kind(conn: &Connection) -> Result<HashMap<(String, Option<String>), i64>, AppError> {
    let mut map = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT content_kind, content_subtype, COUNT(*) FROM clipboard_items GROUP BY content_kind, content_subtype")
        .map_err(|e| AppError::internal(format!("prepare count_by_kind 失败: {e}")))?;
    let rows = stmt
        .query_map([], |r| {
            let kind: String = r.get(0)?;
            let subtype: Option<String> = r.get(1)?;
            let count: i64 = r.get(2)?;
            Ok((kind, subtype, count))
        })
        .map_err(|e| AppError::internal(format!("query count_by_kind 失败: {e}")))?;
    let (rows, _skipped) = collect_rows_or_log(rows, "[storage] count_by_kind 分组统计");
    for (kind, subtype, count) in rows {
        map.insert((kind, subtype), count);
    }
    Ok(map)
}

/// 把 count_by_kind 的 HashMap 转成 StorageByKind。
///
/// link / markdown 从 text+rich 里拆出来(subtype='link'/'markdown' 的不计入 text/rich)。
pub fn storage_by_kind_from_map(map: &HashMap<(String, Option<String>), i64>) -> StorageByKind {
    let get = |kind: &str, subtype: Option<&str>| -> i64 {
        *map.get(&(kind.to_string(), subtype.map(|s| s.to_string()))).unwrap_or(&0)
    };

    StorageByKind {
        // text:无 subtype 或 subtype=None 的 text 类型
        text: get("text", None),
        rich: get("rich", None),
        image: get("image", None),
        file: get("file", None),
        mixed: get("mixed", None),
        // 有 subtype 的(text/rich 里的 link/markdown)
        link: get("text", Some("link")) + get("rich", Some("link")),
        markdown: get("text", Some("markdown")) + get("rich", Some("markdown")),
    }
}
