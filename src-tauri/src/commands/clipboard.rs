//! 剪贴板 command — 暴露给前端 invoke 的接口
//!
//! 设计(模块化 §1.21 + 随写随测 §1.22):
//! 两层结构,把可测的核心逻辑与 Tauri 框架包装分离:
//! - 核心逻辑函数(接 &Connection):纯业务,易单测,不依赖 Tauri
//! - command 包装(接 State<AppState>):薄转发,参数转换 + 调核心逻辑
//!
//! command:
//! - list_items:查历史列表(last_copied_at DESC)
//! - copy_back:读 DB 多格式 → set(Vec<ClipboardContent>) 原子写回剪贴板(回填)
//! - delete_item:删单条(CASCADE 清 formats)
//! - get_item_text:读条目完整文本(预览面板用,title 截断 1000 字符以外的全文)

use clipboard_rs::{Clipboard, ClipboardContent, ClipboardContext};
use rusqlite::Connection;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::State;

use crate::clipboard::types::WhitelistUti;
use crate::clipboard::{title, uti};
use crate::error::{codes, AppError};
use crate::models::{ListPage, StorageStats};
use crate::settings::Settings;
use crate::storage::{cleanup, items};

/// 列表默认条数上限(前端不传 limit 时)。
const DEFAULT_LIST_LIMIT: i64 = 50;

/// 计算列表有效条数上限:显式 `limit` 优先;否则读设置里的 `max_items`
/// (`> 0` 才用,否则用 [`DEFAULT_LIST_LIMIT`])。
///
/// 锁中毒不 panic:向上传播 INTERNAL_ERROR(命令路径上的 panic 会炸掉整个应用,
/// v2.0.0 的教训;列表查不到最多报错,不该崩进程)。
fn effective_list_limit(settings: &Mutex<Settings>, limit: Option<i64>) -> Result<i64, AppError> {
    if let Some(l) = limit {
        return Ok(l);
    }
    let guard = settings.lock().map_err(|_| {
        AppError::internal("Settings Mutex 中毒: 无法读取 max_items,列表查询中止")
    })?;
    let max = guard.max_items;
    Ok(if max > 0 { max } else { DEFAULT_LIST_LIMIT })
}

/// 更新指定条目的 last_copied_at 为当前时间(回填后移到最前)。
///
/// ⚠️ 不加 copy_count:copy_count 反映「被复制次数」,回填不是新复制。
fn update_last_copied_at(conn: &Connection, id: i64) -> Result<(), AppError> {
    let now = items::now_epoch_ms();
    conn.execute(
        "UPDATE clipboard_items SET last_copied_at = ?1 WHERE id = ?2",
        rusqlite::params![now, id],
    )
    .map_err(|e| AppError::internal(format!("更新 last_copied_at 失败: {e}")))?;
    Ok(())
}

// ============================================================
// 核心逻辑(接 &Connection,可单测)
// ============================================================

/// 分页查历史列表(命令层核心逻辑:当前页 + 过滤口径下的命中总数)。
pub fn list_page_with_conn(
    conn: &Connection,
    limit: i64,
    offset: i64,
    images_dir: &std::path::Path,
    kinds: Option<&[String]>,
) -> Result<ListPage, AppError> {
    let items = items::list(conn, limit, offset, images_dir, kinds)?;
    let total = items::count(conn, kinds)?;
    Ok(ListPage { items, total })
}

/// 删除单条(含图片引用计数删除)。
///
/// 返回读不出而跳过的图片路径行数。
pub fn delete_item_with_conn(
    conn: &Connection,
    id: i64,
    images_dir: &std::path::Path,
) -> Result<usize, AppError> {
    items::delete(conn, id, images_dir)
}

