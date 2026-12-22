/**
 * SettingsPanel 组件测试 — 保存设置后「已存数据」统计自动刷新
 *
 * 背景:改「保留天数 / 容量 / 条数」任一上限后,后端会立刻按新设置清一次历史,
 * 但统计卡片此前只在进设置页 / 清空历史后才重拉,保存后看不到最新数字。
 * 本文件钉住「每次保存(无论成功失败)都刷新统计」这个决定:
 * - a. 改条数上限(触发后端清理的字段)→ onUpdate resolve → get_storage_stats
 *      恰好 2 次,卡片显示第二次返回的数字
 * - b. onUpdate 以 SETTINGS_CLEANUP_FAILED 拒绝(设置已存上、按新上限清理失败)
 *      → 仍恰好 2 次,底栏有红字
 * - c. 对照:改与上限无关的设置(主题)→ 也恰好 2 次(不只上限类字段才刷新)
 * - d. 首次加载失败 → 卡片显示红字与「重试」;点重试 → 恰好 2 次,显示第二批数字
 *
 * mock 写法:
 * - @tauri-apps/plugin-autostart 整体 mock(vitest 环境 import.meta.env.DEV 恒为 true,
 *   自启状态查询不会跑,照 SettingsPanel.test.tsx)
 * - @core/api/invoke 保留真实导出(InvokeError / InvokeErrorCode 用真类),只替换 call
 *   (照 SpotlightPanel.status.test.tsx 写法;@core/api 从 ./invoke 再导出,mock 会传导)
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { SettingsPanel } from '@components/SettingsPanel'
import type { Settings } from '@core/settings/models'
import type { StorageStats } from '@core/types/models'
import { InvokeError, InvokeErrorCode } from '@core/api'

const callMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
}))

// 保留 @core/api/invoke 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: callMock,
}))

const baseSettings: Settings = {
  shortcut: 'Alt+KeyV',
  launchVisible: true,
  maxItems: 50,
  retentionDays: 0,
  maxStorageMb: 500,
  hideOnBlur: true,
  enableSensitiveFilter: true,
  theme: 'dark',
  windowOpacity: 80,
}

/** StorageStats 夹具(形状以 StorageStatsSchema 为准);入参区分两次返回,断言卡片换数 */
function statsFixture(total: number, textCount: number, storageBytes: number): StorageStats {
  return {
    total,
    byKind: { text: textCount, rich: 1, image: 1, file: 1, mixed: 0, link: 1, markdown: 0 },
    storageBytes,
    pinned: 0,
  }
}

/** 定位某设置行的容器(照 SettingsPanel.test.tsx 的 label → row 两级 parent 写法) */
function rowOf(labelText: string): HTMLElement {
  const label = screen.getByText(labelText)
  const row = label.parentElement?.parentElement
  expect(row).toBeDefined()
  return row!
}

