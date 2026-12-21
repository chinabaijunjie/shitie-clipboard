/**
 * useTauriEvent 单测 — Tauri 事件订阅公共入口(注册失败自动重试)
 *
 * 覆盖:
 * - subscribeTauriEvent:注册成功只调一次 listen / 第 1 次失败 1000ms 后重试 /
 *   前两次失败按 1000ms、3000ms 各重试一次 / 三次全失败 reject 原始错误且不再第 4 次 /
 *   等待重试期间被取消 → 返回可调用的空操作 / delaysMs 空数组 = 不重试直接 reject
 * - useTauriEvent:挂载即订阅、卸载即注销 / 重渲染换 handler 引用不重新订阅且回调取最新 /
 *   StrictMode 双挂载不泄漏(先回来的注销函数立即被调)/ 重试耗尽回调 onFailed 并记日志 /
 *   卸载后停手:不重试、不回调 onFailed、无未处理 rejection
 *
 * mock 策略:@tauri-apps/api/event 的 listen 可控「失败几次后成功」,
 * 每次成功注册返回一个可区分(自增编号)的注销函数。
 * 时间推进统一用 act + vi.advanceTimersByTimeAsync(testing-library 的 waitFor
 * 不认 fake timers,不用它等时间)。
 */
import { StrictMode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { subscribeTauriEvent, useTauriEvent } from './useTauriEvent'

const listenMock = vi.hoisted(() => ({
  /** listen 调用顺序记录的事件名 */
  calls: [] as string[],
  /** 按事件名存最后一次注册成功的回调(模拟 Tauri 按名分发) */
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** 接下来 N 次 listen 调用失败(0 = 全部成功) */
  failCount: 0,
  /** 置 true 后 listen 成功路径挂起不返回,直到调 releaseListen() 放行 */
  holdListen: false,
  /** 挂起中的 listen 的放行 resolver */
  holdResolvers: [] as Array<() => void>,
  /** 最近一次失败抛出的错误(用于断言「reject 原始错误」) */
  lastError: null as unknown,
  /** 成功注册的自增编号(区分每次返回的注销函数) */
  nextId: 0,
  /** 已被调用过的注销函数编号(按调用顺序) */
  unlistenInvokedIds: [] as number[],
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    listenMock.calls.push(event)
    if (listenMock.failCount > 0) {
      listenMock.failCount -= 1
      const error = new Error('listen mock: 通道故障')
      listenMock.lastError = error
      throw error
    }
    const id = listenMock.nextId
    listenMock.nextId += 1
    listenMock.callbacks[event] = cb
    if (listenMock.holdListen) {
      await new Promise<void>((resolve) => {
        listenMock.holdResolvers.push(resolve)
      })
    }
    return () => {
      listenMock.unlistenInvokedIds.push(id)
    }
  }),
}))

/** 手动触发某事件名的后端 emit;事件尚未注册成功监听时抛错(快速失败,防「忘了注册」逃过测试) */
function emitTauriEvent(name: string, payload: unknown): void {
  const cb = listenMock.callbacks[name]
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
  listenMock.holdListen = false
  for (const resolve of listenMock.holdResolvers) resolve()
  listenMock.holdResolvers = []
}

let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  listenMock.calls = []
  listenMock.callbacks = {}
  listenMock.failCount = 0
  listenMock.holdListen = false
  listenMock.holdResolvers = []
  listenMock.lastError = null
  listenMock.nextId = 0
  listenMock.unlistenInvokedIds = []
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  errorSpy.mockRestore()
  vi.useRealTimers()
})

describe('subscribeTauriEvent(注册失败自动重试)', () => {
  it('注册成功:listen 只调一次、事件名正确,后端来事件 → handler 收到 payload', async () => {
    const received: unknown[] = []
    const off = await subscribeTauriEvent<string>('clipboard://added', (payload) => {
      received.push(payload)
    })

    expect(listenMock.calls).toEqual(['clipboard://added'])
    expect(listenMock.unlistenInvokedIds).toEqual([])

    act(() => {
      emitTauriEvent('clipboard://added', '第一段文本')
    })
    expect(received).toEqual(['第一段文本'])

    off()
    expect(listenMock.unlistenInvokedIds).toEqual([0])
  })

  it('第 1 次失败 → 1000ms 后重试成功;不到 1000ms 不重试', async () => {
    listenMock.failCount = 1
    const promise = subscribeTauriEvent('clipboard://added', () => {})
    await advance(0)
    expect(listenMock.calls).toHaveLength(1)

    await advance(999)
    expect(listenMock.calls).toHaveLength(1) // 999ms 时还没到重试点

    await advance(1)
    expect(listenMock.calls).toHaveLength(2) // 满 1000ms 重试成功

    const off = await promise
    off()
  })

  it('delaysMs 传空数组 → 第 1 次失败后不重试,直接 reject 原始错误', async () => {
    listenMock.failCount = 1
    let caught: unknown = null
    const promise = subscribeTauriEvent('clipboard://added', () => {}, { delaysMs: [] })
    promise.catch((e: unknown) => {
      caught = e
    })

    await advance(0)
    expect(caught).toBe(listenMock.lastError)

    await advance(10_000)
    expect(listenMock.calls).toHaveLength(1) // 没有重试
  })

  it('前 2 次失败 → 1000ms、3000ms 后各重试一次,第 3 次成功(共 3 次 listen)', async () => {
    listenMock.failCount = 2
    const promise = subscribeTauriEvent('clipboard://added', () => {})
    await advance(0)
    expect(listenMock.calls).toHaveLength(1)

    await advance(1000)
    expect(listenMock.calls).toHaveLength(2) // 第一次重试(仍失败)

    await advance(2999)
    expect(listenMock.calls).toHaveLength(2) // 3000ms 未满不再重试

    await advance(1)
    expect(listenMock.calls).toHaveLength(3) // 第二次重试成功

    const off = await promise
    off()
  })

  it('3 次都失败 → reject 原始错误对象;再等 60 秒也不会有第 4 次', async () => {
    listenMock.failCount = 99
    let caught: unknown = null
    const promise = subscribeTauriEvent('clipboard://added', () => {})
    promise.catch((e: unknown) => {
      caught = e
    })

    await advance(1000)
    expect(listenMock.calls).toHaveLength(2)

    await advance(3000)
    expect(listenMock.calls).toHaveLength(3)
    expect(caught).toBe(listenMock.lastError) // 是最后一次失败的原始错误,不是包装错误

    await advance(60_000)
    expect(listenMock.calls).toHaveLength(3) // 没有 第 4 次
  })

  it('等待重试期间 isCancelled 变 true → 不再重试,返回可调用的空操作', async () => {
    listenMock.failCount = 1
    let cancelled = false
    const promise = subscribeTauriEvent('clipboard://added', () => {}, { isCancelled: () => cancelled })
    await advance(0)
    expect(listenMock.calls).toHaveLength(1)

    cancelled = true
    await advance(1000)
    expect(listenMock.calls).toHaveLength(1) // 已放弃,不再重试

    const off = await promise
    expect(typeof off).toBe('function')
    expect(() => off()).not.toThrow()
    expect(listenMock.unlistenInvokedIds).toEqual([]) // 是空操作,不是真实注销函数
  })
})

