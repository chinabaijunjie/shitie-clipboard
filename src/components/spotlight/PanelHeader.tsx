/**
 * 顶栏 — 标题、设置按钮与右上角状态位。
 *
 * 管什么:窗口拖动区顶栏的展示;设置点击与状态位都经 props 注入。
 * 为什么单独放:纯展示无状态,顶栏改动不碰容器编排。
 */
import { Settings } from 'lucide-react'

import { StatusIndicatorView } from './StatusIndicatorView'
import type { StatusIndicator } from './status'

export function PanelHeader({ status, onOpenSettings }: { status: StatusIndicator; onOpenSettings: () => void }) {
  return (
    <div
      data-tauri-drag-region
      className="flex items-center justify-between px-3.5 py-2.5 select-none"
    >
      {/* 顶栏:标题 + 设置 + 状态
          - data-tauri-drag-region 支持拖动窗口(整条顶栏可拖)
          - select-none 防止文字被选中
          - Windows 失焦问题在 Rust 端 handle_window_event 用 50ms 去抖解决 */}
      <span
        data-tauri-drag-region
        className="text-xs font-semibold tracking-tightish select-none text-foreground"
      >
        拾贴
      </span>
      <div className="flex items-center gap-1.5">
        <button
          onClick={onOpenSettings}
          className="flex h-5 w-5 items-center justify-center rounded-card-small text-text-secondary transition-colors duration-fast ease-out-strong hover:bg-hover hover:text-foreground"
          title="设置"
          aria-label="设置"
        >
          <Settings className="h-3.5 w-3.5" aria-hidden />
        </button>
        <StatusIndicatorView status={status} onOpenSettings={onOpenSettings} />
      </div>
    </div>
  )
}
