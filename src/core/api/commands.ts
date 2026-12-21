/**
 * Tauri command 清单与封装 — 前端会用到的全部命令名集中在这里
 *
 * ⚠️ 两端镜像:COMMANDS ↔ Rust lib.rs 的 generate_handler! 清单
 *    (commands.test.ts 读 lib.rs 源码逐个对账;加命令必须两边一起加)。
 */
import { ShortcutStatusSchema } from '@core/types/models'
import type { ShortcutStatus } from '@core/types/models'

import { call } from './invoke'

/**
 * 前端会用到的全部 Tauri command 名(与 Rust lib.rs 的 generate_handler! 清单镜像)。
 * commands.test.ts 会读 lib.rs 源码逐个对账;加命令必须两边一起加。
 */
export const COMMANDS = [
  'ping', 'list_items', 'copy_back', 'delete_item', 'search_items', 'toggle_pin',
  'get_item_text', 'get_settings', 'update_settings', 'get_storage_stats', 'clear_history',
  'hide_window', 'get_shortcut_status',
] as const

export type CommandName = (typeof COMMANDS)[number]

/** 读全局快捷键的注册状态(面板右上角状态位用)。返回值经 Zod 校验。 */
export async function fetchShortcutStatus(): Promise<ShortcutStatus> {
  const raw = await call<unknown>('get_shortcut_status')
  return ShortcutStatusSchema.parse(raw)
}