/** 把保存链路上的 microtask / 一个 macrotask 排干,让「恰好 N 次」不是撞上的 */
async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('SettingsPanel 保存后统计自动刷新', () => {
  beforeEach(() => {
    // mockReset 连 once 队列一起清,用例内各自排队首/次批返回
    callMock.mockReset()
  })

  it('a. 改条数上限保存成功:get_storage_stats 恰好 2 次,卡片显示第二次的数字', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => {})
    // 首批(挂载初拉)与次批(保存后刷新)给不同数字
    callMock
      .mockResolvedValueOnce(statsFixture(7, 2, 1024))
      .mockResolvedValue(statsFixture(42, 20, 5 * 1024 * 1024))

    render(<SettingsPanel settings={baseSettings} onUpdate={onUpdate} onBack={vi.fn()} />)

    // 挂载初拉:恰好 1 次,卡片显示第一批数字
    await waitFor(() => expect(screen.getByText('共 7 条 · 1.0 KB')).toBeInTheDocument())
    expect(callMock).toHaveBeenCalledTimes(1)

    // 改「历史记录上限」50 → 100
    const select = within(rowOf('历史记录上限')).getByRole('combobox')
    await user.selectOptions(select, '100')
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenCalledWith({ ...baseSettings, maxItems: 100 })

    // 保存成功 → finally 刷新:恰好 2 次,卡片换成第二批数字
    await waitFor(() => expect(screen.getByText('共 42 条 · 5.0 MB')).toBeInTheDocument())
    await flushAsync()
    expect(callMock).toHaveBeenCalledTimes(2)
  })

  it('b. onUpdate 以 SETTINGS_CLEANUP_FAILED 拒绝:统计仍恰好 2 次,底栏红字', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => {
      throw new InvokeError(InvokeErrorCode.SETTINGS_CLEANUP_FAILED, '按新上限清理历史失败')
    })
    callMock
      .mockResolvedValueOnce(statsFixture(7, 2, 1024))
      .mockResolvedValue(statsFixture(42, 20, 5 * 1024 * 1024))

    render(<SettingsPanel settings={baseSettings} onUpdate={onUpdate} onBack={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('共 7 条 · 1.0 KB')).toBeInTheDocument())

    await user.selectOptions(within(rowOf('历史记录上限')).getByRole('combobox'), '100')

    // 底栏出现保存失败红字
    await waitFor(() =>
      expect(screen.getByText('按新上限清理历史失败')).toHaveClass('text-destructive'),
    )
    // 设置已存上、清理失败(可能已删掉一部分):统计照样刷新到第二次的数字,卡片不被破坏
    await waitFor(() => expect(screen.getByText('共 42 条 · 5.0 MB')).toBeInTheDocument())
    await flushAsync()
    expect(callMock).toHaveBeenCalledTimes(2)
  })

  it('c. 对照:改与上限无关的设置(主题)也刷新统计,恰好 2 次', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => {})
    callMock
      .mockResolvedValueOnce(statsFixture(7, 2, 1024))
      .mockResolvedValue(statsFixture(42, 20, 5 * 1024 * 1024))

    render(<SettingsPanel settings={baseSettings} onUpdate={onUpdate} onBack={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('共 7 条 · 1.0 KB')).toBeInTheDocument())

    // 主题 dark → light(ThemeSwitcher radiogroup)
    const group = screen.getByRole('radiogroup', { name: '界面主题' })
    await user.click(within(group).getByRole('radio', { name: '浅色' }))
    expect(onUpdate).toHaveBeenCalledWith({ ...baseSettings, theme: 'light' })

    await waitFor(() => expect(screen.getByText('共 42 条 · 5.0 MB')).toBeInTheDocument())
    await flushAsync()
    expect(callMock).toHaveBeenCalledTimes(2)
  })

  it('d. 首次加载失败 → 错误行有「重试」;点重试 → get_storage_stats 恰好 2 次,显示第二批数字', async () => {
    const user = userEvent.setup()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onUpdate = vi.fn(async () => {})
    // 首批拒绝,次批(重试)给第二批数字
    callMock
      .mockRejectedValueOnce(new Error('数据库打不开'))
      .mockResolvedValueOnce(statsFixture(42, 20, 5 * 1024 * 1024))

    render(<SettingsPanel settings={baseSettings} onUpdate={onUpdate} onBack={vi.fn()} />)

    // 首次加载失败:卡片显示红字文案 + 重试按钮
    await waitFor(() => expect(screen.getByText('统计加载失败:数据库打不开')).toBeInTheDocument())
    expect(screen.getByTestId('stats-retry')).toBeInTheDocument()

    // 点重试 → 恰好 2 次,卡片显示第二批数字,错误行与重试入口退场
    // (在途「统计中…」中间态由 useStorageStats.test.ts 的 retry 用例钉住;
    //  mockResolvedValueOnce 在 microtask 落定,集成层观测不到该瞬态,不硬测)
    await user.click(screen.getByTestId('stats-retry'))
    await waitFor(() => expect(screen.getByText('共 42 条 · 5.0 MB')).toBeInTheDocument())
    await flushAsync()
    expect(callMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/统计加载失败/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('stats-retry')).not.toBeInTheDocument()
    expect(errorSpy).toHaveBeenCalled()
  })
})
