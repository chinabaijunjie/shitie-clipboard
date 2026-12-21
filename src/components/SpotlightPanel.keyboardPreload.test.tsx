/**
 * SpotlightPanel 键盘预加载测试 — 向下导航接近已加载尾部时预先拉取下一页。
 *
 * 守的行为(moveSelection 的预加载行):方向向下、目标下标 ≥ 已加载条数 − 3、且还有下一页
 * (hasMore)三个条件同时满足时,提前发起一次 offset>0 的 list_items——键盘连按 ↓ 翻页时
 * 下一页已经在路上,选中不会在已加载尾部「空转等加载」;向上移动与没有下一页时都不发请求。
 *
 * 策略同其它 SpotlightPanel 测试文件:假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit;
 * 通信层 mock 在本文件自己写一份——call 需要按真实后端的 LIMIT/OFFSET 口径切页
 * (首页 50 条、total 55 → hasMore 为真;offset>0 返回后面的条目)。
 */
import {
  callsOf,
  fakeBackend,
  resetFakeBackend,
  selectedRowIndex,
  settleMountDebounce,
  makeItem,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { SpotlightPanel } from '@components/SpotlightPanel'
import type { ClipboardItem } from '@core/types'

// 按事件名存回调的 event mock(added / shown 照常注册,本文件用例不触发事件)
const panelMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    panelMock.callbacks[event] = cb
    return () => {
      delete panelMock.callbacks[event]
    }
  }),
}))

// 保留 @core/api 的真实导出,只替换 call:列表命令在本文件内补齐分页切页口径后交给假后端
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'list_items' || cmd === 'search_items') {
      const offset = Number(args?.offset ?? 0)
      const limit = Number(args?.limit ?? 50)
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

/** 分页夹具:N 条纯文本,lastCopiedAt 随 id 递增 → 后端排序顺序固定(第 i 行 = 条目 i+1) */
function paginatedItems(count: number): ClipboardItem[] {
  return Array.from({ length: count }, (_, i) =>
    makeItem(i + 1, `条目${i + 1}`, { lastCopiedAt: 1728800000000 + i }),
  )
}

/** offset > 0 的 list_items 调用(预加载只可能产生这种调用) */
function nextPageCalls(): Array<{ cmd: string; args: Record<string, unknown> | undefined }> {
  return callsOf('list_items').filter((c) => Number(c.args?.offset ?? 0) > 0)
}

beforeEach(() => {
  resetFakeBackend()
  panelMock.callbacks = {}
})

describe('键盘向下接近已加载尾部时预加载下一页', () => {
  it('K1:↓ 到第 47 行(50 − 3)恰好出现一次 offset:50 的加载;第 46 行为止一次都没有,拉到最后一行也不多发', async () => {
    fakeBackend.state.items = paginatedItems(55) // 首页 50 条 + total 55 → hasMore
    const user = userEvent.setup()
    render(<SpotlightPanel onOpenSettings={() => {}} />)
    await screen.findByText('↓ 继续下滑加载更多')
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // ↓ ×46:到第 46 行(下标 46 < 50 − 3)为止,预加载一次都不该发生
    for (let i = 0; i < 46; i++) {
      await user.keyboard('{ArrowDown}')
    }
    expect(selectedRowIndex()).toBe(46)
    expect(nextPageCalls()).toHaveLength(0)

    // 第 47 次 ↓:下标 47 = 50 − 3 → 恰好一次预加载,offset 是已加载条数 50
    await user.keyboard('{ArrowDown}')
    expect(await screen.findByText('已加载全部 55 条')).toBeInTheDocument()
    expect(nextPageCalls()).toHaveLength(1)
    expect(Number(nextPageCalls()[0]?.args?.offset ?? 0)).toBe(50)

    // 第二页(5 条)已并入:继续 ↓ 到最后一行(下标 54),不再有新的下一页请求
    for (let i = 0; i < 7; i++) {
      await user.keyboard('{ArrowDown}')
    }
    expect(selectedRowIndex()).toBe(54)
    expect(nextPageCalls()).toHaveLength(1)
  })

  it('K2:向上移动(含从第 0 行循环到最后一行)不触发预加载', async () => {
    fakeBackend.state.items = paginatedItems(55)
    const user = userEvent.setup()
    render(<SpotlightPanel onOpenSettings={() => {}} />)
    await screen.findByText('↓ 继续下滑加载更多')
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // ↑:从第 0 行循环跳到最后一行(下标 49 ≥ 50 − 3),方向向上 → 仍不该预加载
    for (let i = 0; i < 5; i++) {
      await user.keyboard('{ArrowUp}')
    }
    expect(selectedRowIndex()).toBe(45)
    expect(nextPageCalls()).toHaveLength(0)
  })

  it('K3:没有下一页(hasMore 为假)时连按 ↓ 也不发请求', async () => {
    // 默认夹具 3 条,total 3 → hasMore false
    const user = userEvent.setup()
    render(<SpotlightPanel onOpenSettings={() => {}} />)
    await screen.findByText('已加载全部 3 条')
    await settleMountDebounce()
    fakeBackend.state.calls = []

    for (let i = 0; i < 8; i++) {
      await user.keyboard('{ArrowDown}')
    }
    expect(nextPageCalls()).toHaveLength(0)
    // hasMore 为假时连滚动触底都不会有 list_items,这里键盘导航同样一条都不发
    expect(callsOf('list_items')).toHaveLength(0)
  })
})
