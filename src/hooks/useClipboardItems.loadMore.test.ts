/**
 * useClipboardItems.loadMoreFailed — 「加载下一页失败」标志单测
 *
 * 覆盖:
 * - loadMore 失败 → loadMoreFailed 置 true(列表不动,hasMore 保留供触底重试)
 * - 下一次加载成功(页合并进列表)→ false
 * - search() / setKindFilter() / resetToFullList()(都经 reload 回到第 0 页)→ false
 * - 没有下一页时 loadMore 空转:不发请求,标志保持 false
 *
 * mock 策略照 useClipboardItems.test.ts:listen 捕获回调、call 按命令名取数据
 * (数组自动包成 ListPage,函数按 invoke args 求值)。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useClipboardItems } from './useClipboardItems'
import { call } from '@core/api'
import type { ClipboardItem } from '@core/types'

const mockState = vi.hoisted(() => ({
  /** 捕获 listen 注册的回调(hook 只注册 added 一个监听) */
  listenCallbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** call mock:按命令名返回数据。数组自动包 ListPage;函数按 args 求值。 */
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

/** 造一批连续 id 的条目 */
function makeRange(from: number, to: number): ClipboardItem[] {
  return Array.from({ length: to - from + 1 }, (_, i) => makeItem(from + i, `条目${from + i}`))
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

describe('useClipboardItems loadMoreFailed(加载下一页失败标志)', () => {
  it('loadMore 失败 → true;随后成功 → false,页合并进列表', async () => {
    let nextPageFails = true
    mockState.callData = {
      list_items: (args: { offset?: number } | undefined) => {
        if ((args?.offset ?? 0) === 0) return { items: makeRange(1, 50), total: 52 }
        if (nextPageFails) throw new Error('存储层抖动')
        return { items: makeRange(51, 52), total: 52 }
      },
    }
    // 失败路径会 console.error,测试里静音(断言的是标志位,不是日志)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useClipboardItems())
      await flushAsync()
      expect(result.current.items).toHaveLength(50)
      expect(result.current.hasMore).toBe(true)
      expect(result.current.loadMoreFailed).toBe(false)

      await act(async () => {
        await result.current.loadMore()
      })
      expect(result.current.loadMoreFailed).toBe(true)
      // 失败页不合并,列表与 hasMore 原样(触底可再试)
      expect(result.current.items).toHaveLength(50)
      expect(result.current.hasMore).toBe(true)

      nextPageFails = false
      await act(async () => {
        await result.current.loadMore()
      })
      expect(result.current.loadMoreFailed).toBe(false)
      expect(result.current.items).toHaveLength(52)
      expect(result.current.hasMore).toBe(false)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('loadMore 失败后 search():经 reload 清回 false', async () => {
    let nextPageFails = true
    mockState.callData = {
      list_items: (args: { offset?: number } | undefined) => {
        if ((args?.offset ?? 0) === 0) return { items: makeRange(1, 50), total: 52 }
        if (nextPageFails) throw new Error('存储层抖动')
        return { items: makeRange(51, 52), total: 52 }
      },
      search_items: { items: [makeItem(1, '命中甲')], total: 52 },
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useClipboardItems())
      await flushAsync()

      await act(async () => {
        await result.current.loadMore()
      })
      expect(result.current.loadMoreFailed).toBe(true)

      await act(async () => {
        await result.current.search('命中')
      })
      expect(result.current.loadMoreFailed).toBe(false)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('loadMore 失败后 setKindFilter():经 reload 清回 false', async () => {
    let nextPageFails = true
    mockState.callData = {
      list_items: (args: { offset?: number } | undefined) => {
        if ((args?.offset ?? 0) === 0) return { items: makeRange(1, 50), total: 52 }
        if (nextPageFails) throw new Error('存储层抖动')
        return { items: makeRange(51, 52), total: 52 }
      },
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useClipboardItems())
      await flushAsync()

      await act(async () => {
        await result.current.loadMore()
      })
      expect(result.current.loadMoreFailed).toBe(true)

      await act(async () => {
        await result.current.setKindFilter(['text'])
      })
      expect(result.current.loadMoreFailed).toBe(false)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('loadMore 失败后 resetToFullList()(搜索模式呼出复位):清回 false', async () => {
    let nextPageFails = false
    const failNextPage = () => {
      nextPageFails = true
    }
    mockState.callData = {
      list_items: (args: { offset?: number } | undefined) => {
        if ((args?.offset ?? 0) === 0) return { items: makeRange(1, 50), total: 52 }
        if (nextPageFails) throw new Error('存储层抖动')
        return { items: makeRange(51, 52), total: 52 }
      },
      search_items: (args: { offset?: number } | undefined) => {
        if ((args?.offset ?? 0) === 0) return { items: [makeItem(1, '命中甲')], total: 52 }
        if (nextPageFails) throw new Error('存储层抖动')
        return { items: [makeItem(2, '命中乙')], total: 52 }
      },
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useClipboardItems())
      await flushAsync()

      // 全列表模式:下一页失败 → true
      failNextPage()
      await act(async () => {
        await result.current.loadMore()
      })
      expect(result.current.loadMoreFailed).toBe(true)

      // 进搜索(reload 已清一次),再让搜索模式的下一页失败 → true
      await act(async () => {
        await result.current.search('命中')
      })
      expect(result.current.loadMoreFailed).toBe(false)
      await act(async () => {
        await result.current.loadMore()
      })
      expect(result.current.loadMoreFailed).toBe(true)

      // 呼出复位:退出搜索 + 重拉第 0 页 → false
      await act(async () => {
        await result.current.resetToFullList()
      })
      expect(result.current.loadMoreFailed).toBe(false)
      expect(result.current.searchQuery).toBeNull()
      expect(result.current.items).toHaveLength(50)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('没有下一页(items.length >= total)时 loadMore 空转:不发请求,标志保持 false', async () => {
    mockState.callData = {
      list_items: { items: makeRange(1, 3), total: 3 },
    }
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync()
    expect(result.current.hasMore).toBe(false)

    await act(async () => {
      await result.current.loadMore()
    })
    expect(result.current.loadMoreFailed).toBe(false)
    // 空转不发请求:除了挂载那次,没有第二次 list_items
    const listCalls = vi.mocked(call).mock.calls.filter(([cmd]) => cmd === 'list_items')
    expect(listCalls).toHaveLength(1)
  })
})
