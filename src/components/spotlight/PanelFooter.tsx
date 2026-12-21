/**
 * 底栏 — 快捷键提示(左)与版本号(右);有操作错误时左侧整块换成错误文案。
 *
 * 管什么:底栏展示;错误文案经 props 注入,版本号取自全局常量。
 * 为什么单独放:纯展示无状态,文案改动不碰容器编排。
 */
import { APP_VERSION } from '@core/constants'

export function PanelFooter({ actionError }: { actionError: string | null }) {
  return (
    <div className="flex select-none items-center justify-between border-t border-divider px-3.5 py-1.5 text-[10px]">
      {/* 底栏:快捷键提示(左) + 版本号(右) / 操作错误 —— 顶部半透明分隔线 */}
      {actionError ? (
        <span className="text-destructive">{actionError}</span>
      ) : (
        <span className="text-text-tertiary">
          <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">↑↓</kbd>
          {' '}导航{' · '}
          <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">⏎</kbd>
          <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">双击</kbd>
          {' '}回填{' · '}
          <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">⌫</kbd>
          {' '}删除{' · '}
          <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">P</kbd>
          {' '}置顶{' · '}
          <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">/</kbd>
          {' '}搜索
        </span>
      )}
      <kbd className="shrink-0 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px]" style={{ color: 'var(--badge-gold)' }}>v{APP_VERSION}</kbd>
    </div>
  )
}
