/**
 * SpotlightPanel「列表加载失败重试」测试 — 真实组件 + 假 Tauri 后端。
 *
 * 覆盖:
 * - 首次加载失败:列表区显示「加载失败:<原因>」红字与「重试」按钮,列表不在
 * - 点「重试」:重发一次 list_items(第 0 页),这次成功 → 红字与按钮消失、列表出现
 * - 点「重试」后仍失败:红字与按钮仍在(失败置 error、不报假成功)
 *
 * 策略同 SpotlightPanel.loadMoreFailed.test.tsx:假后端 / 夹具在 @/test/spotlightTestKit,
 * 通信层 mock 在本文件自己写一份——用「第 0 页失败开关」注入首次加载失败。
 * 开关用持续布尔(置 true 期间第 0 页一律失败)而不是一次性:面板挂载 300ms 后会补发一次
 * search('') → list_items,失败场景里这次背景调用也要失败,错误态才不会在点重试前自愈;
 * 先 settleMountDebounce 让背景调用落地,之后的调用计数才是确定的。
 */
import {
  callsOf,
  fakeBackend,
  resetFakeBackend,
  settleMountDebounce,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'

import { SpotlightPanel } from '@components/SpotlightPanel'

// 按事件名存回调的 event mock(added / shown 照常注册)
const panelMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** 第 0 页失败开关:非 null 时 list_items / search_items 一律以该错误拒绝(持续到测试手动置 null) */
  firstPageError: null as unknown,
  /** list_items 发起次数(注入失败的调用到不了假后端的调用日志,计数器放注入之前,照 nextPageAttempts 的做法) */
  listAttempts: 0,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    panelMock.callbacks[event] = cb
    return () => {
      delete panelMock.callbacks[event]
    }
  }),
}))

// 保留 @core/api 的真实导出,只替换 call:失败开关置位时第 0 页命令直接拒绝,其余交给假后端
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'list_items') {
      panelMock.listAttempts += 1
    }
    if ((cmd === 'list_items' || cmd === 'search_items') && panelMock.firstPageError !== null) {
      throw panelMock.firstPageError
    }
    return fakeBackend.handle(cmd, args)
  },
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照其它 SpotlightPanel 测试文件)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(() => {
  resetFakeBackend()
  panelMock.callbacks = {}
  panelMock.firstPageError = null
  panelMock.listAttempts = 0
})

describe('列表加载失败重试', () => {
  it('首次加载失败:红字与「重试」按钮出现、列表不在;点重试重发第 0 页成功 → 错误消失、列表出现', async () => {
    panelMock.firstPageError = new Error('存储打不开')
    const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
    expect(view).toBeDefined()

    // 首次加载失败:红字 + 按钮,列表不在
    expect(await screen.findByText('加载失败:存储打不开')).toBeInTheDocument()
    expect(screen.getByTestId('list-retry')).toBeInTheDocument()
    expect(screen.queryByText('第一条')).toBeNull()

    // 等挂载自带的 300ms 防抖补发(search('') → 第 0 页)落地,这次也失败(开关仍置位);
    // 之后没有别的背景调用,计数才确定:挂载 1 次 + 补发 1 次(失败的调用不进假后端日志,看 listAttempts)
    await settleMountDebounce()
    expect(screen.getByText('加载失败:存储打不开')).toBeInTheDocument()
    expect(panelMock.listAttempts).toBe(2)
    const attemptsBeforeRetry = panelMock.listAttempts

    // 撤掉失败开关,点「重试」→ 恰好多发一次 list_items(第 0 页),成功
    panelMock.firstPageError = null
    fireEvent.click(screen.getByTestId('list-retry'))
    await screen.findByText('已加载全部 3 条')

    // 红字与按钮消失,列表出现(「第一条」在列表行与预览面板各出现一次,用 getAllByText)
    expect(screen.queryByText('加载失败:存储打不开')).toBeNull()
    expect(screen.queryByTestId('list-retry')).toBeNull()
    expect(screen.getAllByText('第一条').length).toBeGreaterThan(0)
    expect(panelMock.listAttempts).toBe(attemptsBeforeRetry + 1)
    // 成功的这次重拉进了假后端日志:第 0 页口径(offset 0 / limit 50)
    const successfulCalls = callsOf('list_items')
    expect(successfulCalls).toHaveLength(1)
    expect(successfulCalls[0]?.args?.offset).toBe(0)
    expect(successfulCalls[0]?.args?.limit).toBe(50)
  })

  it('点「重试」后仍失败:红字与按钮仍在(确实重发了请求,没有报假成功)', async () => {
    panelMock.firstPageError = new Error('存储打不开')
    render(<SpotlightPanel onOpenSettings={() => {}} />)
    expect(await screen.findByText('加载失败:存储打不开')).toBeInTheDocument()
    await settleMountDebounce()
    const attemptsBeforeRetry = panelMock.listAttempts

    // 开关不撤:重试仍然失败
    fireEvent.click(screen.getByTestId('list-retry'))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    // 重发确实发生了(恰好 +1 次),失败后红字与按钮仍在、列表仍不在
    expect(panelMock.listAttempts).toBe(attemptsBeforeRetry + 1)
    expect(screen.getByText('加载失败:存储打不开')).toBeInTheDocument()
    expect(screen.getByTestId('list-retry')).toBeInTheDocument()
    expect(screen.queryByText('第一条')).toBeNull()
  })
})
