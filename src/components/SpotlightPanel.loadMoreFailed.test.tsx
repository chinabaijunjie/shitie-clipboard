/**
 * SpotlightPanel「加载更多失败」提示测试 — 真实组件 + 假 Tauri 后端。
 *
 * 覆盖:
 * - 下一页加载失败:底部提示从「↓ 继续下滑加载更多」变为「加载失败，下滑重试」
 * - 失败后再次触底、这一次成功:提示回到「已加载全部 N 条」(hasMore 耗尽)
 * - 没有更多(!hasMore)时触底:不发请求,提示保持「已加载全部 N 条」,不出现「加载失败」
 *
 * 策略同其它 SpotlightPanel 测试文件:假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit;
 * 通信层 mock 在本文件自己写一份——call 需要按 offset 注入下一页失败错误,并给假后端补上
 * 分页切页(offset/limit)口径。
 */
import {
  callsOf,
  fakeBackend,
  resetFakeBackend,
  settleMountDebounce,
  makeItem,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { RenderResult } from '@testing-library/react'

import { SpotlightPanel } from '@components/SpotlightPanel'
import type { ClipboardItem } from '@core/types'

// 按事件名存回调的 event mock(added / shown 照常注册)
const panelMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** 下一次下一页(offset>0)的 list_items / search_items 以该错误拒绝(null = 正常);用完即清空 */
  nextPageError: null as unknown,
  /** 下一页(offset>0)调用的发起次数(注入错误的调用到不了假后端的调用日志,计数器放注入之前) */
  nextPageAttempts: 0,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    panelMock.callbacks[event] = cb
    return () => {
      delete panelMock.callbacks[event]
    }
  }),
}))

// 保留 @core/api 的真实导出,只替换 call:列表命令在本文件内补齐分页与空筛选口径后交给假后端
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'list_items' || cmd === 'search_items') {
      const offset = Number(args?.offset ?? 0)
      const limit = Number(args?.limit ?? 50)
      if (offset > 0) {
        panelMock.nextPageAttempts += 1
      }
      if (offset > 0 && panelMock.nextPageError !== null) {
        const err = panelMock.nextPageError
        panelMock.nextPageError = null
        throw err
      }
      // 假后端不分页,按真实后端的 LIMIT/OFFSET 口径切页
      const page = fakeBackend.handle(cmd, args) as {
        items: ClipboardItem[]
        total: number
      }
      return { items: page.items.slice(offset, offset + limit), total: page.total }
    }
    return fakeBackend.handle(cmd, args)
  },
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照其它 SpotlightPanel 测试文件)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

/** 分页夹具:N 条纯文本,lastCopiedAt 随 id 递增 → 后端排序顺序固定 */
function paginatedItems(count: number): ClipboardItem[] {
  return Array.from({ length: count }, (_, i) =>
    makeItem(i + 1, `条目${i + 1}`, { lastCopiedAt: 1728800000000 + i }),
  )
}

/** 把列表滚动容器桩成「已触底」并发 scroll 事件(handleListScroll 距底 < 200px 即触发) */
function fireScrollToBottom(view: RenderResult): void {
  const el = view.container.querySelector<HTMLElement>('.overflow-y-auto.scrollbar-thin')
  if (!el) throw new Error('找不到列表滚动容器')
  Object.defineProperty(el, 'scrollTop', { value: 10000, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true })
  Object.defineProperty(el, 'scrollHeight', { value: 10600, configurable: true })
  fireEvent.scroll(el)
}

beforeEach(() => {
  resetFakeBackend()
  panelMock.callbacks = {}
  panelMock.nextPageError = null
  panelMock.nextPageAttempts = 0
})

describe('触底加载失败提示', () => {
  it('下一页加载失败:底部显示「加载失败，下滑重试」,hasMore 保留(不显示「继续下滑加载更多」或「已加载全部」)', async () => {
    fakeBackend.state.items = paginatedItems(55) // 首页 50 条 + total 55 → hasMore
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
      await screen.findByText('↓ 继续下滑加载更多')
      await settleMountDebounce()

      panelMock.nextPageError = new Error('存储层抖动')
      fireScrollToBottom(view)

      expect(await screen.findByText('加载失败，下滑重试')).toBeInTheDocument()
      expect(screen.queryByText('↓ 继续下滑加载更多')).toBeNull()
      // hasMore 保留(还有 5 条没加载),不能显示「已加载全部」
      expect(screen.queryByText(/已加载全部/)).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('失败后再次触底且这一次成功:回到「已加载全部 N 条」,失败提示消失', async () => {
    fakeBackend.state.items = paginatedItems(55)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
      await screen.findByText('↓ 继续下滑加载更多')
      await settleMountDebounce()

      panelMock.nextPageError = new Error('存储层抖动')
      fireScrollToBottom(view)
      await screen.findByText('加载失败，下滑重试')

      // 注入的错误已消费,这次触底正常拉回第 2 页
      fireScrollToBottom(view)
      await screen.findByText('已加载全部 55 条')
      expect(screen.queryByText('加载失败，下滑重试')).toBeNull()
      // 两次触底各发起了一次下一页请求;第 1 次被注入拒绝(到不了假后端日志),第 2 次成功到达
      expect(panelMock.nextPageAttempts).toBe(2)
      const nextPageCalls = callsOf('list_items').filter(
        (c) => Number(c.args?.offset ?? 0) > 0,
      )
      expect(nextPageCalls).toHaveLength(1)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('没有更多(!hasMore)时触底:不发请求,提示保持「已加载全部」,不出现「加载失败」', async () => {
    // 默认夹具 3 条,total 3 → hasMore false
    const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
    await screen.findByText('已加载全部 3 条')
    await settleMountDebounce()
    const listCallsBefore = callsOf('list_items').length

    fireScrollToBottom(view)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    expect(screen.queryByText('加载失败，下滑重试')).toBeNull()
    expect(screen.getByText('已加载全部 3 条')).toBeInTheDocument()
    // hasMore 守卫:触底没有产生新的 list_items 调用
    expect(callsOf('list_items')).toHaveLength(listCallsBefore)
  })
})
