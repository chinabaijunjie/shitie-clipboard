//! 搜索查询 — bigram 预处理 + FTS MATCH + LIKE 兜底
//!
//! 核心:中文(CJK)在 unicode61 默认分词下会黏成一坨(整段一个 token),
//! 任何子串都搜不到。解决办法是应用层 bigram 预处理:
//! - 写入时把 CJK 连续段切成 2 字重叠滑窗("你好世界"→"你好 好世 世界")
//! - 查询时用同一个函数处理用户输入
//! - 单字查询走 LIKE 兜底(bigram 对单字召回不可靠)
//!
//! ⚠️ 头号坑:bigram 必须 ingest + query 双向用同一个 `bigram_cjk` 函数,
//!    只切一边会导致全部查不到。

use rusqlite::Connection;
use std::collections::HashSet;
use std::path::Path;

use crate::error::AppError;
use crate::models::ClipboardItem;
use crate::storage::items::{kind_where, row_to_item, UTI_PLAIN_TEXT};

/// CJK 统一汉字基本区范围(U+4E00 ~ U+9FFF)。
const CJK_START: char = '\u{4E00}';
const CJK_END: char = '\u{9FFF}';

/// 把文本里的 CJK 连续段切成 bigram(2 字重叠滑窗),英文/数字/ASCII 不动。
///
/// ingest + query 双向用同一个函数。
/// - "你好世界" → " 你好 好世 世界 "
/// - 单字 CJK 原样保留(走 LIKE 兜底)
/// - "hello 世界" → "hello  世界 "
/// - "fn main() {}" → 不变(纯 ASCII)
pub fn bigram_cjk(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    let mut cjk_run: Vec<char> = Vec::new();
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk_run.push(ch);
        } else {
            flush_cjk_run(&cjk_run, &mut out);
            cjk_run.clear();
            out.push(ch);
        }
    }
    flush_cjk_run(&cjk_run, &mut out);
    out
}

/// 判断字符是否为 CJK 统一汉字。
fn is_cjk(ch: char) -> bool {
    (CJK_START..=CJK_END).contains(&ch)
}

/// 把一个 CJK 连续段刷进输出(bigram 切分)。
fn flush_cjk_run(run: &[char], out: &mut String) {
    if run.is_empty() {
        return;
    }
    if run.len() < 2 {
        // 单字 CJK 原样保留(单字走 LIKE 兜底,FTS 单 token 召回不可靠)
        out.extend(run);
        return;
    }
    out.push(' ');
    for w in run.windows(2) {
        out.extend(w);
        out.push(' ');
    }
}

/// 判断查询是否为单字符(需走 LIKE 兜底而非 FTS)。
///
/// 单字符可能是 CJK 单字(如「你」)或单个 ASCII 字符。
/// bigram 对单字召回不可靠(CJK 单字保留为单 token,unicode61 可能不索引极短 token)。
pub fn is_single_char_query(query: &str) -> bool {
    let count = query.chars().count();
    count == 1
}

/// 用户输入 → FTS5 MATCH 表达式。
///
/// bigram 预处理后,每个 token 包成 FTS5 短语(双引号),多 token 之间 OR。
/// - "你好" → `"你好"`
/// - "你好世" → `"你好" OR "好世"`
/// - "rust async" → `"rust" OR "async"`(英文 unicode61 默认已切)
///
/// ⚠️ token 内的双引号需转义为 `""`(FTS5 短语定界符),否则 `a"b` 会拼成非法 MATCH
/// 表达式触发语法错误。见 code-reviewer 置信 81 发现。
///
/// 返回 None 表示输入经预处理后无有效 token(空查询)。
pub fn to_fts_query(user_input: &str) -> Option<String> {
    let bi = bigram_cjk(user_input);
    let parts: Vec<&str> = bi.split_whitespace().filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    Some(
        parts
            .iter()
            .map(|t| format!("\"{}\"", escape_fts_phrase(t)))
            .collect::<Vec<_>>()
            .join(" OR "),
    )
}

/// 转义 FTS5 短语内的双引号:`"` → `""`(FTS5 短语定界符转义规则)。
fn escape_fts_phrase(token: &str) -> String {
    token.replace('"', "\"\"")
}

