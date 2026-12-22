/**
 * useClipboardItems 单测 — 两条事件订阅(added / removed,注册失败自动重试)+ listenFailed 对外上报
 *
 * 覆盖(每条通道各自断言:注册次数、重试耗尽后不再重试、挂载期间不注销、卸载时恰好注销一次):
 * - 注册成功(默认):listenFailed / removedListenFailed 均为 false,added 事件让列表顶部多一条,
 *   removed 事件剔除对应行
 * - 第 1 次注册失败、重试成功:listenFailed 仍为 false(未耗尽不算失败),事件照常生效
 * - 3 次注册全部失败(added 通道):listenFailed 变 true,初次加载的数据不受影响,之后不再重试
 * - removed 通道注册全部失败:点亮它自己的 removedListenFailed(不影响 added 的 listenFailed),
 *   之后不再重试
 * - 卸载即注销:两条通道各自的注销函数被调恰好一次
 *
 * mock 策略照 useClipboardItems.test.ts:@core/api 的 call 按命令名返回数据;
 * @tauri-apps/api/event 的 listen 按**事件名**定向注入失败次数(不靠注册顺序)。
 * 注册顺序定死:先 added、后 removed。时间推进用 act +
 * vi.advanceTimersByTimeAsync(waiting-library 的 waitFor 不认 fake timers,不用它等时间)。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TAURI_EVENTS } from '@core/events'
import type { ClipboardItem } from '@core/types'

import { useClipboardItems } from './useClipboardItems'

const ADDED = TAURI_EVENTS.CLIPBOARD_ADDED
const REMOVED = TAURI_EVENTS.CLIPBOARD_REMOVED

const mockState = vi.hoisted(() => ({
  /** listen 调用顺序记录的事件名 */
  listenCalls: [] as string[],
  /** 按事件名记的 listen 调用次数(断言「重试耗尽后不再重试」按通道各自数) */
  listenCallCounts: {} as Record<string, number>,
  /** 按事件名存注册成功的回调(模拟 Tauri 按名分发) */
  listenCallbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** 按事件名定向注入「接下来该通道 N 次 listen 调用失败」(缺省 0 = 全部成功) */
  failTimesByEvent: {} as Record<string, number>,
  /** 置 true 后 listen 成功路径挂起不返回,直到调 releaseListen() 放行 */
  holdListen: false,
  /** 挂起中的 listen 的放行 resolver */
  holdResolvers: [] as Array<() => void>,
  /** mock 返回的注销函数被调用的总次数 */
  unlistenCallCount: 0,
  /** 按事件名记的注销函数被调次数(断言「卸载时恰好注销一次」按通道各自数) */
  unlistenCallCounts: {} as Record<string, number>,
  /** call mock:按命令名返回数据。数组自动包成 {items, total};函数按 args 求值 */
  callData: {} as Record<string, unknown>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    mockState.listenCalls.push(event)
    mockState.listenCallCounts[event] = (mockState.listenCallCounts[event] ?? 0) + 1
    if ((mockState.failTimesByEvent[event] ?? 0) > 0) {
      mockState.failTimesByEvent[event] -= 1
      throw new Error(`listen mock: ${event} 通道故障`)
    }
    mockState.listenCallbacks[event] = cb
    if (mockState.holdListen) {
      await new Promise<void>((resolve) => {
        mockState.holdResolvers.push(resolve)
      })
    }
    return () => {
      mockState.unlistenCallCount += 1
      mockState.unlistenCallCounts[event] = (mockState.unlistenCallCounts[event] ?? 0) + 1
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
  mockState.listenCallCounts = {}
  mockState.listenCallbacks = {}
  mockState.failTimesByEvent = {}
  mockState.holdListen = false
  mockState.holdResolvers = []
  mockState.unlistenCallCount = 0
  mockState.unlistenCallCounts = {}
  mockState.callData = {}
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  errorSpy.mockRestore()
  vi.useRealTimers()
})

