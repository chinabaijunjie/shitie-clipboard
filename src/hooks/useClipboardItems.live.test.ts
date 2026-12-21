/**
 * useClipboardItems 单测 — added 事件订阅(注册失败自动重试)+ listenFailed 对外上报
 *
 * 覆盖:
 * - 注册成功(默认):listenFailed 为 false,added 事件让列表顶部多一条
 * - 第 1 次注册失败、重试成功:listenFailed 仍为 false(未耗尽不算失败),事件照常更新列表
 * - 3 次注册全部失败:listenFailed 变 true,初次加载的数据不受影响,之后不再重试
 *
 * mock 策略照 useClipboardItems.test.ts:@core/api 的 call 按命令名返回数据;
 * @tauri-apps/api/event 的 listen 可控「失败几次」。时间推进用 act +
 * vi.advanceTimersByTimeAsync(waiting-library 的 waitFor 不认 fake timers,不用它等时间)。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TAURI_EVENTS } from '@core/events'
import type { ClipboardItem } from '@core/types'

import { useClipboardItems } from './useClipboardItems'

const mockState = vi.hoisted(() => ({
  /** listen 调用顺序记录的事件名 */
  listenCalls: [] as string[],
  /** 按事件名存注册成功的回调(模拟 Tauri 按名分发) */
  listenCallbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** 接下来 N 次 listen 调用失败(0 = 全部成功) */
  failCount: 0,
  /** 置 true 后 listen 成功路径挂起不返回,直到调 releaseListen() 放行 */
  holdListen: false,
  /** 挂起中的 listen 的放行 resolver */
  holdResolvers: [] as Array<() => void>,
  /** mock 返回的注销函数被调用的次数 */
  unlistenCallCount: 0,
  /** call mock:按命令名返回数据。数组自动包成 {items, total};函数按 args 求值 */
  callData: {} as Record<string, unknown>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    mockState.listenCalls.push(event)
    if (mockState.failCount > 0) {
      mockState.failCount -= 1
      throw new Error('listen mock: 通道故障')
    }
    mockState.listenCallbacks[event] = cb
    if (mockState.holdListen) {
      await new Promise<void>((resolve) => {
        mockState.holdResolvers.push(resolve)
      })
    }
    return () => {
      mockState.unlistenCallCount += 1
      delete mockState.listenCallbacks[event]
    }
  }),
}))

vi.mock('@core/api', () => ({
  call: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const data = mockState.callData[cmd]
    const resolved = typeof data === 'function' ? (data as (a: unknown) => unknown)(args) : data
    if (resolved === undefined) return { items: [], total: 0 }
    return Array.isArray(resolved) ? { items: resolved, total: resolved.length } : resolved
  }),
}))

function makeItem(id: number, title: string, extra?: Partial<ClipboardItem>): ClipboardItem {
  return {
    id,
    firstCopiedAt: 1000,
    lastCopiedAt: 1000,
    copyCount: 1,
    title,
    contentKind: 'text',
    pinned: false,
    ...extra,
  }
}

/** 手动触发某事件名的后端 emit;事件尚未注册成功监听时抛错(快速失败) */
function emitTauriEvent(name: string, payload: unknown): void {
  const cb = mockState.listenCallbacks[name]
  if (!cb) throw new Error(`emitTauriEvent: 事件 ${name} 尚未注册监听`)
  cb({ payload })
}

/** 推进 fake timers 并落地微任务(React 状态更新包在 act 里) */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

/** 放行所有挂起中的 listen(注册完成、注销函数可用) */
function releaseListen(): void {
  mockState.holdListen = false
  for (const resolve of mockState.holdResolvers) resolve()
  mockState.holdResolvers = []
}

let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  mockState.listenCalls = []
  mockState.listenCallbacks = {}
  mockState.failCount = 0
  mockState.holdListen = false
  mockState.holdResolvers = []
  mockState.unlistenCallCount = 0
  mockState.callData = {}
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  errorSpy.mockRestore()
  vi.useRealTimers()
})