/// 搜索剪贴板历史。
///
/// 查询策略:
/// - 空查询 → 返回空列表(调用方可用 list 替代)
/// - 纯 ASCII 字母数字 → 拼音直搜合并(FTS BM25 全量在前 + 三路 LIKE 去重追加,内存分页,见 search_by_pinyin_all)
/// - 单字查询 → `LIKE '%字%'` 兜底(bigram 对单字不可靠)
/// - 含混排词(汉字紧挨字母数字,见 glued_query_words)→ 整词 FTS 全量在前 + 按原文 LIKE 兜底去重追加,内存分页(见 search_by_fts_with_text_fallback)
/// - 其余多字查询 → bigram 预处理 → FTS MATCH + BM25 排序
///
/// `kinds`:可选的类型过滤,与列表 [`crate::storage::items::list`] 同一个 kind_where 口径
/// (普通值匹配 content_kind 且要求无子类型,`subtype:xxx` 匹配 content_subtype)。
/// None 或空 = 不过滤。
/// `offset`:分页偏移(与 limit 组成页窗口;排序尾带 id DESC 保证翻页稳定)。
/// 返回的 ClipboardItem 不含 search_text(那是内部索引列,不暴露给前端)。
pub fn search(
    conn: &Connection,
    query: &str,
    limit: i64,
    offset: i64,
    images_dir: &Path,
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let glued_words = glued_query_words(trimmed);
    let mut results = if is_ascii_alnum_query(trimmed) {
        // 拼音直搜:全量合并后内存分页(FTS BM25 在前 + 三路 LIKE 去重追加)
        page_in_memory(search_by_pinyin_all(conn, trimmed, kinds)?, limit, offset)
    } else if is_single_char_query(trimmed) {
        search_by_like(conn, trimmed, limit, offset, kinds)?
    } else if !glued_words.is_empty() {
        // 混排词片段整词 FTS 匹配不到:全量合并后内存分页(整词 BM25 在前 + 原文兜底去重追加)
        page_in_memory(search_by_fts_with_text_fallback(conn, trimmed, &glued_words, kinds)?, limit, offset)
    } else {
        search_by_fts(conn, trimmed, limit, offset, kinds)?
    };
    // 补充图片缩略图 + 文件 URL(与 list/get_item 保持一致)
    for item in &mut results {
        crate::storage::items::fill_image_fields(conn, item, images_dir)?;
        crate::storage::items::fill_file_url(conn, item)?;
    }
    Ok(results)
}

/// 搜索命中总数(分页 total 用,与 search 的分支口径一致;空查询 = 0)。
///
/// `kinds`:类型过滤,与 [`search`] 同一个口径;None 或空 = 不过滤。
pub fn count(conn: &Connection, query: &str, kinds: Option<&[String]>) -> Result<i64, AppError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(0);
    }
    let glued_words = glued_query_words(trimmed);
    if is_ascii_alnum_query(trimmed) {
        // 与 search 同源:全量合并后取长度(total = FTS + LIKE 去重并集)
        let total = search_by_pinyin_all(conn, trimmed, kinds)?.len() as i64;
        Ok(total)
    } else if is_single_char_query(trimmed) {
        let pattern = format!("%{trimmed}%");
        let (kind_clause, param_values) =
            kind_clause_and_params(&[rusqlite::types::Value::from(pattern)], kinds, "");
        let sql = format!(
            "SELECT COUNT(*) FROM clipboard_items WHERE search_text LIKE ? AND ({kind_clause})"
        );
        conn.query_row(&sql, rusqlite::params_from_iter(param_values.iter()), |r| r.get(0))
            .map_err(|e| AppError::internal(format!("like count 查询失败: {e}")))
    } else if !glued_words.is_empty() {
        // 与 search 同源:整词 FTS + 原文兜底合并后取长度(total = 去重并集条数)
        let total = search_by_fts_with_text_fallback(conn, trimmed, &glued_words, kinds)?.len() as i64;
        Ok(total)
    } else {
        let fts_query = to_fts_query(trimmed).ok_or_else(|| {
            AppError::internal(format!("查询无法转成 FTS 表达式: {trimmed:?}"))
        })?;
        let (kind_clause, param_values) =
            kind_clause_and_params(&[rusqlite::types::Value::from(fts_query)], kinds, "i.");
        let sql = format!(
            "SELECT COUNT(*) FROM clipboard_fts \
             JOIN clipboard_items i ON i.id = clipboard_fts.rowid \
             WHERE clipboard_fts MATCH ? AND ({kind_clause})"
        );
        conn.query_row(&sql, rusqlite::params_from_iter(param_values.iter()), |r| r.get(0))
            .map_err(|e| AppError::internal(format!("fts count 查询失败: {e}")))
    }
}

