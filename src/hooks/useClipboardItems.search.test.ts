/**
 * useClipboardItems 搜索 × 类型筛选 单测 — search_items 传 kinds + 新条目口径对齐
 *
 * 测试覆盖(随写随测 §1.22):
 * - 纯函数 matchesKindFilter:与后端 storage/items.rs::kind_where 同一个口径
 *   (普通值要求条目无子类型;subtype: 前缀比 contentSubtype;各条件任一命中即命中)
 * - 三处 search_items 调用(reload / loadMore / search)都把当前类型筛选传给后端
 * - 非搜索模式下「新复制进来的条目」按同一口径取舍(文字但子类型是链接 ≠ 普通文字)
 *
 * 独立成文件的原因:useClipboardItems.test.ts 已 767 行,贴着 800 行上限。
 * mock 脚手架照 useClipboardItems.test.ts 开头两段 vi.mock + vi.hoisted(能少则少)。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { matchesKindFilter, useClipboardItems } from './useClipboardItems'
import type { ClipboardItem } from '@core/types'

// ============================================================
// Mock Tauri 通信层(照 useClipboardItems.test.ts 的做法)
// ============================================================

const mockState = vi.hoisted(() => ({
  /** 捕获 listen 注册的回调(hook 只注册 clipboard://added 一个监听) */
  listenCallbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** call mock 的调用日志(按序记录 cmd + args,供用例断言参数) */
  callLog: [] as Array<{ cmd: string; args: Record<string, unknown> | undefined }>,
  /** call mock:按命令名返回数据。函数按 args 求值;数组自动包成 {items, total} */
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
    mockState.callLog.push({ cmd, args })
    const data = mockState.callData[cmd]
    const resolved = typeof data === 'function' ? (data as (a: unknown) => unknown)(args) : data
    if (resolved === undefined) return { items: [], total: 0 }
    return Array.isArray(resolved) ? { items: resolved, total: resolved.length } : resolved
  }),
}))

// ============================================================
// 测试辅助
// ============================================================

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

function callsOf(cmd: string): Array<{ cmd: string; args: Record<string, unknown> | undefined }> {
  return mockState.callLog.filter((c) => c.cmd === cmd)
}

/** flush 异步:等待 hook 内 async 调用完成 + React 状态更新生效 */
async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** 手动触发 clipboard://added 事件(照真实 listen 回调的签名);未注册即抛错(快速失败) */
function emitAdded(payload: unknown): void {
  const cb = mockState.listenCallbacks['clipboard://added']
  if (!cb) throw new Error('emitAdded: 事件 clipboard://added 尚未注册监听')
  act(() => {
    cb({ payload })
  })
}

beforeEach(() => {
  mockState.listenCallbacks = {}
  mockState.callLog = []
  mockState.callData = {}
  vi.clearAllMocks()
})

afterEach(() => {
  mockState.listenCallbacks = {}
  mockState.callLog = []
  mockState.callData = {}
})

// ============================================================
// matchesKindFilter(纯函数,与后端 kind_where 同口径)
// ============================================================

describe('matchesKindFilter', () => {
  it('没有筛选(空数组)→ 命中', () => {
    expect(matchesKindFilter(makeItem(1, '甲'), [])).toBe(true)
  })

  it('普通值 text + 条目无子类型 → 命中', () => {
    expect(matchesKindFilter(makeItem(1, '甲', { contentKind: 'text' }), ['text'])).toBe(true)
  })

  it('普通值 text + 条目有子类型 link → 不命中(链接不算普通「文字」)', () => {
    expect(
      matchesKindFilter(makeItem(1, '链接', { contentKind: 'text', contentSubtype: 'link' }), ['text']),
    ).toBe(false)
  })

  it('subtype:link + 链接条目 → 命中', () => {
    expect(
      matchesKindFilter(makeItem(1, '链接', { contentKind: 'text', contentSubtype: 'link' }), ['subtype:link']),
    ).toBe(true)
  })

  it('subtype:link + Markdown 条目 → 不命中', () => {
    expect(
      matchesKindFilter(makeItem(1, '笔记', { contentKind: 'text', contentSubtype: 'markdown' }), ['subtype:link']),
    ).toBe(false)
  })

  it('两个条件任一命中 → 命中(image 不中但 subtype:link 中)', () => {
    expect(
      matchesKindFilter(
        makeItem(1, '链接', { contentKind: 'text', contentSubtype: 'link' }),
        ['image', 'subtype:link'],
      ),
    ).toBe(true)
  })
})

// ============================================================
// search_items 传 kinds(reload / search / loadMore 三处)
// ============================================================

