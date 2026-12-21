//! items 查询:单条/列表/计数、文本与格式行读取、行转 ClipboardItem 与图片/文件字段回填。

use rusqlite::{params, Connection};
use std::path::Path;

use crate::clipboard::types::{AbsPath, RelPath};
use crate::error::AppError;
use crate::models::{ClipboardItem, ContentKind};

use crate::storage::OptionalExt;
use super::UTI_PLAIN_TEXT;

/// 按 id 查单条(返回 ClipboardItem 元数据视图)。
///
/// `images_dir`:图片存储根目录,用于把缩略图相对路径转绝对路径。
pub fn get_item(conn: &Connection, id: i64, images_dir: &Path) -> Result<ClipboardItem, AppError> {
    let mut item = conn
        .query_row(
            "SELECT id, first_copied_at, last_copied_at, copy_count, title, content_kind, content_subtype, pinned, pinned_at \
             FROM clipboard_items WHERE id = ?1",
            params![id],
            row_to_item,
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => {
                AppError::new(crate::error::codes::NOT_FOUND, format!("条目 {} 不存在", id))
            }
            other => AppError::internal(format!("查条目 {} 失败: {}", id, other)),
        })?;
    fill_image_fields(conn, &mut item, images_dir)?;
    fill_file_url(conn, &mut item)?;
    Ok(item)
}

/// 构建类型过滤的 WHERE 子句(列表与搜索共用,防口径漂移)。
///
/// `kinds`:普通值匹配 content_kind(且要求无子类型),`subtype:xxx` 匹配 content_subtype,
/// 各条件 OR 组合。空/None 返回 ("1=1", 空参数)。
/// `col_prefix`:列名前缀(空串 = 无前缀;带 JOIN 别名的语句传别名如 `"i."`)。
/// 产出的占位符不编号(`?`),调用方用 `params_from_iter` 按位置传参(照 [`list`] 的写法)。
pub(crate) fn kind_where(
    kinds: Option<&[String]>,
    col_prefix: &str,
) -> (String, Vec<rusqlite::types::Value>) {
    let Some(ks) = kinds.filter(|ks| !ks.is_empty()) else {
        return ("1=1".to_string(), Vec::new());
    };
    let kind_col = format!("{col_prefix}content_kind");
    let subtype_col = format!("{col_prefix}content_subtype");
    let kind_filters: Vec<&String> = ks.iter().filter(|k| !k.starts_with("subtype:")).collect();
    let subtype_filters: Vec<String> = ks.iter()
        .filter_map(|k| k.strip_prefix("subtype:").map(|s| s.to_string()))
        .collect();

    let mut clauses = Vec::new();
    let mut param_values: Vec<rusqlite::types::Value> = Vec::new();

    if !kind_filters.is_empty() {
        let placeholders = (0..kind_filters.len()).map(|_| "?").collect::<Vec<_>>().join(", ");
        // 排除有子类型的记录(link/markdown 有独立筛选条件)
        clauses.push(format!("({kind_col} IN ({placeholders}) AND {subtype_col} IS NULL)"));
        for k in &kind_filters {
            param_values.push(rusqlite::types::Value::Text((**k).clone()));
        }
    }
    if !subtype_filters.is_empty() {
        let placeholders = (0..subtype_filters.len()).map(|_| "?").collect::<Vec<_>>().join(", ");
        clauses.push(format!("{subtype_col} IN ({placeholders})"));
        for s in &subtype_filters {
            param_values.push(rusqlite::types::Value::Text(s.clone()));
        }
    }
    (clauses.join(" OR "), param_values)
}

