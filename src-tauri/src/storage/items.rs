//! items 表 CRUD — 剪贴板历史条目的增删查
//!
//! 单文本入口只处理纯文本(uti='public.utf8-plain-text')。每次复制:
//! - 去重:formats 表里已有相同文本 → UPDATE items(last_copied_at + copy_count)
//! - 新增:INSERT items + INSERT formats(一行 text)
//!
//! `insert_or_update_multi` 支持一次写入多格式(RTF/HTML/图片等),
//! content_kind 分类,并写 search_text(FTS 索引用)。单文本入口保留(供测试 / 向后兼容;生产 handler 走 multi)。
//!
//! 去重用 data_blob 内容比对(数据量小,全表扫可接受;hash 索引优化经评估后
//! 决定不做——万条内无感)。

use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::path::Path;

use crate::clipboard::classify::{detect_subtype, ContentSubtype};
use crate::clipboard::types::{AbsPath, RelPath};
use crate::error::{codes, AppError};
use crate::models::{truncate_title, ClipboardItem, ContentKind, StorageByKind};
use crate::storage::search::bigram_cjk;

use super::{collect_rows_or_log, OptionalExt};

/// 纯文本的 UTI。
pub const UTI_PLAIN_TEXT: &str = "public.utf8-plain-text";

/// 一个格式的写入数据(uti + 字节内容)。
///
/// 多格式捕获时,一次复制会产生多个 FormatInput(text/rtf/html/image...),
/// 统一用这个结构传给 `insert_or_update_multi`。
/// 图片格式的 data 为空(图片走文件系统,data 在 file_path,见 image_store)。
#[derive(Debug, Clone)]
pub struct FormatInput<'a> {
    pub uti: &'a str,
    /// 文本类格式的字节内容(RTF/HTML/text 等)。图片格式为空(走 file_path)。
    pub data: &'a [u8],
    /// 图片格式的磁盘相对路径(file_path)。文本类格式为 None。
    pub file_path: Option<&'a str>,
}

/// 插入或更新剪贴板条目(去重,纯文本入口)。
///
/// 单文本入口,生产路径走 `insert_or_update_multi`(handler 用 multi)。
/// 保留供测试/向后兼容。
///
/// 返回最终的 ClipboardItem(新增或更新后的)。调用方据此 emit 前端。
///
/// 去重逻辑:formats 表里查找 uti=PLAIN_TEXT 且 data_blob == text 的 item。
/// - 找到:UPDATE 该 item 的 last_copied_at + copy_count
/// - 没找到:INSERT items(含 search_text)+ INSERT formats(text)
#[allow(dead_code)]
pub fn insert_or_update(
    conn: &Connection,
    text: &str,
    images_dir: &Path,
) -> Result<ClipboardItem, AppError> {
    let now = now_epoch_ms();
    let title = truncate_title(text);
    let text_bytes = text.as_bytes();
    let search_text = bigram_cjk(text);
    let (pinyin_full, pinyin_initials) = crate::models::compute_pinyin(&title);

    // 先查是否已存在相同文本的条目
    let existing_id: Option<i64> = conn
        .query_row(
            "SELECT item_id FROM clipboard_formats \
             WHERE uti = ?1 AND data_blob = ?2 LIMIT 1",
            params![UTI_PLAIN_TEXT, text_bytes],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| AppError::internal(format!("查询去重失败: {e}")))?;

    let item_id = match existing_id {
        Some(id) => {
            // 已存在:更新时间 + 次数(search_text 不变,文本没变)
            conn.execute(
                "UPDATE clipboard_items SET last_copied_at = ?1, copy_count = copy_count + 1 WHERE id = ?2",
                params![now, id],
            )
            .map_err(|e| AppError::internal(format!("更新 copy_count 失败: {e}")))?;
            id
        }
        None => {
            // 不存在:INSERT items(含 search_text,触发器自动索引 FTS)
            let subtype = detect_subtype(text);
            let subtype_str = if subtype.is_some() { Some(subtype.as_db_str()) } else { None };
            conn.execute(
                "INSERT INTO clipboard_items \
                 (first_copied_at, last_copied_at, copy_count, title, content_kind, content_subtype, search_text, pinyin_full, pinyin_initials) \
                 VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![now, now, title, ContentKind::Text.as_db_str(), subtype_str, &search_text, &pinyin_full, &pinyin_initials],
            )
            .map_err(|e| AppError::internal(format!("INSERT items 失败: {e}")))?;
            let new_id = conn.last_insert_rowid();

            // INSERT formats(一行纯文本)
            conn.execute(
                "INSERT INTO clipboard_formats (item_id, uti, data_blob, size) VALUES (?1, ?2, ?3, ?4)",
                params![new_id, UTI_PLAIN_TEXT, text_bytes, text_bytes.len() as i64],
            )
            .map_err(|e| AppError::internal(format!("INSERT formats 失败: {e}")))?;

            new_id
        }
    };

    get_item(conn, item_id, images_dir)
}