/// 内存分页:负数 limit / offset 钳成 0 再切片。
///
/// 走内存切片的合并分支(拼音直搜、混排词兜底)统一用它,负数入参与 0 同义。
/// SQL 分支里 SQLite 对负 OFFSET 同样按 0 处理,这一点一致;负 LIMIT 在那边
/// 是不限、这里钳成空页,两边口径不同。
fn page_in_memory(all: Vec<ClipboardItem>, limit: i64, offset: i64) -> Vec<ClipboardItem> {
    all.into_iter()
        .skip(offset.max(0) as usize)
        .take(limit.max(0) as usize)
        .collect()
}

/// 合并「查询参数 + 类型筛选参数」为位置绑定参数表,并返回类型过滤子句。
///
/// `{kw}` 子句由 [`items::kind_where`] 产出(与列表同一口径,防漂移),占位符不编号;
/// 参数顺序与 SQL 里 `?` 出现顺序一致:heads 在前,筛选值紧随其后。
fn kind_clause_and_params(
    heads: &[rusqlite::types::Value],
    kinds: Option<&[String]>,
    col_prefix: &str,
) -> (String, Vec<rusqlite::types::Value>) {
    let (clause, mut kind_values) = kind_where(kinds, col_prefix);
    let mut values = Vec::with_capacity(heads.len() + kind_values.len());
    values.extend_from_slice(heads);
    values.append(&mut kind_values);
    (clause, values)
}

/// 查询是否为纯 ASCII 字母数字(拼音直搜路由判据)。
///
/// 这类查询走拼音直搜合并路径(FTS 保留 BM25 相关性 + 三路 LIKE),详见 search_by_pinyin_all。
/// 注意:ASCII 判据优先于单字判据(单字母 "a" 也进本分支)。
pub fn is_ascii_alnum_query(query: &str) -> bool {
    !query.is_empty() && query.chars().all(|c| c.is_ascii_alphanumeric())
}

/// 查询里的「混排词」:按空白切词后,同一个词里既有汉字、又有非汉字的字母数字
/// (如「第15条」「第3」「100个」)。
///
/// 分词列对这种片段不可靠:汉字一侧是多个连续汉字时被 bigram 空格切开
/// (「示例第15讲」→" 示例 例第 15讲");汉字一侧是单个汉字时片段是连着的(「第15条」),
/// 但整词匹配只认完整的词,片段照样命中不了。统一按原文 LIKE
/// (见 [`search_by_fts_with_text_fallback`]),不依赖分词列怎么切。
/// 纯汉字、纯字母数字、字母数字带标点的词都不算混排,返回顺序与查询中的词序一致。
pub fn glued_query_words(query: &str) -> Vec<&str> {
    query
        .split_whitespace()
        .filter(|word| {
            let has_cjk = word.chars().any(is_cjk);
            let has_non_cjk_alnum = word.chars().any(|c| c.is_alphanumeric() && !is_cjk(c));
            has_cjk && has_non_cjk_alnum
        })
        .collect()
}