/// 分页搜索(命令层核心逻辑:当前页 + 命中总数)。
///
/// `kinds`:类型过滤,与列表 [`list_page_with_conn`] 同一个口径;None 或空 = 不过滤。
pub fn search_page_with_conn(
    conn: &Connection,
    query: &str,
    limit: i64,
    offset: i64,
    images_dir: &std::path::Path,
    kinds: Option<&[String]>,
) -> Result<ListPage, AppError> {
    let items = crate::storage::search::search(conn, query, limit, offset, images_dir, kinds)?;
    let total = crate::storage::search::count(conn, query, kinds)?;
    Ok(ListPage { items, total })
}

/// 在格式行中找指定 UTI 的 blob,按 UTF-8(lossy)解码为文本。
///
/// lossy 而非 strict:预览是尽力展示,坏字节替换 U+FFFD 优于整段报错
/// (与 rich/html 捕获时的 lossy 策略一致)。
fn find_blob_text(formats: &[items::FormatRow], want_uti: &str) -> Option<String> {
    formats
        .iter()
        .find(|(u, blob, _)| u == want_uti && blob.is_some())
        .map(|(_, blob, _)| String::from_utf8_lossy(blob.as_ref().unwrap()).into_owned())
}

/// 读条目完整文本(右侧预览面板用)。
///
/// 格式优先级与 generate_title 一致:plain-text 直读 → RTF 粗提取 → HTML 粗提取。
/// 条目不存在、或无任何文本格式(纯图片/纯文件)→ NOT_FOUND。
pub fn get_item_text_with_conn(conn: &Connection, id: i64) -> Result<String, AppError> {
    let formats = items::get_formats(conn, id)?;
    if formats.is_empty() {
        return Err(AppError::new(codes::NOT_FOUND, format!("条目 {id} 不存在")));
    }
    if let Some(text) = find_blob_text(&formats, uti::UTI_PLAIN_TEXT) {
        return Ok(text);
    }
    if let Some(rtf) = find_blob_text(&formats, uti::UTI_RTF) {
        return Ok(title::extract_text_from_rtf(&rtf));
    }
    if let Some(html) = find_blob_text(&formats, uti::UTI_HTML) {
        return Ok(title::extract_text_from_html(&html));
    }
    Err(AppError::new(codes::NOT_FOUND, format!("条目 {id} 无文本格式")))
}

