/**
 * 右上角状态位纯展示组件 — 按呈现 kind 渲染对应的长相与文案。
 *
 * 管什么:六种 kind 的视觉呈现(点/文字/按钮),不含任何状态计算。
 * 为什么单独放:纯展示无状态,呈现改动不碰容器逻辑。
 */

import type { StatusIndicator } from './status'

/** 右上角状态位(纯展示):六种 kind 的长相各写一支,文案统一取 status.label。 */
export function StatusIndicatorView({
  status,
  onOpenSettings,
}: {
  status: StatusIndicator
  onOpenSettings: () => void
}) {
  switch (status.kind) {
    case 'ready':
      return (
        <span
          className="h-[7px] w-[7px] rounded-full"
          style={{
            backgroundColor: 'hsl(var(--status-ready))',
            boxShadow: '0 0 6px hsl(var(--status-ready) / 0.6)',
          }}
          title={status.label}
        />
      )
    case 'checking':
      return <span className="text-[10px] text-text-tertiary">{status.label}</span>
    case 'timeout':
      return (
        <span
          className="h-[7px] w-[7px] rounded-full bg-destructive"
          title={status.label}
        />
      )
    case 'stopped':
      /* 监听已停止 —— 红点(与连接超时同款)+ 一行红字提示 */
      return (
        <>
          <span
            className="h-[7px] w-[7px] rounded-full bg-destructive"
            title={status.label}
          />
          <span
            className="text-[10px] text-destructive"
            role="status"
            title={status.label}
          >
            {status.label}
          </span>
        </>
      )
    case 'shortcut':
      /* 快捷键没注册成功 —— 琥珀点(与列表图钉同一个金色)+ 一行同色文字;整块可点,直达设置页 */
      return (
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex items-center gap-1.5"
          title={status.label}
        >
          <span
            className="h-[7px] w-[7px] rounded-full"
            style={{ backgroundColor: 'var(--badge-gold)' }}
          />
          <span
            className="whitespace-nowrap text-[10px]"
            role="status"
            style={{ color: 'var(--badge-gold)' }}
          >
            {status.label}
          </span>
        </button>
      )
    case 'events':
      /* 事件监听注册失败 —— 琥珀点 + 一行同色文字(与快捷键提示同一个金色);
         与快捷键提示的区别:这块只是提示不是按钮,不可点(重启应用才能恢复,设置页解决不了) */
      return (
        <>
          <span
            className="h-[7px] w-[7px] rounded-full"
            style={{ backgroundColor: 'var(--badge-gold)' }}
            title={status.label}
          />
          <span
            className="whitespace-nowrap text-[10px]"
            role="status"
            style={{ color: 'var(--badge-gold)' }}
            title={status.label}
          >
            {status.label}
          </span>
        </>
      )
  }
}