/// 拼音直搜(纯 ASCII 查询):返回**全部**命中(调用方负责分页切片)。
///
/// 合并策略(Rust 侧两段,不用 SQL UNION):
/// 1. FTS 命中在前——保留 BM25 相关性排序,英文搜索质量不回退
///    (bm25() 不能出现在 LEFT JOIN 非匹配行的排序里,单 SQL 方案实测报 no such cursor)
/// 2. 三路 LIKE 命中(search_text / pinyin_full / pinyin_initials)按 id 去重后追加,
///    置顶优先、最近复制靠前
///
/// `kinds`:类型过滤,与 [`search`] 同一个口径(两段合并都套);None 或空 = 不过滤。
/// 当前量级(≤1000 行)全量取回为毫秒级;条数级增长后再考虑下推 SQL。
fn search_by_pinyin_all(
    conn: &Connection,
    query: &str,
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    let pattern = format!("%{}%", query.to_lowercase());

    // 1. FTS 命中(全量,BM25 排序;同一筛选口径)
    let mut merged = search_by_fts(conn, query, i64::MAX, 0, kinds)?;
    let mut seen: HashSet<i64> = merged.iter().map(|i| i.id).collect();

    // 2. 三路 LIKE 命中(去重后追加;同一筛选口径)
    let (kind_clause, param_values) = kind_clause_and_params(
        &[
            rusqlite::types::Value::from(pattern.clone()),
            rusqlite::types::Value::from(pattern.clone()),
            rusqlite::types::Value::from(pattern),
        ],
        kinds,
        "",
    );
    let sql = format!(
        "SELECT id, first_copied_at, last_copied_at, copy_count, title, content_kind, content_subtype, pinned, pinned_at \
         FROM clipboard_items \
         WHERE (search_text LIKE ? OR pinyin_full LIKE ? OR pinyin_initials LIKE ?) AND ({kind_clause}) \
         ORDER BY pinned DESC, pinned_at DESC, last_copied_at DESC, id DESC"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| AppError::internal(format!("prepare pinyin search 失败: {e}")))?;

    let rows = stmt
        .query_map(rusqlite::params_from_iter(param_values.iter()), row_to_item)
        .map_err(|e| AppError::internal(format!("pinyin search 查询失败: {e}")))?;
    append_dedup_by_id(&mut merged, &mut seen, "pinyin", rows)?;
    Ok(merged)
}

/// 混排词查询合并(整词 FTS 全量在前 + 按原文 LIKE 兜底):返回**全部**命中,调用方负责分页。
///
/// - 整词 FTS 段保持 BM25 排序(与 [`search_by_pinyin_all`] 同构)
/// - 兜底段查原文(`clipboard_formats` 里 `public.utf8-plain-text` 的 `data_blob`),
///   只认纯文本那一行;不查分词列 `search_text`,因为分词列对这种片段不可靠:
///   汉字一侧是多个连续汉字时被 bigram 空格切开(「示例第15讲」→" 示例 例第 15讲"),
///   汉字一侧是单个汉字时片段是连着的(「第15条」),但整词匹配只认完整的词,
///   片段照样命中不了。统一按原文 LIKE,不依赖分词列怎么切
/// - 每个混排词一条查询,按 id 去重后追加,置顶优先、最近复制靠前
/// - LIKE 与其他 LIKE 查询同口径(`%` / `_` 不转义)
/// - 成本:整词 FTS 全量之外,每个混排词再做一次不带索引的全文扫描,
///   是搜索里最重的一条路;几千条时仍是毫秒级,条数再多时考虑给原文单独建索引或下推 SQL
///
/// `kinds`:类型过滤,与 [`search`] 同一个口径(两段合并都套);None 或空 = 不过滤。
fn search_by_fts_with_text_fallback(
    conn: &Connection,
    query: &str,
    words: &[&str],
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    // 1. 整词 FTS 命中(全量,BM25 排序;同一筛选口径)
    let mut merged = search_by_fts(conn, query, i64::MAX, 0, kinds)?;
    let mut seen: HashSet<i64> = merged.iter().map(|i| i.id).collect();

    // 2. 每个混排词按原文 LIKE 兜底(去重后追加;同一筛选口径)
    // SQL 文本与 uti 参数不随词变化,提到循环外;循环内只拼 %词%
    // 基础参数表是 [uti, ...kinds 筛选值],词插在第 1 位,保持 uti、%词%、kinds 的绑定顺序
    let (kind_clause, mut base_params) =
        kind_clause_and_params(&[rusqlite::types::Value::from(UTI_PLAIN_TEXT.to_string())], kinds, "i.");
    let sql = format!(
        "SELECT i.id, i.first_copied_at, i.last_copied_at, i.copy_count, i.title, i.content_kind, i.content_subtype, i.pinned, i.pinned_at \
         FROM clipboard_items i \
         WHERE EXISTS (SELECT 1 FROM clipboard_formats f \
                       WHERE f.item_id = i.id AND f.uti = ? AND CAST(f.data_blob AS TEXT) LIKE ?) \
           AND ({kind_clause}) \
         ORDER BY i.pinned DESC, i.pinned_at DESC, i.last_copied_at DESC, i.id DESC"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| AppError::internal(format!("prepare 原文兜底搜索失败: {e}")))?;

    for word in words {
        base_params.insert(1, rusqlite::types::Value::from(format!("%{word}%")));
        let rows = stmt
            .query_map(rusqlite::params_from_iter(base_params.iter()), row_to_item)
            .map_err(|e| AppError::internal(format!("原文兜底搜索查询失败(词 {word:?}): {e}")))?;
        append_dedup_by_id(&mut merged, &mut seen, "原文兜底", rows)?;
        base_params.remove(1);
    }
    Ok(merged)
}

