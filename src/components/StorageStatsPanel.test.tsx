/**
 * StorageStatsPanel 组件测试 — 清除历史三件事 + 统计加载失败展示
 *
 * - 失败吭声:onClear 拒绝 → 面板内出现「清除失败:…」红字,确认框退回
 * - Esc 取消:确认状态下按 Esc 回到未确认;清除进行中不响应
 * - 确认文字写明置顶数:「含 N 条置顶」(照旧全部清掉但要说清楚)
 * - 统计加载失败:error 非空 → 显示「统计加载失败:<原因>」,不渲染假的
 *   「0 条」数字,清除按钮禁用;error 为 null → 数字照常
 *
 * 直渲染真实组件,onClear 用 vi.fn()(成功 resolve / 失败 reject),
 * 按键用 @testing-library/user-event,真实计时器,不造假时钟。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'

import { StorageStatsPanel } from '@components/StorageStatsPanel'
import type { StorageByKind } from '@core/types/models'

type PanelProps = ComponentProps<typeof StorageStatsPanel>

// 六张卡片显示值互不相同(文字 = text+rich 合并计数),守护例逐张定位
const baseByKind: StorageByKind = {
  text: 10, rich: 2, image: 3, file: 4, mixed: 5, link: 6, markdown: 7,
}

function baseProps(overrides: Partial<PanelProps> = {}): PanelProps {
  return {
    total: 42,
    byKind: baseByKind,
    storageBytes: 2048,
    loading: false,
    error: null,
    onRetry: vi.fn(),
    pinned: 0,
    onClear: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

describe('StorageStatsPanel(清除历史)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('失败吭声:onClear 拒绝 → 面板出现「清除失败:…」,确认框退回', async () => {
    const user = userEvent.setup()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onClear = vi.fn().mockRejectedValue(new Error('数据库 locked'))
    render(<StorageStatsPanel {...baseProps({ onClear })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    await user.click(screen.getByRole('button', { name: '确定清除?不可撤销' }))
    expect(await screen.findByText('清除失败:数据库 locked')).toBeInTheDocument()
    // 确认框已退回:清除入口按钮回来,确认按钮消失
    expect(screen.getByRole('button', { name: '清除所有历史' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /确定清除/ })).not.toBeInTheDocument()
    // console.error 留一条供调试
    expect(errorSpy).toHaveBeenCalled()
  })

  it('成功不报错:onClear resolve → 无「清除失败」文字,恰好调 1 次', async () => {
    const user = userEvent.setup()
    const onClear = vi.fn().mockResolvedValue(undefined)
    render(<StorageStatsPanel {...baseProps({ onClear })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    await user.click(screen.getByRole('button', { name: '确定清除?不可撤销' }))
    // 清除完成:确认框退回
    await screen.findByRole('button', { name: '清除所有历史' })
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/清除失败/)).not.toBeInTheDocument()
  })

  it('Esc 取消:确认状态下按 Esc 回到未确认,onClear 未被调用', async () => {
    const user = userEvent.setup()
    const onClear = vi.fn().mockResolvedValue(undefined)
    render(<StorageStatsPanel {...baseProps({ onClear })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    expect(screen.getByRole('button', { name: '确定清除?不可撤销' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: '清除所有历史' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /确定清除/ })).not.toBeInTheDocument()
    expect(onClear).not.toHaveBeenCalled()
  })

  it('清除中 Esc 不取消(与「取消」按钮清除中禁用一致)', async () => {
    const user = userEvent.setup()
    let resolveClear!: () => void
    const onClear = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolveClear = resolve }),
    )
    render(<StorageStatsPanel {...baseProps({ onClear })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    await user.click(screen.getByRole('button', { name: '确定清除?不可撤销' }))
    expect(screen.getByText('清除中…')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    // 仍在确认状态:「清除中…」还在
    expect(screen.getByText('清除中…')).toBeInTheDocument()
    // 收尾:让 Promise 落定,避免用例残留
    resolveClear()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '清除所有历史' })).toBeInTheDocument()
    })
  })

  it('确认文字写明置顶数:pinned>0 含「含 N 条置顶」,pinned=0 不含', async () => {
    const user = userEvent.setup()
    const first = render(<StorageStatsPanel {...baseProps({ pinned: 3 })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    expect(
      screen.getByRole('button', { name: '确定清除?不可撤销(含 3 条置顶)' }),
    ).toBeInTheDocument()
    first.unmount()

    render(<StorageStatsPanel {...baseProps({ pinned: 0 })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    const confirmBtn = screen.getByRole('button', { name: '确定清除?不可撤销' })
    expect(confirmBtn).toBeInTheDocument()
    expect(confirmBtn.textContent).not.toContain('置顶')
  })

  it('守护:六张卡片及数字、顶部总条数、清除与取消按钮文案都在', async () => {
    const user = userEvent.setup()
    render(<StorageStatsPanel {...baseProps({ total: 42, storageBytes: 2048 })} />)
    // 顶部总条数 + 磁盘占用
    expect(screen.getByText('共 42 条 · 2.0 KB')).toBeInTheDocument()
    // 六张卡片(文字 = text+rich = 12):数字 + 标签
    expect(screen.getByText('12')).toBeInTheDocument()
    expect(screen.getByText('文字')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('图片')).toBeInTheDocument()
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getByText('文件')).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
    expect(screen.getByText('混合')).toBeInTheDocument()
    expect(screen.getByText('6')).toBeInTheDocument()
    expect(screen.getByText('链接')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.getByText('Markdown')).toBeInTheDocument()
    // 清除入口
    expect(screen.getByRole('button', { name: '清除所有历史' })).toBeInTheDocument()
    // 进入确认:确认按钮 + 取消按钮
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    expect(screen.getByRole('button', { name: '确定清除?不可撤销' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
  })

  it('失败后重新进入确认:上一次的「清除失败:…」消失', async () => {
    const user = userEvent.setup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onClear = vi.fn()
      .mockRejectedValueOnce(new Error('数据库 locked'))
      .mockResolvedValue(undefined)
    render(<StorageStatsPanel {...baseProps({ onClear })} />)
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    await user.click(screen.getByRole('button', { name: '确定清除?不可撤销' }))
    expect(await screen.findByText('清除失败:数据库 locked')).toBeInTheDocument()
    // 再进确认:上一次的错误提示应被清掉
    await user.click(screen.getByRole('button', { name: '清除所有历史' }))
    expect(screen.queryByText(/清除失败/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确定清除?不可撤销' })).toBeInTheDocument()
  })
})

describe('StorageStatsPanel(统计加载失败展示)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('加载失败:显示「统计加载失败:<原因>」红字,不出现假的「0 条」', () => {
    render(<StorageStatsPanel {...baseProps({ error: '数据库打不开' })} />)
    expect(screen.getByText('统计加载失败:数据库打不开')).toBeInTheDocument()
    // 假数字一个都不许出现:顶部总条数行、卡片网格都不渲染
    expect(screen.queryByText(/共 \d+ 条/)).not.toBeInTheDocument()
    expect(screen.queryByText('文字')).not.toBeInTheDocument()
    expect(screen.queryByText('图片')).not.toBeInTheDocument()
  })

  it('加载失败:清除按钮禁用(不知道还剩多少条,不让盲删)', () => {
    render(<StorageStatsPanel {...baseProps({ error: '数据库打不开' })} />)
    expect(screen.getByRole('button', { name: '清除所有历史' })).toBeDisabled()
  })

  it('加载失败时传了数字也不渲染(以 error 为准,不显示 42)', () => {
    render(<StorageStatsPanel {...baseProps({ error: '数据库打不开', total: 42 })} />)
    expect(screen.getByText('统计加载失败:数据库打不开')).toBeInTheDocument()
    expect(screen.queryByText('42')).not.toBeInTheDocument()
  })

  it('加载成功(error 为 null):数字照常,清除按钮按原有规则可用', () => {
    render(<StorageStatsPanel {...baseProps({ error: null })} />)
    expect(screen.queryByText(/统计加载失败/)).not.toBeInTheDocument()
    expect(screen.getByText('共 42 条 · 2.0 KB')).toBeInTheDocument()
    expect(screen.getByText('12')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '清除所有历史' })).toBeEnabled()
  })

  it('加载中仍显示「统计中…」,错误行不抢先出现', () => {
    render(<StorageStatsPanel {...baseProps({ loading: true, error: null })} />)
    expect(screen.getByText('统计中…')).toBeInTheDocument()
    expect(screen.queryByText(/统计加载失败/)).not.toBeInTheDocument()
    expect(screen.queryByText(/共 \d+ 条/)).not.toBeInTheDocument()
  })

  it('加载失败时有「重试」按钮;点击 → onRetry 恰好被调 1 次', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(<StorageStatsPanel {...baseProps({ error: '数据库打不开', onRetry })} />)
    const retryBtn = screen.getByTestId('stats-retry')
    expect(retryBtn).toBeInTheDocument()
    await user.click(retryBtn)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('「重试」排在红字后面:与文案同一个 role=alert 的 <p> 里,<p> 子元素恰好两个、span 在前按钮在后,className 逐字不变', () => {
    const onRetry = vi.fn()
    render(<StorageStatsPanel {...baseProps({ error: '数据库打不开', onRetry })} />)
    const alert = screen.getByRole('alert')
    expect(alert.tagName).toBe('P')
    expect(alert.className).toBe('py-2 text-center text-[10px] text-destructive')
    const children = Array.from(alert.children)
    expect(children).toHaveLength(2)
    expect(children[0].tagName).toBe('SPAN')
    expect(children[0].textContent).toBe('统计加载失败:数据库打不开')
    expect(children[1].tagName).toBe('BUTTON')
    const btn = children[1]
    expect(btn).toBe(screen.getByTestId('stats-retry'))
    expect(btn.textContent).toBe('重试')
    expect(btn.getAttribute('type')).toBe('button')
  })
})