describe('useClipboardItems — 两条事件订阅(注册失败自动重试)', () => {
  it('注册成功:两条通道都注册(先 added 后 removed),added 事件让列表顶部多一条', async () => {
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    // 注册顺序定死:先 added、后 removed
    expect(mockState.listenCalls).toEqual([ADDED, REMOVED])
    expect(result.current.listenFailed).toBe(false)
    expect(result.current.removedListenFailed).toBe(false)
    expect(result.current.items.map((it) => it.id)).toEqual([1])

    act(() => {
      emitTauriEvent(ADDED, makeItem(2, '新内容'))
    })
    expect(result.current.items.map((it) => it.id)).toEqual([2, 1]) // 新条目在顶部
    expect(result.current.total).toBe(2)
    expect(result.current.listenFailed).toBe(false)
  })

  it('removed 通道注册成功:removed 事件按 id 剔行、total 减下去', async () => {
    mockState.callData['list_items'] = { items: [makeItem(1, '甲'), makeItem(2, '乙')], total: 2 }
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    expect(mockState.listenCallbacks[REMOVED]).toBeTruthy()

    act(() => {
      emitTauriEvent(REMOVED, { ids: [1] })
    })
    expect(result.current.items.map((it) => it.id)).toEqual([2])
    expect(result.current.total).toBe(1)
  })

  it('added 第 1 次注册失败、1 秒后重试成功:listenFailed 仍为 false,事件照常更新列表', async () => {
    mockState.failTimesByEvent = { [ADDED]: 1 }
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    // added 首次失败(1 次);removed 通道不受影响,已注册成功(各通道各自数)
    expect(mockState.listenCallCounts[ADDED]).toBe(1)
    expect(mockState.listenCallCounts[REMOVED]).toBe(1)
    expect(mockState.listenCallbacks[REMOVED]).toBeTruthy()
    expect(result.current.listenFailed).toBe(false) // 重试尚未耗尽,不算失败

    await advance(1000) // 1 秒后 added 自动重试成功
    expect(mockState.listenCallCounts[ADDED]).toBe(2)
    expect(mockState.listenCallCounts[REMOVED]).toBe(1) // removed 通道不跟着重试
    expect(result.current.listenFailed).toBe(false)

    act(() => {
      emitTauriEvent(ADDED, makeItem(2, '新内容'))
    })
    expect(result.current.items.map((it) => it.id)).toEqual([2, 1]) // 恢复后事件照常生效
    expect(result.current.listenFailed).toBe(false)
  })

  it('added 3 次注册全部失败:listenFailed 变 true,初次加载的数据不受影响,之后不再重试', async () => {
    mockState.failTimesByEvent = { [ADDED]: 99 }
    mockState.callData['list_items'] = [makeItem(1, '唯一一条')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    expect(result.current.items.map((it) => it.id)).toEqual([1]) // 初次加载不受订阅失败影响

    await advance(1000) // 第一次重试(失败)
    await advance(3000) // 第二次重试(失败,耗尽)
    expect(mockState.listenCallCounts[ADDED]).toBe(3)
    await advance(0)
    expect(result.current.listenFailed).toBe(true)

    await advance(60_000)
    expect(mockState.listenCallCounts[ADDED]).toBe(3) // 耗尽后 added 不再自动重试
    expect(mockState.listenCallCounts[REMOVED]).toBe(1) // removed 通道首试即成功,不跟加重试
    expect(result.current.listenFailed).toBe(true)
    expect(result.current.items.map((it) => it.id)).toEqual([1]) // 已有数据还在
  })

  it('removed 通道 3 次注册全部失败:点亮 removedListenFailed、不点亮 listenFailed,之后不再重试,added 照常', async () => {
    mockState.failTimesByEvent = { [REMOVED]: 99 }
    mockState.callData['list_items'] = [makeItem(1, '唯一一条')]
    const { result } = renderHook(() => useClipboardItems())
    await advance(0)

    // added 首试即成功;removed 首次失败
    expect(mockState.listenCallCounts[ADDED]).toBe(1)
    expect(mockState.listenCallCounts[REMOVED]).toBe(1)
    expect(mockState.listenCallbacks[ADDED]).toBeTruthy()
    expect(result.current.removedListenFailed).toBe(false) // 重试尚未耗尽,不算失败

    await advance(1000) // 第一次重试(失败)
    await advance(3000) // 第二次重试(失败,耗尽)
    expect(mockState.listenCallCounts[REMOVED]).toBe(3)
    expect(mockState.listenCallbacks[REMOVED]).toBeUndefined()

    await advance(60_000)
    expect(mockState.listenCallCounts[REMOVED]).toBe(3) // 耗尽后 removed 不再自动重试

    // removed 通道失败点亮它自己的 removedListenFailed(界面据此并入「事件监听失败」提示),
    // **不**点亮 added 的 listenFailed(那是 added 通道的标志)
    expect(result.current.removedListenFailed).toBe(true)
    expect(result.current.listenFailed).toBe(false)
    expect(errorSpy).toHaveBeenCalledWith(
      '[useTauriEvent] 注册 clipboard://removed 监听失败(已重试):',
      expect.anything(),
    )

    // added 通道照常:事件照常更新列表
    act(() => {
      emitTauriEvent(ADDED, makeItem(2, '新内容'))
    })
    expect(result.current.items.map((it) => it.id)).toEqual([2, 1])
    expect(result.current.listenFailed).toBe(false)
  })

  it('卸载即注销:两条通道各自的注销函数在挂载期间不被调、卸载时恰好各一次', async () => {
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const { result, unmount } = renderHook(() => useClipboardItems())
    await advance(0)
    expect(mockState.listenCalls).toEqual([ADDED, REMOVED])
    expect(mockState.unlistenCallCount).toBe(0) // 挂载期间不注销(两条通道都没有)
    expect(result.current.listenFailed).toBe(false)

    unmount()
    await advance(0) // 让清理链里「拿到注销函数就注销」的微任务落地
    // 卸载即注销,每条通道恰好一次
    expect(mockState.unlistenCallCounts[ADDED]).toBe(1)
    expect(mockState.unlistenCallCounts[REMOVED]).toBe(1)
    expect(mockState.unlistenCallCount).toBe(2)
  })

  it('listen 尚未返回时卸载 → 两条通道的注销函数各被调恰好一次', async () => {
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    mockState.holdListen = true
    const { unmount } = renderHook(() => useClipboardItems())
    await advance(0)
    expect(mockState.listenCalls).toEqual([ADDED, REMOVED])
    expect(mockState.unlistenCallCount).toBe(0) // listen 尚未返回,无注销函数可调

    unmount() // 卸载发生在 listen 尚未返回时
    releaseListen()
    await advance(0) // 让注销函数返回与注销落地
    // 两条通道各自恰好一次,不因多条注销路径而翻倍
    expect(mockState.unlistenCallCounts[ADDED]).toBe(1)
    expect(mockState.unlistenCallCounts[REMOVED]).toBe(1)
    expect(mockState.unlistenCallCount).toBe(2)
  })

  it('added 重试等待期间卸载 → 停手:不再重试、listenFailed 保持 false、无未处理 rejection', async () => {
    mockState.failTimesByEvent = { [ADDED]: 1 }
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const unhandled: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const { result, unmount } = renderHook(() => useClipboardItems())
    await advance(0) // added 第 1 次注册失败落地,重试在等 1000ms;removed 已注册成功
    expect(mockState.listenCallCounts[ADDED]).toBe(1)
    expect(mockState.listenCallCounts[REMOVED]).toBe(1)
    expect(result.current.listenFailed).toBe(false) // 重试尚未耗尽,不算失败

    unmount() // 趁重试还在等,卸载组件
    await advance(1000)
    await advance(3000)
    expect(mockState.listenCallCounts[ADDED]).toBe(1) // 卸载后不再重试
    expect(result.current.listenFailed).toBe(false) // 放弃路径不算订阅失败
    expect(errorSpy).not.toHaveBeenCalled() // 放弃不产生任何错误日志
    // 已注册成功的 removed 通道在卸载时照常注销(恰好一次)
    expect(mockState.unlistenCallCounts[REMOVED]).toBe(1)

    await advance(0) // 再等一拍,确保可能迟到的 rejection 全部落地
    expect(unhandled).toEqual([])

    process.off('unhandledRejection', onUnhandledRejection)
  })

  it('removed 重试等待期间卸载 → 该通道停手:不再重试、无未处理 rejection,added 照常注销', async () => {
    mockState.failTimesByEvent = { [REMOVED]: 1 }
    mockState.callData['list_items'] = [makeItem(1, '旧内容')]
    const unhandled: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const { unmount } = renderHook(() => useClipboardItems())
    await advance(0) // removed 第 1 次注册失败落地,重试在等 1000ms;added 已注册成功
    expect(mockState.listenCallCounts[REMOVED]).toBe(1)
    expect(mockState.listenCallbacks[ADDED]).toBeTruthy()

    unmount() // 趁 removed 重试还在等,卸载组件
    await advance(1000)
    await advance(3000)
    expect(mockState.listenCallCounts[REMOVED]).toBe(1) // 卸载后不再重试
    expect(errorSpy).not.toHaveBeenCalled() // 放弃路径不产生任何错误日志
    // 已注册成功的 added 通道在卸载时照常注销(恰好一次);removed 未注册成功,无注销函数可调
    expect(mockState.unlistenCallCounts[ADDED]).toBe(1)
    expect(mockState.unlistenCallCounts[REMOVED]).toBeUndefined()

    await advance(0) // 再等一拍,确保可能迟到的 rejection 全部落地
    expect(unhandled).toEqual([])

    process.off('unhandledRejection', onUnhandledRejection)
  })
})