describe('useClipboardItems — added 事件订阅(注册失败自动重试)', () => {
  it('注册成功:listenFailed 为 false,added 事件让列表顶部多一条', async () => {
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    expect(result.current.listenFailed).toBe(false)
    expect(result.current.items.map((it) => it.id)).toEqual([1])

    act(() => {
      emitTauriEvent(TAURI_EVENTS.CLIPBOARD_ADDED, makeItem(2, '新内容'))
    })
    expect(result.current.items.map((it) => it.id)).toEqual([2, 1]) // 新条目在顶部
    expect(result.current.total).toBe(2)
    expect(result.current.listenFailed).toBe(false)
  })

  it('第 1 次注册失败、1 秒后重试成功:listenFailed 仍为 false,事件照常更新列表', async () => {
    mockState.failCount = 1
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    expect(mockState.listenCalls).toHaveLength(1)
    expect(result.current.listenFailed).toBe(false) // 重试尚未耗尽,不算失败

    await advance(1000) // 1 秒后自动重试成功
    expect(mockState.listenCalls).toHaveLength(2)
    expect(result.current.listenFailed).toBe(false)

    act(() => {
      emitTauriEvent(TAURI_EVENTS.CLIPBOARD_ADDED, makeItem(2, '新内容'))
    })
    expect(result.current.items.map((it) => it.id)).toEqual([2, 1]) // 恢复后事件照常生效
    expect(result.current.listenFailed).toBe(false)
  })

  it('3 次注册全部失败:listenFailed 变 true,初次加载的数据不受影响,之后不再重试', async () => {
    mockState.failCount = 99
    mockState.callData['list_items'] = [makeItem(1, '唯一一条')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    expect(result.current.items.map((it) => it.id)).toEqual([1]) // 初次加载不受订阅失败影响

    await advance(1000) // 第一次重试(失败)
    await advance(3000) // 第二次重试(失败,耗尽)
    expect(mockState.listenCalls).toHaveLength(3)
    await advance(0)
    expect(result.current.listenFailed).toBe(true)

    await advance(60_000)
    expect(mockState.listenCalls).toHaveLength(3) // 耗尽后不再自动重试
    expect(result.current.listenFailed).toBe(true)
    expect(result.current.items.map((it) => it.id)).toEqual([1]) // 已有数据还在
  })

  it('卸载即注销:注册成功后卸载组件,mock 的注销函数被调恰好一次', async () => {
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const { result, unmount } = renderHook(() => useClipboardItems())
    await advance(0)
    expect(mockState.listenCalls).toEqual([TAURI_EVENTS.CLIPBOARD_ADDED])
    expect(mockState.unlistenCallCount).toBe(0) // 挂载期间不注销
    expect(result.current.listenFailed).toBe(false)

    unmount()
    await advance(0) // 让清理链里「拿到注销函数就注销」的微任务落地
    expect(mockState.unlistenCallCount).toBe(1) // 卸载即注销,恰好一次
  })

  it('listen 尚未返回时卸载 → 返回后注销函数被调恰好一次', async () => {
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    mockState.holdListen = true
    const { unmount } = renderHook(() => useClipboardItems())
    await advance(0)
    expect(mockState.listenCalls).toEqual([TAURI_EVENTS.CLIPBOARD_ADDED])
    expect(mockState.unlistenCallCount).toBe(0) // listen 尚未返回,无注销函数可调

    unmount() // 卸载发生在 listen 尚未返回时
    releaseListen()
    await advance(0) // 让注销函数返回与注销落地
    expect(mockState.unlistenCallCount).toBe(1) // 恰好一次,不因多条注销路径而翻倍
  })

  it('重试等待期间卸载 → 停手:不再重试、listenFailed 保持 false、无未处理 rejection', async () => {
    mockState.failCount = 1
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const unhandled: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const { result, unmount } = renderHook(() => useClipboardItems())
    await advance(0) // 第 1 次注册失败落地,重试在等 1000ms
    expect(mockState.listenCalls).toHaveLength(1)
    expect(result.current.listenFailed).toBe(false) // 重试尚未耗尽,不算失败

    unmount() // 趁重试还在等,卸载组件
    await advance(1000)
    await advance(3000)
    expect(mockState.listenCalls).toHaveLength(1) // 卸载后不再重试
    expect(result.current.listenFailed).toBe(false) // 放弃路径不算订阅失败
    expect(errorSpy).not.toHaveBeenCalled() // 放弃不产生任何错误日志

    await advance(0) // 再等一拍,确保可能迟到的 rejection 全部落地
    expect(unhandled).toEqual([])

    process.off('unhandledRejection', onUnhandledRejection)
  })
})
