//! 剪贴板「条目已删除」事件 — 后端删完条目后通知前端把对应行剔掉
//!
//! 谁发(三个入口,都是事务提交成功之后才发;失败/回滚不发):
//! - 捕获后自动清理:`clipboard/handler.rs` 的 `on_clipboard_change`(`run_cleanup` 成功后)
//! - 改上限后清理:`commands/settings.rs` 的 `update_settings` 命令(`cleanup_after_settings_update` 返回 `Some(ids)` 时)
//! - 清空历史:`commands/clipboard.rs` 的 `clear_history`(`delete_all` 成功后)
//!
//! 单条删除(`delete_item`)**不发**:面板在调用成功后已在本地移除该行并减过总数,
//! 再发一次事件前端会重复剔除。
//!
//! payload:`{ "ids": [整数 id] }`;ids 为空不发(见 [`removed_payload`])。
//! ⚠️ ids 顺序不保证:清理路径按删除顺序(有测试钉着),清空历史路径是
//! `SELECT id FROM clipboard_items` 的库返回顺序(没有 ORDER BY:没有消费方依赖顺序,所以不加);
//! 消费方按 id 集合处理,不得依赖顺序。
//!
//! ⚠️ 跨语言契约(两端镜像):事件名与前端 `src/core/events/index.ts` 的
//! `TAURI_EVENTS.CLIPBOARD_REMOVED` 必须同名——`src/core/events/index.test.ts`
//! 有镜像锁,本文件在其读取范围内,改任一端必须同一轮同步另一端。

use tauri::{AppHandle, Emitter};

/// 前端监听的事件名(条目被自动清理/改上限清理/清空历史删除后,推送被删 id 列表)。
pub const CLIPBOARD_REMOVED_EVENT: &str = "clipboard://removed";

/// [`CLIPBOARD_REMOVED_EVENT`] 的 payload(serde 序列化为 `{ "ids": [...] }`)。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ClipboardRemovedPayload {
    /// 被删除条目的 id。顺序不保证:清理路径按删除顺序,清空历史路径是
    /// `SELECT id FROM clipboard_items` 的库返回顺序(没有 ORDER BY);
    /// 消费方按 id 集合处理,不得依赖顺序。
    pub ids: Vec<i64>,
}

/// 组装 removed 事件的 payload(纯函数,可单测)。
///
/// 业务契约:ids 为空 → `None`(空事件没有信息量,不发);非空 → `Some(payload)`。
pub fn removed_payload(ids: &[i64]) -> Option<ClipboardRemovedPayload> {
    if ids.is_empty() {
        return None;
    }
    Some(ClipboardRemovedPayload {
        ids: ids.to_vec(),
    })
}

/// 发送 [`CLIPBOARD_REMOVED_EVENT`]。
///
/// ids 为空不发(空列表在三个入口都可能出现:清理跑了但没删任何条目);
/// 发送失败只记 warn、不向上抛——删除已经落库成功,通知失败不能让调用方把
/// 成功的删除当失败处理(与 handler.rs emit added 失败只记 warn 同一口径)。
pub fn emit_clipboard_removed(app: &AppHandle, ids: &[i64]) {
    let Some(payload) = removed_payload(ids) else {
        return;
    };
    if let Err(e) = app.emit(CLIPBOARD_REMOVED_EVENT, &payload) {
        log::warn!(
            "[clipboard] emit {CLIPBOARD_REMOVED_EVENT} 失败: {} 条, {e}",
            payload.ids.len()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ===== removed_payload 测试(空不发 / 非空带全 id)=====

    #[test]
    fn removed_payload_empty_slice_is_none() {
        // 空 ids 不发:三个入口都可能「清理跑了但没删任何条目」
        assert_eq!(removed_payload(&[]), None);
    }

    #[test]
    fn removed_payload_nonempty_carries_ids_in_order() {
        // 非空:payload 按调用方给的删除顺序带全 id
        let payload = removed_payload(&[7, 3, 9]).expect("非空应返回 Some");
        assert_eq!(payload.ids, vec![7, 3, 9]);
    }

    #[test]
    fn removed_payload_single_id_is_some() {
        let payload = removed_payload(&[42]).expect("单 id 非空应返回 Some");
        assert_eq!(payload.ids, vec![42]);
    }

    // ===== payload 序列化形状测试(前端 Zod 校验对齐 { ids: number[] })=====

    #[test]
    fn payload_serializes_to_ids_field() {
        let payload = removed_payload(&[1, 2]).expect("非空应返回 Some");
        let json = serde_json::to_value(&payload).expect("payload 应可序列化");
        assert_eq!(json, serde_json::json!({ "ids": [1, 2] }));
    }
}