/// 把映射后的命中行按 id 去重追加进合并结果(已见过的 id 跳过)。
///
/// 拼音直搜与混排词原文兜底两条合并路径共用:后面的路段只补前面没出现过的条目,
/// 同一条目在一次搜索里至多返回一次。
fn append_dedup_by_id(
    merged: &mut Vec<ClipboardItem>,
    seen: &mut HashSet<i64>,
    stage: &str,
    rows: impl Iterator<Item = rusqlite::Result<ClipboardItem>>,
) -> Result<(), AppError> {
    for row in rows {
        let item = row.map_err(|e| AppError::internal(format!("读 {stage} 命中行失败: {e}")))?;
        if seen.insert(item.id) {
            merged.push(item);
        }
    }
    Ok(())
}

/// FTS + BM25 搜索(多字查询)。
///
/// `kinds`:类型过滤,与 [`search`] 同一个口径;JOIN 别名是 `i`,筛选列带 `i.` 前缀。
fn search_by_fts(
    conn: &Connection,
    query: &str,
    limit: i64,
    offset: i64,
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    let fts_query = to_fts_query(query).ok_or_else(|| {
        AppError::internal(format!("查询无法转成 FTS 表达式: {query:?}"))
    })?;

    let (kind_clause, mut param_values) =
        kind_clause_and_params(&[rusqlite::types::Value::from(fts_query)], kinds, "i.");
    param_values.push(rusqlite::types::Value::from(limit));
    param_values.push(rusqlite::types::Value::from(offset));

    let sql = format!(
        "SELECT i.id, i.first_copied_at, i.last_copied_at, i.copy_count, i.title, i.content_kind, i.content_subtype, i.pinned, i.pinned_at \
         FROM clipboard_fts \
         JOIN clipboard_items i ON i.id = clipboard_fts.rowid \
         WHERE clipboard_fts MATCH ? AND ({kind_clause}) \
         ORDER BY i.pinned DESC, i.pinned_at DESC, bm25(clipboard_fts), i.last_copied_at DESC, i.id DESC \
         LIMIT ? OFFSET ?"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| AppError::internal(format!("prepare fts search 失败: {e}")))?;

    let rows = stmt
        .query_map(rusqlite::params_from_iter(param_values.iter()), row_to_item)
        .map_err(|e| AppError::internal(format!("fts search 查询失败: {e}")))?;

    collect_items(rows)
}

/// LIKE 兜底搜索(单字查询)。
///
/// `kinds`:类型过滤,与 [`search`] 同一个口径;None 或空 = 不过滤。
fn search_by_like(
    conn: &Connection,
    ch: &str,
    limit: i64,
    offset: i64,
    kinds: Option<&[String]>,
) -> Result<Vec<ClipboardItem>, AppError> {
    let pattern = format!("%{ch}%");
    let (kind_clause, mut param_values) =
        kind_clause_and_params(&[rusqlite::types::Value::from(pattern)], kinds, "");
    param_values.push(rusqlite::types::Value::from(limit));
    param_values.push(rusqlite::types::Value::from(offset));

    let sql = format!(
        "SELECT id, first_copied_at, last_copied_at, copy_count, title, content_kind, content_subtype, pinned, pinned_at \
         FROM clipboard_items \
         WHERE search_text LIKE ? AND ({kind_clause}) \
         ORDER BY pinned DESC, pinned_at DESC, last_copied_at DESC, id DESC \
         LIMIT ? OFFSET ?"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| AppError::internal(format!("prepare like search 失败: {e}")))?;

    let rows = stmt
        .query_map(rusqlite::params_from_iter(param_values.iter()), row_to_item)
        .map_err(|e| AppError::internal(format!("like search 查询失败: {e}")))?;

    collect_items(rows)
}

/// 收集 query_map 结果(已映射为 ClipboardItem 的迭代器)成 Vec。
fn collect_items(
    rows: impl Iterator<Item = rusqlite::Result<ClipboardItem>>,
) -> Result<Vec<ClipboardItem>, AppError> {
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| AppError::internal(format!("读搜索结果行失败: {e}")))?);
    }
    Ok(result)
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
