/**
 * SpotlightPanel 状态位测试(WP-4b 前端轮)— 「监听已停止」的显示逻辑
 *
 * 两块覆盖:
 * - 纯函数 statusIndicator(P1–P6):watcherStopped 优先于一切探活状态;
 *   探活三种状态的文案沿用现状(后端就绪 / 连接中… / 连接超时)
 * - 集成(I1):真实组件 + 假后端;收到 clipboard://watcher-stopped 事件后
 *   顶栏出现「监听已停止，请重启应用」红字(role=status 可定位)
 *
 * 策略同其它 SpotlightPanel 测试文件:假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit;
 * @tauri-apps/api/event 的 mock 在本文件里自己写一份按事件名存的
 * (套件里那个单槽 mock 是给别的文件用的,不动套件)。
 */
import { fakeBackend, renderLoadedPanel, resetFakeBackend } from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen } from '@testing-library/react'

import { WATCHER_STOPPED_LABEL, statusIndicator } from '@components/SpotlightPanel'

// WP-4b:按事件名存回调的 event mock(本文件私有;hook 现注册 added + watcher-stopped 两个监听)
const statusMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    statusMock.callbacks[event] = cb
    return () => {
      delete statusMock.callbacks[event]
    }
  }),
}))

// 保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call(照 selection 文件写法)
vi.mock('@core/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => fakeBackend.handle(cmd, args),
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照其它 SpotlightPanel 测试文件)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(() => {
  resetFakeBackend()
  statusMock.callbacks = {}
})

/** 手动触发某事件名的后端 emit(payload 与 Rust emit 对齐:watcher-stopped 为原因字符串) */
function emitTauriEvent(name: string, payload: unknown): void {
  const cb = statusMock.callbacks[name]
  if (!cb) throw new Error(`emitTauriEvent: 事件 ${name} 尚未注册监听`)
  cb({ payload })
}

const STOP_REASON = 'watcher exited unexpectedly'

// ============================================================
// 纯函数 statusIndicator(可单测)
// ============================================================

describe('statusIndicator(WP-4b 纯函数)', () => {
  it('P1:(ready, false) → ready /「后端就绪」', () => {
    expect(statusIndicator('ready', false)).toEqual({ kind: 'ready', label: '后端就绪' })
  })

  it('P2:(checking, false) → checking /「连接中…」', () => {
    expect(statusIndicator('checking', false)).toEqual({ kind: 'checking', label: '连接中…' })
  })

  it('P3:(timeout, false) → timeout /「连接超时」', () => {
    expect(statusIndicator('timeout', false)).toEqual({ kind: 'timeout', label: '连接超时' })
  })

  it('P4:(ready, true) → stopped / 文案常量(watcherStopped 优先于 ready)', () => {
    expect(statusIndicator('ready', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('P5:(checking, true) → stopped / 文案常量(watcherStopped 优先于 checking)', () => {
    expect(statusIndicator('checking', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('P6:(timeout, true) → stopped / 文案常量(watcherStopped 优先于 timeout)', () => {
    expect(statusIndicator('timeout', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('文案常量值一字不差(界面与测试共用这一份文案)', () => {
    expect(WATCHER_STOPPED_LABEL).toBe('监听已停止，请重启应用')
  })
})

// ============================================================
// 集成:真实组件收到 watcher-stopped 事件后顶栏显示
// ============================================================

describe('SpotlightPanel 监听已停止显示(WP-4b 集成)', () => {
  it('I1:探活就绪的顶栏先没有停止文案;收到 watcher-stopped 事件后出现红字且 role=status 可定位', async () => {
    await renderLoadedPanel()

    // 对照:探活就绪(ready)时顶栏没有停止文案
    expect(screen.queryByText(WATCHER_STOPPED_LABEL)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()

    act(() => {
      emitTauriEvent('clipboard://watcher-stopped', STOP_REASON)
    })

    const statusEl = screen.getByRole('status')
    expect(statusEl.textContent).toBe(WATCHER_STOPPED_LABEL)
    expect(screen.getByText(WATCHER_STOPPED_LABEL)).toBeInTheDocument()
  })
})