describe('search_items 传 kinds', () => {
  it('没有筛选时 search 发出的 search_items 不带 kinds(kinds undefined)', async () => {
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync() // 初次加载
    mockState.callLog = []

    await act(async () => {
      await result.current.search('甲')
    })
    expect(callsOf('search_items')).toHaveLength(1)
    expect(callsOf('search_items')[0]?.args?.['kinds']).toBeUndefined() // 空筛选 → undefined(后端 None = 不过滤)
  })

  it('选了「图片」后 search 发出的 search_items 带 kinds=[\'image\']', async () => {
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync() // 初次加载

    await act(async () => {
      await result.current.setKindFilter(['image'])
    })
    mockState.callLog = []
    await act(async () => {
      await result.current.search('甲')
    })
    expect(callsOf('search_items')).toHaveLength(1)
    expect(callsOf('search_items')[0]?.args?.['kinds']).toEqual(['image'])
  })

  it('搜索模式下换筛选标签 → 重新发出的是 search_items(不是 list_items)且带新筛选', async () => {
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync() // 初次加载
    await act(async () => {
      await result.current.search('甲')
    })
    mockState.callLog = []

    await act(async () => {
      await result.current.setKindFilter(['image'])
    })
    const searches = callsOf('search_items')
    expect(searches).toHaveLength(1) // 搜索模式下 reload 走 search_items
    expect(callsOf('list_items')).toHaveLength(0)
    expect(searches[0]?.args?.['kinds']).toEqual(['image'])
  })

  it('搜索模式下 loadMore:search_items 带同一个筛选、offset = 已加载条数', async () => {
    const page1 = [makeItem(1, '甲一'), makeItem(2, '甲二')]
    const page2 = [makeItem(3, '甲三'), makeItem(4, '甲四')]
    mockState.callData['search_items'] = (args: unknown) => {
      const offset = (args as { offset?: number }).offset ?? 0
      return offset === 0 ? { items: page1, total: 4 } : { items: page2, total: 4 }
    }
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync() // 初次加载

    await act(async () => {
      await result.current.setKindFilter(['image'])
      await result.current.search('甲')
    })
    expect(result.current.items).toHaveLength(2) // 首页 2 条
    expect(result.current.hasMore).toBe(true) // total 4 > 2 → 有下一页
    mockState.callLog = []

    await act(async () => {
      await result.current.loadMore()
    })
    expect(callsOf('search_items')).toHaveLength(1)
    const args = callsOf('search_items')[0]?.args ?? {}
    expect(args['query']).toBe('甲')
    expect(args['kinds']).toEqual(['image']) // 同一个筛选
    expect(args['offset']).toBe(2) // 已加载条数
    expect(result.current.items).toHaveLength(4) // 追加成功
    expect(result.current.hasMore).toBe(false)
  })
})

// ============================================================
// 搜索失败后清空搜索词(error 必须随之消失)
// ============================================================

describe('搜索失败后清空搜索词', () => {
  it('搜索失败置了 error 之后清空搜索词 → error 回到 null、列表恢复成全量', async () => {
    const fullList = [makeItem(1, '甲一'), makeItem(2, '甲二')]
    mockState.callData['list_items'] = fullList
    // 搜索请求抛错:失败后 error 置位
    mockState.callData['search_items'] = () => {
      throw new Error('索引坏了')
    }
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync()

    await act(async () => {
      await result.current.search('甲')
    })
    expect(result.current.error).toBe('索引坏了')
    expect(result.current.searchQuery).toBe('甲')

    // 清空搜索词:列表其实重拉成功了,error 必须跟着消失
    await act(async () => {
      await result.current.search('')
    })

    expect(result.current.error).toBeNull()
    expect(result.current.searchQuery).toBeNull()
    expect(result.current.items.map((it) => it.id)).toEqual([1, 2])
    expect(result.current.loading).toBe(false)
    // 清空重拉走的是 list_items(只多发初次加载 + 清空重拉两次,不再发 search_items)
    expect(callsOf('search_items')).toHaveLength(1)
    expect(callsOf('list_items')).toHaveLength(2)
  })
})

// ============================================================
// 非搜索模式:新增条目按类型筛选取舍(与后端同口径)
// ============================================================

describe('新增条目按类型筛选取舍', () => {
  it('选着「文字」,新条目是文字但子类型是链接 → 不进列表(链接不算普通「文字」)', async () => {
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync() // 初次加载

    await act(async () => {
      await result.current.setKindFilter(['text'])
    })
    emitAdded(makeItem(99, '链接条', { contentKind: 'text', contentSubtype: 'link' }))
    await flushAsync()

    expect(result.current.items).toHaveLength(0) // 被筛掉
    expect(result.current.total).toBe(0) // total 也不递增
  })

  it('选着「链接」,同一条链接条目 → 进列表', async () => {
    const { result } = renderHook(() => useClipboardItems())
    await flushAsync() // 初次加载

    await act(async () => {
      await result.current.setKindFilter(['subtype:link'])
    })
    emitAdded(makeItem(99, '链接条', { contentKind: 'text', contentSubtype: 'link' }))
    await flushAsync()

    expect(result.current.items.map((it) => it.id)).toEqual([99])
    expect(result.current.total).toBe(1)
  })
})