describe('useTauriEvent(随组件挂载订阅、卸载注销)', () => {
  it('挂载即订阅、卸载即注销(注销函数被调 1 次);重渲染换 handler 引用不重新订阅且回调取最新', async () => {
    const handler1 = vi.fn()
    const handler2 = vi.fn()
    const { rerender, unmount } = renderHook(
      (handler: (payload: unknown) => void) => useTauriEvent('clipboard://added', handler),
      { initialProps: handler1 },
    )

    await advance(0)
    expect(listenMock.calls).toEqual(['clipboard://added'])
    const registeredId = listenMock.nextId - 1

    rerender(handler2)
    await advance(0)
    expect(listenMock.calls).toHaveLength(1) // handler 换引用没有重新 listen

    act(() => {
      emitTauriEvent('clipboard://added', '新内容')
    })
    expect(handler2).toHaveBeenCalledTimes(1)
    expect(handler2).toHaveBeenCalledWith('新内容')
    expect(handler1).not.toHaveBeenCalled()

    unmount()
    expect(listenMock.unlistenInvokedIds).toEqual([registeredId]) // 注销恰被调 1 次
  })

  it('StrictMode 双挂载不泄漏:两次 listen,先回来的注销函数立即被调,卸载后另一个也被调', async () => {
    const { unmount } = renderHook(() => useTauriEvent('clipboard://added', () => {}), {
      wrapper: StrictMode,
    })

    await advance(0)
    expect(listenMock.calls).toHaveLength(2)
    // 第一份订阅回来时对应挂载已被清理 → 立即注销,防止泄漏
    expect(listenMock.unlistenInvokedIds).toEqual([0])

    unmount()
    expect(listenMock.unlistenInvokedIds).toEqual([0, 1]) // 卸载后另一份也被注销
  })

  it('重试耗尽 → onFailed 恰被调一次、console.error 被调;之后不再重试', async () => {
    listenMock.failCount = 99
    const onFailed = vi.fn()
    const { unmount } = renderHook(() => useTauriEvent('clipboard://added', () => {}, onFailed))

    await advance(1000)
    expect(listenMock.calls).toHaveLength(2)
    expect(onFailed).not.toHaveBeenCalled() // 还没耗尽,不算失败

    await advance(3000)
    await advance(0)
    expect(listenMock.calls).toHaveLength(3)
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledTimes(1)

    await advance(60_000)
    expect(listenMock.calls).toHaveLength(3) // 耗尽后不再重试
    expect(onFailed).toHaveBeenCalledTimes(1)

    unmount()
  })

  it('第 1 次失败后、重试之前卸载 → 不再重试、不调 onFailed、无未处理 rejection', async () => {
    listenMock.failCount = 1
    const onFailed = vi.fn()
    const unhandled: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const { unmount } = renderHook(() => useTauriEvent('clipboard://added', () => {}, onFailed))
    await advance(0) // 第 1 次注册失败落地,重试在等 1000ms
    expect(listenMock.calls).toHaveLength(1)
    expect(onFailed).not.toHaveBeenCalled()

    unmount() // 趁重试还在等,卸载组件
    await advance(5000)
    expect(listenMock.calls).toHaveLength(1) // 卸载后不再重试
    expect(onFailed).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()

    await advance(0) // 再等一拍,确保可能迟到的 rejection 全部落地
    expect(unhandled).toEqual([])

    process.off('unhandledRejection', onUnhandledRejection)
  })

  it('listen 尚未返回时卸载 → 返回后注销函数被调恰好一次', async () => {
    listenMock.holdListen = true
    const { unmount } = renderHook(() => useTauriEvent('clipboard://added', () => {}))
    await advance(0)
    expect(listenMock.calls).toEqual(['clipboard://added'])
    expect(listenMock.unlistenInvokedIds).toEqual([]) // listen 尚未返回,无注销函数可调

    unmount() // 卸载发生在 listen 尚未返回时
    releaseListen()
    await advance(0) // 让注销函数返回与注销落地
    expect(listenMock.unlistenInvokedIds).toEqual([0]) // 恰好一次
  })
})
