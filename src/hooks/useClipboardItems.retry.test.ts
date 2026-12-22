/**
 * useClipboardItems.retry — 「加载失败后重试」单测
 *
 * 覆盖:
 * - 初次加载失败 → error 有值;retry() 重拉第 0 页(list_items,limit 50 / offset 0)成功
 *   → error 清空、items 等于返回的列表
 * - retry() 再失败 → error 有值、retry() 不 reject、items 保持空数组、console.error 各留痕一条
 *   (2026-12-22 起:初次加载也走 reload,失败同样留一条「[clipboard] 加载列表失败」,
 *   初次 + retry 共两条)
 * - 搜索模式失败后 retry():调的是 search_items 且带上原 query 与 offset 0;
 *   先 setKindFilter(['text']) 再失败时 kinds 原样带上(['text'])
 *
 * mock 策略照 useClipboardItems.loadMore.test.ts:listen 捕获回调、call 按命令名取数据
 * (数组自动包成 ListPage,函数按 invoke args 求值,函数内 throw 模拟失败)。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useClipboardItems } from './useClipboardItems'
import { call } from '@core/api'
import type { ClipboardItem } from '@core/types'

const mockState = vi.hoisted(() => ({
  /** 捕获 listen 注册的回调(hook 只注册 added 一个监听) */
  listenCallbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** call mock:按命令名返回数据。数组自动包 ListPage;函数按 args 求值(throw 即失败)。 */
  callData: {} as Record<string, unknown>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    mockState.listenCallbacks[event] = cb
    return () => {}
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

beforeEach(() => {
  mockState.listenCallbacks = {}
  mockState.callData = {}
  vi.clearAllMocks()
})

afterEach(() => {
  mockState.listenCallbacks = {}
  mockState.callData = {}
})

/** flush 异步:等 hook 内的 async 调用与状态更新落地 */
async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** 取 call mock 里某命令的全部调用记录(带 args) */
function callsOf(cmd: string): Array<Record<string, unknown> | undefined> {
  return vi.mocked(call).mock.calls.filter(([c]) => c === cmd).map(([, args]) => args)
}

describe('useClipboardItems retry(加载失败后重试)', () => {
  it('初次加载失败 → error 有值;retry() 重拉第 0 页成功 → error 清空、items 就位', async () => {
    let listFails = true
    const retryPageItems = [makeItem(1, '重试甲'), makeItem(2, '重试乙')]
    mockState.callData = {
      list_items: () => {
        if (listFails) throw new Error('数据库打不开')
        return retryPageItems
      },
    }

    const { result } = renderHook(() => useClipboardItems())
    await flushAsync()
    expect(result.current.error).toBe('数据库打不开')
    expect(result.current.loading).toBe(false)
    expect(result.current.items).toEqual([])

    listFails = false
    await act(async () => {
      await result.current.retry()
    })

    // retry 就是 reload:第 2 次 list_items,第 0 页(limit 50 / offset 0)
    const listCalls = callsOf('list_items')
    expect(listCalls).toHaveLength(2)
    expect(listCalls[1]?.limit).toBe(50)
    expect(listCalls[1]?.offset).toBe(0)
    // 成功后:error 清空、items 等于返回的列表、loading 收尾
    expect(result.current.error).toBeNull()
    expect(result.current.items).toEqual(retryPageItems)
    expect(result.current.loading).toBe(false)
  })

  it('retry() 再失败:error 有值、retry() 不 reject、items 保持空数组、console.error 留痕恰好一次', async () => {
    // 重拉失败现在留 console.error 痕迹(与 loadMore 口径一致):这里静音,并把留痕变成断言
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockState.callData = {
      list_items: () => {
        throw new Error('数据库打不开')
      },
    }

    try {
      const { result } = renderHook(() => useClipboardItems())
      await flushAsync()
      expect(result.current.error).toBe('数据库打不开')

      await act(async () => {
        await expect(result.current.retry()).resolves.toBeUndefined()
      })
      // 失败被 reload 置 error、不向上抛;列表保持空
      expect(result.current.error).toBe('数据库打不开')
      expect(result.current.items).toEqual([])
      // 初次 + retry,共 2 次 list_items,都是第 0 页
      const listCalls = callsOf('list_items')
      expect(listCalls).toHaveLength(2)
      expect(listCalls[1]?.offset).toBe(0)
      // 留痕断言:恰好两条 console.error——初次失败与 retry 失败各走一次 reload 的 catch,
      // 都留一条「[clipboard] 加载列表失败」(初次加载复用 reload 后的口径)
      expect(errorSpy).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('搜索模式失败后 retry():调 search_items 且带上原 query、offset 0;kinds 原样带上', async () => {
    // 两次搜索失败都走 reload 的 catch(现在会留 console.error 痕迹):静音并把留痕次数变成断言
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let searchFails = true
    mockState.callData = {
      // 挂载的全量加载照常成功,失败只发生在搜索
      list_items: [makeItem(1, '甲')],
      search_items: () => {
        if (searchFails) throw new Error('搜索层抖动')
        return [makeItem(9, '命中甲')]
      },
    }

    try {
      const { result } = renderHook(() => useClipboardItems())
      await flushAsync()
      expect(result.current.error).toBeNull()

      // 搜索失败:query 已记进 ref,error 有值
      await act(async () => {
        await result.current.search('关键词')
      })
      expect(result.current.error).toBe('搜索层抖动')

      // retry:按当前搜索词重拉第 0 页 → search_items,query/offset 原样
      searchFails = false
      await act(async () => {
        await result.current.retry()
      })
      const searchCalls = callsOf('search_items')
      expect(searchCalls).toHaveLength(2) // search('关键词') 一次 + retry 一次
      expect(searchCalls[1]?.query).toBe('关键词')
      expect(searchCalls[1]?.offset).toBe(0)
      expect(result.current.error).toBeNull()
      expect(result.current.items).toEqual([makeItem(9, '命中甲')])

      // 先设类型筛选再失败:retry 时 kinds 原样带上(['text'])
      await act(async () => {
        await result.current.setKindFilter(['text'])
      })
      searchFails = true
      await act(async () => {
        await result.current.search('关键词')
      })
      expect(result.current.error).toBe('搜索层抖动')
      searchFails = false
      await act(async () => {
        await result.current.retry()
      })
      const allSearchCalls = callsOf('search_items')
      const lastArgs = allSearchCalls[allSearchCalls.length - 1]
      expect(lastArgs?.query).toBe('关键词')
      expect(lastArgs?.kinds).toEqual(['text'])
      expect(lastArgs?.offset).toBe(0)
      expect(result.current.error).toBeNull()

      // 留痕断言:恰好两条 console.error(两次 search 失败,各走一次 reload 的 catch;挂载/成功路径不打日志)
      expect(errorSpy).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })
})