/// 查列表(按 last_copied_at DESC,支持分页)。
///
/// `kinds`:可选的类型过滤(只返回这些 content_kind 的记录)。None 或空 = 不过滤。
/// `offset`:分页偏移(与 limit 组成页窗口;排序尾带 id DESC 保证翻页稳定)。
/// `images_dir`:图片存储根目录,用于把缩略图相对路径转绝对路径。
pub fn list(
    conn: &Connection,
    limit: i64,
    offset: i64,
    images_dir: &Path,
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    let (where_clause, mut param_values) = kind_where(kinds, "");
    let sql = format!(
        "SELECT id, first_copied_at, last_copied_at, copy_count, title, content_kind, content_subtype, pinned, pinned_at \
         FROM clipboard_items WHERE {where_clause} \
         ORDER BY pinned DESC, pinned_at DESC, last_copied_at DESC, id DESC LIMIT ? OFFSET ?"
    );
    param_values.push(rusqlite::types::Value::from(limit));
    param_values.push(rusqlite::types::Value::from(offset));

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| AppError::internal(format!("prepare list 失败: {e}")))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(param_values.iter()), row_to_item)
        .map_err(|e| AppError::internal(format!("query list 失败: {e}")))?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| AppError::internal(format!("读 list 行失败: {e}")))?);
    }
    for item in &mut result {
        fill_image_fields(conn, item, images_dir)?;
        fill_file_url(conn, item)?;
    }
    Ok(result)
}

/// 按类型过滤统计总条数(分页 total 用,与 list 的 WHERE 口径一致)。
pub fn count(conn: &Connection, kinds: Option<&[String]>) -> Result<i64, AppError> {
    let (where_clause, param_values) = kind_where(kinds, "");
    let sql = format!("SELECT COUNT(*) FROM clipboard_items WHERE {where_clause}");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| AppError::internal(format!("prepare count 失败: {e}")))?;
    stmt.query_row(rusqlite::params_from_iter(param_values.iter()), |r| r.get(0))
        .map_err(|e| AppError::internal(format!("query count 失败: {e}")))
}

/// 读某条的纯文本内容。
///
/// copy_back 读纯文本用此;多格式用 `get_formats` 读。
/// 保留供测试/向后兼容。
#[allow(dead_code)]
pub fn get_text(conn: &Connection, id: i64) -> Result<String, AppError> {
    let blob: Vec<u8> = conn
        .query_row(
            "SELECT data_blob FROM clipboard_formats WHERE item_id = ?1 AND uti = ?2 LIMIT 1",
            params![id, UTI_PLAIN_TEXT],
            |row| row.get(0),
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => AppError::new(
                crate::error::codes::NOT_FOUND,
                format!("条目 {} 无纯文本格式", id),
            ),
            other => AppError::internal(format!("读文本失败: {}", other)),
        })?;

    String::from_utf8(blob)
        .map_err(|e| AppError::internal(format!("文本非 UTF-8: {}", e)))
}

/// 一个格式行的读取结果(uti + data_blob + file_path)。
///
/// `file_path` 为 [`RelPath`]:图片格式的磁盘相对路径;文本类格式为 None。
pub type FormatRow = (String, Option<Vec<u8>>, Option<RelPath>);

/// 读某条的所有格式行(给多格式回填用)。
///
/// 返回每个格式的 (uti, data_blob, file_path)。
/// file_path 从 DB 读出的裸 String 包装成 [`RelPath`]。
pub fn get_formats(conn: &Connection, id: i64) -> Result<Vec<FormatRow>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT uti, data_blob, file_path FROM clipboard_formats WHERE item_id = ?1",
        )
        .map_err(|e| AppError::internal(format!("prepare get_formats 失败: {e}")))?;

    let rows = stmt
        .query_map(params![id], |r| {
            let file_path: Option<String> = r.get(2)?;
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<Vec<u8>>>(1)?,
                file_path.map(RelPath::new),
            ))
        })
        .map_err(|e| AppError::internal(format!("query get_formats 失败: {e}")))?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| AppError::internal(format!("读 formats 行失败: {e}")))?);
    }
    Ok(result)
}

