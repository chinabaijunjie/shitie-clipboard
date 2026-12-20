/**
 * useWatcherStopped 单测 — 剪贴板监听线程停止状态(应用级闩锁)
 *
 * 覆盖(W1–W6):
 * - W1 未收到事件时为 false
 * - W2 收到 Tauri 事件 → true;且 listen 注册的事件名恰为 TAURI_EVENTS.WATCHER_STOPPED
 * - W3 置位后卸载再挂载仍为 true(闩锁不随组件卸载丢失,不发第二次事件)
 * - W4 组件未挂载期间到达的事件不丢(用户停在设置页时监听停止的核心场景)
 * - W5 listen 只注册一次(两个组件同时挂载、反复挂载卸载,幂等)
 * - W6 注册失败不抛未处理异常,下一次挂载重试后事件可正常生效
 *
 * mock 策略:@tauri-apps/api/event 按事件名存回调,
 * 照 src/components/SpotlightPanel.status.test.tsx 的 statusMock / emitTauriEvent 写法。
 * @testing-library/react v16 自带 renderHook,直接用(不必手写探针组件)。
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TAURI_EVENTS } from '@core/events'
import {
  __resetWatcherStoppedForTest,
  isWatcherStopped,
  useWatcherStopped,
} from './useWatcherStopped'

const listenMock = vi.hoisted(() => ({
  /** 按事件名存回调(模拟 Tauri 的按名分发) */
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  callCount: 0,
  /** 置 true 后下一次 listen 调用 reject 一次并自行清零(W6 用) */
  failNext: false,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    listenMock.callCount += 1
    if (listenMock.failNext) {
      listenMock.failNext = false
      throw new Error('listen mock: 通道故障')
    }
    listenMock.callbacks[event] = cb
    return () => {
      delete listenMock.callbacks[event]
    }
  }),
}))

/** 手动触发某事件名的后端 emit(payload 与 Rust emit 对齐:watcher-stopped 为原因字符串) */
function emitTauriEvent(name: string, payload: unknown): void {
  const cb = listenMock.callbacks[name]
  if (!cb) throw new Error(`emitTauriEvent: 事件 ${name} 尚未注册监听`)
  cb({ payload })
}

const STOP_REASON = 'watcher exited unexpectedly'

beforeEach(() => {
  // 闩锁与注册标记是模块级,用例之间必须复位,否则前一个用例的置位会污染后一个
  __resetWatcherStoppedForTest()
  listenMock.callbacks = {}
  listenMock.callCount = 0
  listenMock.failNext = false
})

describe('useWatcherStopped(应用级闩锁)', () => {
  it('W1:未收到 watcher-stopped 事件时,hook 与 isWatcherStopped 都为 false', () => {
    expect(isWatcherStopped()).toBe(false)

    const { result, unmount } = renderHook(() => useWatcherStopped())
    expect(result.current).toBe(false)
    unmount()
  })

  it('W2:挂载后收到 clipboard://watcher-stopped 事件 → true;listen 注册的事件名恰为 TAURI_EVENTS.WATCHER_STOPPED', async () => {
    const { result, unmount } = renderHook(() => useWatcherStopped())
    // effect 里的注册是异步 listen;空 act 等微任务落地后再断言注册状态
    await act(async () => {})

    expect(listenMock.callCount).toBe(1)
    expect(Object.keys(listenMock.callbacks)).toEqual([TAURI_EVENTS.WATCHER_STOPPED])
    expect(result.current).toBe(false)

    act(() => {
      emitTauriEvent(TAURI_EVENTS.WATCHER_STOPPED, STOP_REASON)
    })

    expect(result.current).toBe(true)
    expect(isWatcherStopped()).toBe(true)
    unmount()
  })

  it('W3:收到事件置位后卸载再挂载,仍是 true(不依赖第二次事件)', async () => {
    const first = renderHook(() => useWatcherStopped())
    await act(async () => {})
    act(() => {
      emitTauriEvent(TAURI_EVENTS.WATCHER_STOPPED, STOP_REASON)
    })
    expect(first.result.current).toBe(true)
    first.unmount()

    const second = renderHook(() => useWatcherStopped())
    expect(second.result.current).toBe(true)
    second.unmount()
  })

  it('W4:组件未挂载期间到达的事件不丢——挂载过一次后卸载,发事件,重新挂载直接读到 true(用户停在设置页场景)', async () => {
    const first = renderHook(() => useWatcherStopped())
    await act(async () => {}) // 此刻监听已注册
    first.unmount()

    // 面板不在场(停在设置页)时后端发出事件:Tauri 事件即发即弃,但闩锁已在模块级落位
    act(() => {
      emitTauriEvent(TAURI_EVENTS.WATCHER_STOPPED, STOP_REASON)
    })
    expect(isWatcherStopped()).toBe(true)

    // 回到主面板:重新挂载,初值即读到 true,不再依赖第二次事件
    const second = renderHook(() => useWatcherStopped())
    expect(second.result.current).toBe(true)
    second.unmount()
  })

  it('W5:listen 只注册一次——两个组件同时挂载、反复挂载卸载,调用次数恒为 1', async () => {
    const a = renderHook(() => useWatcherStopped())
    const b = renderHook(() => useWatcherStopped())
    await act(async () => {})
    expect(listenMock.callCount).toBe(1)

    a.unmount()
    b.unmount()
    const c = renderHook(() => useWatcherStopped())
    await act(async () => {})
    expect(listenMock.callCount).toBe(1)
    c.unmount()
  })

  it('W6:注册失败不抛未处理异常(只记日志),下一次挂载重试后事件可正常生效', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    listenMock.failNext = true

    const first = renderHook(() => useWatcherStopped())
    await act(async () => {}) // 让失败的 listen 落地
    expect(listenMock.callCount).toBe(1)
    expect(Object.keys(listenMock.callbacks)).toEqual([]) // 未注册成功
    expect(first.result.current).toBe(false)
    expect(errorSpy).toHaveBeenCalledTimes(1) // 失败被 catch 并记日志(证明 rejection 被处理)
    first.unmount()
    errorSpy.mockRestore()

    // 下一次挂载:重试注册成功,事件能正常置位
    const second = renderHook(() => useWatcherStopped())
    await act(async () => {})
    expect(listenMock.callCount).toBe(2)
    expect(Object.keys(listenMock.callbacks)).toEqual([TAURI_EVENTS.WATCHER_STOPPED])

    act(() => {
      emitTauriEvent(TAURI_EVENTS.WATCHER_STOPPED, STOP_REASON)
    })
    expect(second.result.current).toBe(true)
    second.unmount()
  })
})
