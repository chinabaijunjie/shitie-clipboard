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
//!
//! 按主题分成子模块:write(写入)/ query(查询)/ delete(删除)/ pin(置顶)/ stats(统计)。
//! 对外路径仍是 `crate::storage::items::…`(下方统一重导出)。

/// 当前 unix epoch 毫秒。
pub(crate) fn now_epoch_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

mod write;
mod query;
mod delete;
mod pin;
mod stats;

pub use write::{FormatInput, insert_or_update_multi, UTI_PLAIN_TEXT};
pub use query::{count, FormatRow, get_formats, get_item, list};
// 这四个名字的重导出只有测试在用,所以只在测试构建下导出。
// insert_or_update / get_text 在非测试构建下没有调用方,由定义上的 #[allow(dead_code)] 兜住;
// dedup_key / DedupKey 在 write.rs 的写入路径里照常使用,不受这里影响。
#[cfg(test)]
pub use write::{dedup_key, DedupKey, insert_or_update};
#[cfg(test)]
pub use query::get_text;
pub use delete::{delete, delete_all};
pub use pin::{count_pinned, toggle_pin};
pub use stats::{count_by_kind, storage_by_kind_from_map};
pub(crate) use query::{fill_file_url, fill_image_fields, kind_where, row_to_item};

// delete_with_stats / format_row_size 是内部函数,子模块里放宽为 pub(super),
// 供外挂测试(items_delete_tests.rs / items_size_tests.rs)经 `use super::*` 使用,只在测试构建下引入
#[cfg(test)]
use delete::delete_with_stats;
#[cfg(test)]
use write::format_row_size;

// 三份测试文件经 `use super::*` 取用的外部项,只在测试构建下引入
#[cfg(test)]
use rusqlite::{params, Connection};
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use crate::models::ContentKind;

// 三份测试放在 storage/ 下,从目录模块里往上一级找
#[cfg(test)]
#[path = "../items_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "../items_size_tests.rs"]
mod size_tests;
#[cfg(test)]
#[path = "../items_delete_tests.rs"]
mod delete_tests;