/// 执行一次自身写入:先置标志,action 失败时把标志清回去。
///
/// 标志必须在写剪贴板**之前**置位(监听线程轮询到变化时消费它),所以失败只能在事后清;
/// 不清的话监听线程会把用户下一次真实复制误判成自身写入而跳过,
/// 该次复制不进历史且无任何提示。
///
/// 约定:传进来的 action 只包含「写剪贴板」这一步,写成功之后不再有会失败的步骤
/// (写成功后如果 action 还失败,标志会被清掉,这次自身写入就会被监听线程当成
/// 用户的一次真实复制)。写成功后的收尾步骤放 [`finish_copy_back`]。
pub fn with_self_write_flag<T>(
    flag: &AtomicBool,
    action: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError> {
    flag.store(true, Ordering::SeqCst);
    let result = action();
    if result.is_err() {
        flag.store(false, Ordering::SeqCst);
    }
    result
}

/// 回填的待写入内容:写剪贴板之前的全部准备结果。
pub struct PreparedCopyBack {
    contents: Vec<ClipboardContent>,
    title: String,
}

/// 回填第一步「准备」:读 DB 该条所有格式 → 组装 Vec<ClipboardContent>。
///
/// 不碰系统剪贴板,所以不需要自身写入标志保护(标志见 [`with_self_write_flag`])。
///
/// 错误码:条目或格式数据不存在 → `NOT_FOUND`;条目有格式行但组装后无内容
/// (正文全缺失或读不出) → `ITEM_CONTENT_UNAVAILABLE`。
/// 报错发生在写剪贴板之前,此时剪贴板未被触碰,失败无副作用。
///
/// 正文缺失(NULL 或长度 0)的格式一律告警 + 跳过,不回填空内容(空内容贴出去是空白,
/// 界面却按成功处理);所有格式都被跳过时按条目内容不可用报错,提示删除该条后重新复制。
///
/// 多格式回填:把该 item 所有存下来的格式都写回(保留 Word 富文本格式等)。
pub fn prepare_copy_back(
    conn: &Connection,
    id: i64,
    images_dir: &std::path::Path,
) -> Result<PreparedCopyBack, AppError> {
    // 读该 item 的所有格式行
    let formats = items::get_formats(conn, id)?;
    if formats.is_empty() {
        return Err(AppError::new(
            codes::NOT_FOUND,
            format!("条目 {} 无格式数据", id),
        ));
    }

    // 组装 Vec<ClipboardContent>(纯函数,可单测)
    let assembled = assemble_contents(id, &formats, images_dir);

    // 诊断日志:回填了哪些格式(排障关键);不写标题:日志里不留内容
    let format_summary: Vec<&str> = assembled.contents.iter().map(|c| match c {
        ClipboardContent::Text(_) => "Text",
        ClipboardContent::Rtf(_) => "Rtf",
        ClipboardContent::Html(_) => "Html",
        ClipboardContent::Image(_) => "Image",
        ClipboardContent::Files(_) => "Files",
        ClipboardContent::Other(_, _) => "Other",
    }).collect();
    log::info!("[copy_back] 条目 {} 回填格式: {:?}", id, format_summary);

    if assembled.contents.is_empty() {
        // 组装后无内容 → 独立错误码 + 可照着做的提示,不再笼统报「写剪贴板失败」;
        // 若曾有图片读盘失败,沿用其原文(告知磁盘图可能损坏),句尾补同一句指引
        let msg = match assembled.image_read_error {
            Some(read_err) => format!("{read_err};可删除这条记录后重新复制"),
            None => format!(
                "条目 {id} 的内容缺失,没有可回填的格式;这条记录可能已损坏,可删除后重新复制"
            ),
        };
        return Err(AppError::new(codes::ITEM_CONTENT_UNAVAILABLE, msg));
    }

    Ok(PreparedCopyBack {
        contents: assembled.contents,
        title: assembled.title,
    })
}

/// 回填第二步「写入」:全流程唯一碰系统剪贴板的一步(set 原子写回)。
///
/// ⚠️ set(Vec) 内部已 clearContents + writeObjects(原子多格式写),不需要手动 clear;
/// 不能连续多次 set_text/set_image(单格式 set 会清掉其他格式)。
///
/// ⚠️ 契约:写成功之后本函数不允许再有任何会失败的步骤。调用方用
/// [`with_self_write_flag`] 保护本函数(失败就清标志),失败只可能发生在剪贴板
/// 还没被写入的时候;一旦写入成功,标志必须保留给监听线程消费——此时清掉,
/// 这次自身写入就会被监听线程当成用户的一次真实复制(复制次数 +1、排到最前、
/// 推给前端)。
fn write_back(prepared: PreparedCopyBack) -> Result<String, AppError> {
    // ⚠️ ClipboardContext 在这里现造一个(短生命周期,用完即弃):
    // 它失败这条路径同样在标志保护内,失败时剪贴板尚未被写入,清标志是安全的
    let clipboard = ClipboardContext::new().map_err(|e| {
        AppError::new(
            codes::CLIPBOARD_WRITE_FAILED,
            format!("创建 ClipboardContext 失败: {e}"),
        )
    })?;
    // set 原子写(内部已 clear)
    clipboard.set(prepared.contents).map_err(|e| {
        AppError::new(
            codes::CLIPBOARD_WRITE_FAILED,
            format!("写回剪贴板失败: {e}"),
        )
    })?;
    Ok(prepared.title)
}

/// 回填第三步「收尾」:更新 last_copied_at(回填后该条移到最前)。
///
/// ⚠️ 更新失败只记 error 日志、不向上抛,无论成败都返回 title。
/// 理由:剪贴板已经写成功,对用户的回填已经完成;此时报错会让前端把一次成功的
/// 回填当成失败(窗口不隐藏、底栏报错,而剪贴板其实已经变了)。
/// ⚠️ 不加 copy_count:copy_count 反映「被复制次数」,回填不是新复制。
pub fn finish_copy_back(conn: &Connection, id: i64, title: String) -> String {
    if let Err(e) = update_last_copied_at(conn, id) {
        log::error!(
            "[copy_back] 条目 {id} 已写回剪贴板,但更新 last_copied_at 失败: code={}, message={}",
            e.code,
            e.message
        );
    }
    title
}

/// [`assemble_contents`] 的返回(组装结果)。
struct AssembledContents {
    /// 组装出的剪贴板内容列表(给 clipboard.set 用)。
    contents: Vec<ClipboardContent>,
    /// 回填标题(给前端显示,取第一个有效格式的文本/文件名/「图片」)。
    title: String,
    /// 图片读盘失败信息(若图片读盘失败导致 contents 为空,调用方用此生成明确报错)。
    image_read_error: Option<String>,
}

/// 把 DB 格式行组装成 `Vec<ClipboardContent>`(纯函数,可单测)。
///
/// 逐行解析格式(每种 UTI 的解析委托给下方 `plain_text_content` / `text_content_or_skip` /
/// `image_content` 辅助函数):
/// - 文本/富文本/HTML → 对应 `ClipboardContent` 变体
/// - 文件 URL → `ClipboardContent::Files`(按行 split)
/// - 图片(PNG/TIFF)→ 从磁盘读原图 → `ClipboardContent::Image`
/// - 非白名单 UTI → 跳过(debug 日志)
/// - 正文缺失(NULL 或长度 0)的格式一律告警 + 跳过,不回填空内容(空内容贴出去是空白,
///   界面却按成功处理);所有格式都被跳过时,调用方按条目内容不可用报错
///
/// `id` 只用于缺失告警日志(排障定位到条目),不参与组装。
/// `title` 取第一个有效格式的值(纯文本内容 / 首个文件 URL / 「图片」)。
/// 图片读盘失败不阻断,记录到 `image_read_error`(若导致 contents 为空,调用方据此报错)。
fn assemble_contents(
    id: i64,
    formats: &[items::FormatRow],
    images_dir: &std::path::Path,
) -> AssembledContents {
    let mut contents: Vec<ClipboardContent> = Vec::new();
    let mut title = String::new();
    let mut image_read_error: Option<String> = None;

    for (uti_str, blob, file_path) in formats {
        // WhitelistUti::from_str 把 UTI 字符串解析成穷尽 enum(非白名单 → None → 跳过)
        let Some(white_uti) = WhitelistUti::from_str(uti_str.as_str()) else {
            log::debug!("[copy_back] 未知格式 {} 跳过", uti_str);
            continue;
        };
        match white_uti {
            WhitelistUti::PlainText => {
                if let Some(content) = plain_text_content(id, uti_str, blob) {
                    take_text_title(&mut title, &content);
                    contents.push(content);
                }
            }
            WhitelistUti::Rich => {
                if let Some(text) = text_content_or_skip(id, uti_str, blob) {
                    contents.push(ClipboardContent::Rtf(text));
                }
            }
            WhitelistUti::Html => {
                if let Some(text) = text_content_or_skip(id, uti_str, blob) {
                    contents.push(ClipboardContent::Html(text));
                }
            }
            WhitelistUti::FileUrl => {
                if let Some(text) = text_content_or_skip(id, uti_str, blob) {
                    let files: Vec<String> = text.lines().map(String::from).collect();
                    if title.is_empty() {
                        title = files.first().cloned().unwrap_or_default();
                    }
                    contents.push(ClipboardContent::Files(files));
                }
            }
            WhitelistUti::Png | WhitelistUti::Tiff => match image_content(images_dir, file_path) {
                Ok(Some(img_content)) => {
                    if title.is_empty() {
                        title = "图片".to_string();
                    }
                    contents.push(img_content);
                }
                Ok(None) => {}
                Err(msg) => image_read_error = Some(msg),
            },
        }
    }

    AssembledContents { contents, title, image_read_error }
}

/// title 仍为空时,用第一个有效纯文本的内容补 title(title 取第一个有效纯文本)。
/// 正文缺失(NULL 或 0 长)的纯文本在 `plain_text_content` 已被跳过,空文本进不到这里。
fn take_text_title(title: &mut String, content: &ClipboardContent) {
    if !title.is_empty() {
        return;
    }
    if let ClipboardContent::Text(text) = content {
        title.clone_from(text);
    }
}

/// 格式行的正文是否缺失:blob 为 NULL 或长度为 0 都算(纯函数,可单测)。
fn blob_is_missing(blob: &Option<Vec<u8>>) -> bool {
    blob.as_ref().is_none_or(|bytes| bytes.is_empty())
}

/// 记一条「格式正文缺失、跳过不回填」的告警。只写条目编号、格式名和缺失形态,不写内容——内容可能敏感。
fn log_missing_content(id: i64, uti: &str, blob: &Option<Vec<u8>>) {
    let shape = if blob.is_none() { "为 NULL" } else { "长度为 0" };
    log::warn!("[copy_back] 条目 {id} 的格式 {uti} 正文{shape},跳过不回填");
}

/// 富文本 / HTML / 文件链接格式行 → 文本(正文缺失则告警并跳过)。
///
/// - 正文缺失(NULL 或长度 0)→ `None`(跳过该格式,不回填空内容)
/// - 其余 → `Some(lossy 解码文本)`(lossy:坏字节替换 U+FFFD 优于整段报错,
///   与捕获时的 lossy 策略一致)
fn text_content_or_skip(id: i64, uti: &str, blob: &Option<Vec<u8>>) -> Option<String> {
    if blob_is_missing(blob) {
        log_missing_content(id, uti, blob);
        return None;
    }
    Some(lossy_text(blob))
}

/// 纯文本格式行 → Text 内容。
///
/// - 正文缺失(NULL 或长度 0)→ `None`(告警 + 跳过该格式,不回填空内容;
///   与富文本/HTML/文件链接同一口径,避免把剪贴板回填成空白)
/// - 合法 UTF-8 → `Some(Text(text))`
/// - 非 UTF-8 → `None`(跳过该格式,不回填坏字节;warn 只写条目编号/uti/字节数/错误位置,
///   不写内容本身——内容可能敏感)
fn plain_text_content(id: i64, uti: &str, blob: &Option<Vec<u8>>) -> Option<ClipboardContent> {
    // 先判缺失,NULL 和长度 0 都不回填;再解 UTF-8
    if blob_is_missing(blob) {
        log_missing_content(id, uti, blob);
        return None;
    }
    let bytes = blob.as_deref().unwrap_or(&[]);
    match String::from_utf8(bytes.to_vec()) {
        Ok(text) => Some(ClipboardContent::Text(text)),
        Err(e) => {
            log::warn!(
                "[copy_back] 条目 {id} 的纯文本格式 {uti} 非合法 UTF-8({} 字节),跳过不回填: {}",
                bytes.len(),
                e.utf8_error()
            );
            None
        }
    }
}

/// 富文本 / HTML 共用的尽力解码:blob 按 UTF-8 lossy 解码,NULL 按空串。
///
/// lossy 而非 strict:预览/回填是尽力展示,坏字节替换 U+FFFD 优于整段报错
/// (与 rich/html 捕获时的 lossy 策略一致)。
fn lossy_text(blob: &Option<Vec<u8>>) -> String {
    String::from_utf8_lossy(blob.as_deref().unwrap_or(&[])).into_owned()
}

/// 图片格式行 → 图片内容(从磁盘读原图)。
///
/// - `file_path` 为空 → `Ok(None)`(该格式行没带图片路径,跳过)
/// - 读盘成功 → `Ok(Some(ClipboardContent::Image))`
/// - 读盘失败 → `Err`(给用户的失败说明文案,`assemble_contents` 据此置 `image_read_error`)
fn image_content(
    images_dir: &std::path::Path,
    file_path: &Option<crate::clipboard::types::RelPath>,
) -> Result<Option<ClipboardContent>, String> {
    let Some(fp) = file_path else {
        return Ok(None);
    };
    match read_image_content(images_dir, fp) {
        Ok(content) => Ok(Some(content)),
        Err(e) => {
            log::warn!("[copy_back] 读图片 {} 失败,跳过: {}", fp, e.message);
            Err(format!(
                "图片文件 {} 读取失败: {}(磁盘图片可能已损坏/被清理)",
                fp, e.message
            ))
        }
    }
}

/// 从磁盘读图片 → ClipboardContent::Image。
fn read_image_content(
    images_dir: &std::path::Path,
    rel_path: &crate::clipboard::types::RelPath,
) -> Result<ClipboardContent, AppError> {
    use clipboard_rs::common::RustImage;
    let full = images_dir.join(rel_path.as_str());
    // 路径非 UTF-8 时显式报错(而非 unwrap_or("") 用空串兜底,误导排查)
    let path_str = full.to_str().ok_or_else(|| {
        AppError::internal(format!("图片路径含非 UTF-8 字符: {}", full.display()))
    })?;
    let img = clipboard_rs::RustImageData::from_path(path_str)
        .map_err(|e| AppError::internal(format!("从盘读图片失败 {}: {e}", full.display())))?;
    Ok(ClipboardContent::Image(img))
}

// ============================================================
// Tauri command 包装(接 State,薄转发)
// ============================================================

/// 查历史列表(分页)。`limit` 默认从设置读(用户配置的 max_items);`offset` 分页偏移。
#[tauri::command]
pub fn list_items(
    state: State<'_, crate::AppState>,
    limit: Option<i64>,
    offset: Option<i64>,
    kinds: Option<Vec<String>>,
) -> Result<ListPage, AppError> {
    let effective_limit = effective_list_limit(state.settings(), limit)?;
    // kinds: 空 Vec 或 None = 不过滤
    let kinds_ref = kinds.filter(|ks| !ks.is_empty());
    let conn = state.db()?;
    list_page_with_conn(
        &conn,
        effective_limit,
        offset.unwrap_or(0),
        state.images_dir(),
        kinds_ref.as_deref(),
    )
}

/// 删除单条(含图片引用计数)。
#[tauri::command]
pub fn delete_item(
    state: State<'_, crate::AppState>,
    id: i64,
) -> Result<(), AppError> {
    let conn = state.db()?;
    let skipped = delete_item_with_conn(&conn, id, state.images_dir())?;
    log::info!("[commands] 删除条目 {id},{} 行图片路径读不出跳过", skipped);
    Ok(())
}

/// 切换置顶状态(置顶/取消置顶)。返回切换后的新状态(true=已置顶)。
#[tauri::command]
pub fn toggle_pin(
    state: State<'_, crate::AppState>,
    id: i64,
) -> Result<bool, AppError> {
    let conn = state.db()?;
    items::toggle_pin(&conn, id)
}

/// 搜索剪贴板历史(分页)。中文/混合查询走 FTS5 + bigram;「汉字紧挨字母数字」的混排词查询(如「第3」)整词 FTS 之外再按原文 LIKE 兜底合并;纯 ASCII 查询走拼音直搜合并(FTS + 三路 LIKE)。
///
/// `kinds`:类型过滤(与 list_items 同一个口径;空 Vec 或 None = 不过滤)。
#[tauri::command]
pub fn search_items(
    state: State<'_, crate::AppState>,
    query: String,
    limit: Option<i64>,
    offset: Option<i64>,
    kinds: Option<Vec<String>>,
) -> Result<ListPage, AppError> {
    let conn = state.db()?;
    // kinds: 空 Vec 或 None = 不过滤
    let kinds_ref = kinds.filter(|ks| !ks.is_empty());
    search_page_with_conn(
        &conn,
        &query,
        limit.unwrap_or(DEFAULT_LIST_LIMIT),
        offset.unwrap_or(0),
        state.images_dir(),
        kinds_ref.as_deref(),
    )
}

/// 读条目完整文本(右侧预览面板用)。
///
/// title 截断在 1000 字符(TITLE_MAX_CHARS),超长条目以此命令取全文。
#[tauri::command]
pub fn get_item_text(
    state: State<'_, crate::AppState>,
    id: i64,
) -> Result<String, AppError> {
    let conn = state.db()?;
    get_item_text_with_conn(&conn, id)
}

/// 回填:读 DB 多格式 → set 原子写回剪贴板。
///
/// 三步流程,自身写入标志只包住「写剪贴板」一步:
/// 1. [`prepare_copy_back`]:读 DB + 组装待写入内容(还没碰剪贴板,不需要标志)
/// 2. [`with_self_write_flag`] + [`write_back`]:先置标志再 set 写回;写回失败把标志清回去,
///    防止用户下一次真实复制被误判成自身写入而漏捕获
/// 3. [`finish_copy_back`]:更新 last_copied_at(失败只记日志,不影响已成功的回填)
///
/// ⚠️ ClipboardContext 在写回时现造一个(短生命周期,用完即弃)。
/// 复制操作低频,每次回填新建 Context 无性能问题。
/// ⚠️ 自身写入标志:置位在写剪贴板之前,监听线程检测到剪贴板变化时消费此标志
/// (macOS 是定时轮询,Windows 是系统事件);只有写回这一步失败才会清标志,
/// 准备阶段的失败发生在置位之前,收尾阶段失败不影响标志。
#[tauri::command]
pub fn copy_back(
    state: State<'_, crate::AppState>,
    id: i64,
) -> Result<String, AppError> {
    let conn = state.db()?;
    // 准备阶段还没碰剪贴板,不需要自身写入标志
    let prepared = prepare_copy_back(&conn, id, state.images_dir())?;
    // 只有「写剪贴板」这一步在自身写入标志的保护内
    let title = with_self_write_flag(state.self_write_flag(), || write_back(prepared))?;
    log::info!("[copy_back] 条目 {id} 写回剪贴板成功");
    Ok(finish_copy_back(&conn, id, title))
}

/// 存储统计核心逻辑(接 &Connection,可单测;命令层只做转发)。
pub fn storage_stats_with_conn(conn: &Connection) -> Result<StorageStats, AppError> {
    let kind_map = items::count_by_kind(conn)?;
    let by_kind = items::storage_by_kind_from_map(&kind_map);
    // 总数 = 各分组的条数相加(链接 / Markdown 是带子类型的条目,也算在内;以后再加子类型也不会漏)
    let total: i64 = kind_map.values().copied().sum();
    let storage_bytes = cleanup::total_storage_bytes(conn)?;
    let pinned = items::count_pinned(conn)?;
    Ok(StorageStats {
        total,
        by_kind,
        storage_bytes,
        pinned,
    })
}

/// 存储统计(设置面板「存储」模块用)。
#[tauri::command]
pub fn get_storage_stats(state: State<'_, crate::AppState>) -> Result<StorageStats, AppError> {
    let conn = state.db()?;
    storage_stats_with_conn(&conn)
}

/// 清空所有历史(DB + 图片文件)。
///
/// 删完(事务提交成功后)发 `clipboard://removed`,前端把面板列表里的对应行剔掉
/// (ids 为空时事件层不发;`app` 由 Tauri 注入,前端 invoke 不用传)。
#[tauri::command]
pub fn clear_history(
    app: tauri::AppHandle,
    state: State<'_, crate::AppState>,
) -> Result<(), AppError> {
    let conn = state.db()?;
    let removed_ids = items::delete_all(&conn, state.images_dir())?;
    log::info!("[commands] 用户手动清空历史,删除 {} 条", removed_ids.len());
    crate::clipboard::events::emit_clipboard_removed(&app, &removed_ids);
    Ok(())
}

#[cfg(test)]
#[path = "clipboard_tests.rs"]
mod tests;