/// DB 行 → ClipboardItem。
///
/// `pub(crate)` 供 search.rs 复用(FTS 查询也返回相同结构的 ClipboardItem)。
///
/// 注意:items 表行不含图片字段(thumb_path/image_size 在 formats 表)。
/// 这里填 None,由 `fill_image_fields` 在 list/get_item 后对图片类条目补充。
pub(crate) fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClipboardItem> {
    Ok(ClipboardItem {
        id: row.get(0)?,
        first_copied_at: row.get(1)?,
        last_copied_at: row.get(2)?,
        copy_count: row.get(3)?,
        title: row.get(4)?,
        content_kind: ContentKind::from_db_str(row.get::<_, String>(5)?.as_str()),
        content_subtype: row.get::<_, Option<String>>(6)?,
        pinned: row.get::<_, i64>(7)? != 0,
        pinned_at: row.get(8)?,
        image_path: None,
        file_url: None,
        thumb_path: None,
    })
}

/// 给图片类 item 补充缩略图路径(从 formats 表查 file_path 推导)。
///
/// 非 image/mixed 类型不处理。图片格式(public.png/public.tiff)的 file_path 存的是
/// 原图相对路径,缩略图路径由 image_store::relative_thumb_path_from_image 推导。
/// 推导出相对路径后,用 `images_dir` 转成绝对路径填入 `ClipboardItem.thumb_path`。
///
/// `pub(crate)`:list/get_item(本文件)+ search.rs(搜索结果)都要调用,
/// 保证所有返回前端的路径都填了 thumb_path(否则搜索命中的图片无缩略图)。
pub(crate) fn fill_image_fields(
    conn: &Connection,
    item: &mut ClipboardItem,
    images_dir: &Path,
) -> Result<(), AppError> {
    if !matches!(item.content_kind, ContentKind::Image | ContentKind::Mixed) {
        return Ok(());
    }
    // 查图片格式的 file_path(相对路径)
    let file_path: Option<String> = conn
        .query_row(
            "SELECT file_path FROM clipboard_formats \
             WHERE item_id = ?1 AND uti IN ('public.png','public.tiff') AND file_path IS NOT NULL \
             LIMIT 1",
            params![item.id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| AppError::internal(format!("查图片 file_path 失败: {e}")))?;
    if let Some(fp) = file_path {
        let image_rel = RelPath::new(fp);
        let thumb_rel = crate::clipboard::image_store::relative_thumb_path_from_image_pub(&image_rel);
        // 缩略图相对路径 → 绝对路径(给前端 convertFileSrc)
        item.thumb_path =
            crate::clipboard::image_store::resolve_thumb_absolute(&Some(thumb_rel), images_dir);
        // 原图相对路径 → 绝对路径(给 UI 显示存储位置)
        item.image_path = Some(AbsPath::new(
            images_dir.join(image_rel.as_str()).to_string_lossy().to_string(),
        ));
    }
    Ok(())
}

/// 给文件类型 item 补充 file_url(从 formats 表读 public.file-url 的 data_blob)。
///
/// 仅 file/mixed 类型处理。data_blob 是原始文件路径(可能多个用 \n 拼接)。
pub(crate) fn fill_file_url(conn: &Connection, item: &mut ClipboardItem) -> Result<(), AppError> {
    if !matches!(item.content_kind, ContentKind::File | ContentKind::Mixed) {
        return Ok(());
    }
    let blob: Option<Vec<u8>> = conn
        .query_row(
            "SELECT data_blob FROM clipboard_formats \
             WHERE item_id = ?1 AND uti = ?2 AND data_blob IS NOT NULL \
             LIMIT 1",
            params![item.id, crate::clipboard::uti::UTI_FILE_URL],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| AppError::internal(format!("查 file-url 失败: {e}")))?;
    if let Some(bytes) = blob {
        item.file_url = Some(String::from_utf8_lossy(&bytes).to_string());
    }
    Ok(())
}