/// 去重的判定 key(纯函数,可测)。
///
/// 决策规则(优先级):
/// - 有纯文本格式 → 按文本内容去重(富文本/纯文本场景)
/// - 无纯文本但有图片 → 按图片 file_path 去重(同一张图 sha256 相同,file_path 相同)
/// - 无文本无图片但有文件 URL → 按 URL 字节去重
/// - 都没有 → 不去重(无法判定唯一性)
#[derive(Debug, Clone, PartialEq)]
pub enum DedupKey<'a> {
    /// 按纯文本字节去重。
    Text(&'a [u8]),
    /// 按图片 file_path 去重(相对路径)。
    Image(&'a str),
    /// 按文件 URL 字节去重(public.file-url 的 data)。
    File(&'a [u8]),
}

/// 从 formats 推出去重 key(纯函数,可测)。
pub fn dedup_key<'a>(formats: &'a [FormatInput<'_>]) -> Option<DedupKey<'a>> {
    // 优先纯文本
    if let Some(f) = formats.iter().find(|f| f.uti == UTI_PLAIN_TEXT) {
        return Some(DedupKey::Text(f.data));
    }
    // 其次图片(file_path,sha256 去重)
    if let Some(f) = formats
        .iter()
        .find(|f| f.uti == crate::clipboard::uti::UTI_PNG || f.uti == crate::clipboard::uti::UTI_TIFF)
    {
        if let Some(fp) = f.file_path {
            return Some(DedupKey::Image(fp));
        }
    }
    // 再次文件 URL(按 URL 字节去重)
    if let Some(f) = formats
        .iter()
        .find(|f| f.uti == crate::clipboard::uti::UTI_FILE_URL)
    {
        return Some(DedupKey::File(f.data));
    }
    None
}

/// 插入或更新剪贴板条目(多格式入口,捕获层用)。
///
/// 与 `insert_or_update`(单文本)的区别:
/// - 支持一次写多个 formats(RTF/HTML/text/image/file-url 等)
/// - content_kind 由调用方根据捕获格式分类
/// - 标题由调用方生成(富文本提取纯文本 / 图片尺寸 / 文件名)
///
/// 去重(见 `dedup_key`):
/// - 有纯文本 → 按文本内容去重(富文本/纯文本)
/// - 无纯文本但有图片 → 按图片 file_path 去重(同一张图不重复入库)
/// - 无文本无图片但有文件 URL → 按 URL 去重
/// - 都没有 → 不去重
///
/// 命中去重时,formats 表会整体替换(DELETE 旧行 + INSERT 新行),确保最新格式生效
/// (A(带RTF)→B→A(纯文本) 后不再残留旧 RTF)。
///
/// 返回最终的 ClipboardItem。
pub fn insert_or_update_multi(
    conn: &Connection,
    formats: &[FormatInput<'_>],
    kind: ContentKind,
    title: &str,
    images_dir: &Path,
) -> Result<ClipboardItem, AppError> {
    let now = now_epoch_ms();
    let title = truncate_title(title);
    let (pinyin_full, pinyin_initials) = crate::models::compute_pinyin(&title);

    // search_text:从纯文本格式提取 → bigram;无文本格式则空
    let plain_text = formats
        .iter()
        .find(|f| f.uti == UTI_PLAIN_TEXT)
        .map(|f| f.data);
    let search_text = match plain_text {
        Some(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            bigram_cjk(&text)
        }
        None => String::new(),
    };

    // 去重:按 dedup_key 查已有 item
    let existing_id: Option<i64> = match dedup_key(formats) {
        Some(DedupKey::Text(bytes)) => conn
            .query_row(
                "SELECT item_id FROM clipboard_formats \
                 WHERE uti = ?1 AND data_blob = ?2 LIMIT 1",
                params![UTI_PLAIN_TEXT, bytes],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| AppError::internal(format!("文本去重查询失败: {e}")))?,
        Some(DedupKey::Image(file_path)) => conn
            .query_row(
                "SELECT item_id FROM clipboard_formats \
                 WHERE uti IN ('public.png','public.tiff') AND file_path = ?1 LIMIT 1",
                params![file_path],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| AppError::internal(format!("图片去重查询失败: {e}")))?,
        Some(DedupKey::File(url_bytes)) => conn
            .query_row(
                "SELECT item_id FROM clipboard_formats \
                 WHERE uti = ?1 AND data_blob = ?2 LIMIT 1",
                params![crate::clipboard::uti::UTI_FILE_URL, url_bytes],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| AppError::internal(format!("文件 URL 去重查询失败: {e}")))?,
        None => None,
    };

    // 整个写入包进事务:命中替换 formats 或新增都需原子性
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| AppError::internal(format!("开启写入事务失败: {e}")))?;

    let item_id = match existing_id {
        Some(id) => {
            // 命中去重:更新时间 + 次数 + 替换 formats(G1 修复)
            tx.execute(
                "UPDATE clipboard_items SET last_copied_at = ?1, copy_count = copy_count + 1 WHERE id = ?2",
                params![now, id],
            )
            .map_err(|e| AppError::internal(format!("更新 copy_count 失败: {e}")))?;

            // G1 修复:替换 formats 表(DELETE 旧行 + INSERT 新行)
            // 确保最新格式生效(如富文本→纯文本切换时旧 RTF 不残留)
            replace_formats(&tx, id, formats, images_dir)?;

            id
        }
        None => {
            // 内容子类型识别:只对 text/rich 类型识别 link/markdown
            let subtype = match kind {
                ContentKind::Text | ContentKind::Rich => {
                    match plain_text {
                        Some(bytes) => {
                            let text = String::from_utf8_lossy(bytes);
                            detect_subtype(&text)
                        }
                        None => ContentSubtype::None,
                    }
                }
                _ => ContentSubtype::None,
            };
            let subtype_str = if subtype.is_some() { Some(subtype.as_db_str()) } else { None };

            tx.execute(
                "INSERT INTO clipboard_items \
                 (first_copied_at, last_copied_at, copy_count, title, content_kind, content_subtype, search_text, pinyin_full, pinyin_initials) \
                 VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![now, now, &title, kind.as_db_str(), subtype_str, &search_text, &pinyin_full, &pinyin_initials],
            )
            .map_err(|e| AppError::internal(format!("INSERT items 失败: {e}")))?;
            let new_id = tx.last_insert_rowid();

            // INSERT 所有 formats 行(失败则事务回滚)
            insert_formats(&tx, new_id, formats, images_dir)?;

            new_id
        }
    };

    tx.commit()
        .map_err(|e| AppError::internal(format!("写入事务 commit 失败: {e}")))?;

    get_item(conn, item_id, images_dir)
}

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

/// 删除某条(ON DELETE CASCADE 自动清 formats)。
///
/// 图片场景:删 DB 行前,对该 item 的图片格式做引用计数删除
/// (引用数 == 1 时删磁盘原图 + 缩略图)。`images_dir` 为图片根目录。
pub fn delete(conn: &Connection, id: i64, images_dir: &Path) -> Result<(), AppError> {
    delete_with_stats(conn, id, images_dir).map(|_| ())
}

/// [`delete`] 带跳过计数版:图片路径行读不出时跳过,返回跳过的行数(测试断言用)。
fn delete_with_stats(conn: &Connection, id: i64, images_dir: &Path) -> Result<usize, AppError> {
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

/// 统计置顶条数(pinned = 1)。
pub fn count_pinned(conn: &Connection) -> Result<i64, AppError> {
    conn.query_row(
        "SELECT COUNT(*) FROM clipboard_items WHERE pinned = 1",
        [],
        |r| r.get(0),
    )
    .map_err(|e| AppError::internal(format!("count_pinned 失败: {e}")))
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

// ============================================================
// 内部辅助
// ============================================================

/// 一行格式记录占用的字节数。
///
/// - 文本类格式(RTF / HTML / 文件链接等):按字节内容的长度
/// - 图片格式(内容在磁盘文件里,data 为空):按 `images_dir` 下那个文件的大小。
///   文件读不到按 0 记并告警——图片行入库前文件已由 image_store 写盘,读不到属于异常;
///   告警只写格式名和相对路径,不写别的内容
fn format_row_size(images_dir: &Path, fmt: &FormatInput<'_>) -> i64 {
    if !fmt.data.is_empty() {
        return fmt.data.len() as i64;
    }
    let Some(rel) = fmt.file_path else {
        return 0;
    };
    match std::fs::metadata(images_dir.join(rel)) {
        Ok(meta) => meta.len() as i64,
        Err(e) => {
            log::warn!("[storage] 图片文件 {rel} 读不到大小({e}),按 0 记");
            0
        }
    }
}

/// 向 clipboard_formats 表插入多行(供 insert_or_update_multi 复用)。
///
/// size 口径见 `format_row_size`(文本按内容长度,图片按磁盘文件大小)。
/// 返回 Result:任一 INSERT 失败即返回错误,调用方据此回滚事务。
fn insert_formats(
    conn: &Connection,
    item_id: i64,
    formats: &[FormatInput<'_>],
    images_dir: &Path,
) -> Result<(), AppError> {
    for fmt in formats {
        conn.execute(
            "INSERT INTO clipboard_formats (item_id, uti, data_blob, file_path, size) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                item_id,
                fmt.uti,
                fmt.data,
                fmt.file_path,
                format_row_size(images_dir, fmt),
            ],
        )
        .map_err(|e| AppError::internal(format!("INSERT formats ({}) 失败: {e}", fmt.uti)))?;
    }
    Ok(())
}

/// 替换某 item 的所有 formats 行(G1 修复:命中去重时用新格式覆盖旧格式)。
///
/// 步骤:
/// 1. 查旧 formats 里的图片 file_path,对新 formats 中不再出现的做引用计数删除
/// 2. DELETE 旧 formats 行
/// 3. INSERT 新 formats 行
///
/// 图片引用计数安全:去重命中通常新旧图片引用一致(同 file_path),
/// 若新 formats 丢弃了旧图片引用,需删除磁盘文件防止泄露。
fn replace_formats(
    conn: &Connection,
    item_id: i64,
    new_formats: &[FormatInput<'_>],
    images_dir: &Path,
) -> Result<(), AppError> {
    // 收集新 formats 中的图片 file_path(仍在引用的图片)
    let new_image_paths: std::collections::HashSet<&str> = new_formats
        .iter()
        .filter(|f| {
            f.uti == crate::clipboard::uti::UTI_PNG || f.uti == crate::clipboard::uti::UTI_TIFF
        })
        .filter_map(|f| f.file_path)
        .collect();

    // 查旧 formats 里的图片 file_path
    let (old_image_paths, _skipped) = collect_rows_or_log(
        conn.prepare(
            "SELECT file_path FROM clipboard_formats \
             WHERE item_id = ?1 AND file_path IS NOT NULL \
             AND uti IN ('public.png','public.tiff')",
        )
        .map_err(|e| AppError::internal(format!("prepare 查旧图片 file_path 失败: {e}")))?
        .query_map(params![item_id], |r| {
            let s: String = r.get(0)?;
            Ok(RelPath::new(s))
        })
        .map_err(|e| AppError::internal(format!("查旧图片 file_path 失败: {e}")))?,
        &format!("[storage] 替换 formats(item_id={item_id}):查旧图片 file_path"),
    );

    // 对新 formats 中不再引用的旧图片做引用计数删除
    for old_fp in &old_image_paths {
        if !new_image_paths.contains(old_fp.as_str()) {
            crate::clipboard::image_store::delete_if_last_reference(conn, old_fp, images_dir)?;
        }
    }

    // DELETE 旧 formats 行
    conn.execute(
        "DELETE FROM clipboard_formats WHERE item_id = ?1",
        params![item_id],
    )
    .map_err(|e| AppError::internal(format!("DELETE 旧 formats 失败: {e}")))?;

    // INSERT 新 formats 行(与首次入库同一套 SQL / size 口径,复用 insert_formats)
    insert_formats(conn, item_id, new_formats, images_dir)?;

    Ok(())
}

/// 当前 unix epoch 毫秒。
pub(crate) fn now_epoch_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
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

// 条目的增删查测试(单独文件)
#[cfg(test)]
#[path = "items_tests.rs"]
mod tests;

// 大小记录测试(单独文件)
#[cfg(test)]
#[path = "items_size_tests.rs"]
mod size_tests;

#[cfg(test)]
#[path = "items_delete_tests.rs"]
mod delete_tests;
