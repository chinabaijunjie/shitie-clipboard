//! items 写入:插入/去重/多格式写入与 formats 行替换。

use rusqlite::{params, Connection};
use std::path::Path;

use crate::clipboard::classify::{detect_subtype, ContentSubtype};
use crate::clipboard::types::RelPath;
use crate::error::AppError;
use crate::models::{truncate_title, ClipboardItem, ContentKind};
use crate::storage::search::bigram_cjk;

use crate::storage::{collect_rows_or_log, OptionalExt};
use super::{get_item, now_epoch_ms};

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

// ============================================================
// 内部辅助
// ============================================================

/// 一行格式记录占用的字节数。
///
/// - 文本类格式(RTF / HTML / 文件链接等):按字节内容的长度
/// - 图片格式(内容在磁盘文件里,data 为空):按 `images_dir` 下那个文件的大小。
///   文件读不到按 0 记并告警——图片行入库前文件已由 image_store 写盘,读不到属于异常;
///   告警只写格式名和相对路径,不写别的内容
pub(super) fn format_row_size(images_dir: &Path, fmt: &FormatInput<'_>) -> i64 {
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
