/**
 * App 组件测试 — 设置加载失败屏的「重试」
 *
 * 背景:设置只在启动时读一次,失败后错误屏原本只有「← 返回」,
 * 再进设置还是同一个错误,除了重启没有出路。本文件钉住「错误屏可重试」:
 * - a. 首次 get_settings 拒绝 → 错误屏出现「设置加载失败:」与 settings-retry;
 *      点重试 → get_settings 恰好 2 次 → 进入 settings-panel,错误文案消失
 * - b. 点重试仍失败 → 错误屏与 settings-retry 仍在,get_settings 恰好 2 次
 *
 * mock 写法:
 * - @core/api/invoke 保留真实导出(InvokeError / InvokeErrorCode 用真类),只替换 call
 *   (照 SettingsPanel.statsRefresh.test.tsx;@core/api 从 ./invoke 再导出,mock 会传导)
 * - SpotlightPanel / SettingsPanel 都不渲染真组件:前者换成点开设置的按钮桩,
 *   后者换成空桩(本测试只关心 App 的视图切换与错误屏,子组件内部另有所测)
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import App from './App'
import type { Settings } from '@core/settings/models'

const callMock = vi.hoisted(() => vi.fn())

// 保留 @core/api/invoke 的真实导出,只替换 call
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: callMock,
}))

// SpotlightPanel → 带 data-testid 的「打开设置」按钮桩(点了调 onOpenSettings)
vi.mock('@components/SpotlightPanel', () => ({
  SpotlightPanel: ({ onOpenSettings }: { onOpenSettings: () => void }) => (
    <button type="button" data-testid="open-settings" onClick={onOpenSettings}>
      打开设置
    </button>
  ),
}))

// SettingsPanel → 空桩(出现即代表错误屏已让位给设置面板)
vi.mock('@components/SettingsPanel', () => ({
  SettingsPanel: () => <div data-testid="settings-panel" />,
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

/** 把调用链上的 microtask / 一个 macrotask 排干,让「恰好 N 次」不是撞上的 */
async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('App 设置加载失败屏的重试', () => {
  beforeEach(() => {
    // mockReset 连 once 队列一起清,用例内各自排队首/次批返回
    callMock.mockReset()
  })

  it('a. 首次失败后点重试成功:错误屏消失、进入设置面板,get_settings 恰好 2 次', async () => {
    // 首次加载失败走 useSettings 的 console.error 留痕,测试里静音(照 useSettings.test.ts 的 errorSpy 写法)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const user = userEvent.setup()
      // 首批(挂载即加载)拒绝,次批(点重试)成功
      callMock.mockRejectedValueOnce(new Error('数据库还没就绪')).mockResolvedValue(baseSettings)

      render(<App />)

      // 点开设置 → 首次加载已失败 → 错误屏:失败文案 + 重试按钮
      await user.click(screen.getByTestId('open-settings'))
      await waitFor(() => expect(screen.getByText(/设置加载失败:/)).toBeInTheDocument())
      expect(screen.getByTestId('settings-retry')).toBeInTheDocument()

      // 点重试 → 第二次成功 → 设置面板出现,错误文案消失
      await user.click(screen.getByTestId('settings-retry'))
      await waitFor(() => expect(screen.getByTestId('settings-panel')).toBeInTheDocument())
      expect(screen.queryByText(/设置加载失败:/)).not.toBeInTheDocument()
      await flushAsync()
      expect(callMock).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('b. 点重试仍失败:错误屏与重试按钮仍在,get_settings 恰好 2 次', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const user = userEvent.setup()
      callMock.mockRejectedValue(new Error('一直失败'))

      render(<App />)
      await user.click(screen.getByTestId('open-settings'))
      await waitFor(() => expect(screen.getByText(/设置加载失败:/)).toBeInTheDocument())

      // 点重试 → 走一遍 loading → 还是错误屏(不报假成功)
      await user.click(screen.getByTestId('settings-retry'))
      await waitFor(() => expect(screen.getByText(/设置加载失败:/)).toBeInTheDocument())
      expect(screen.getByTestId('settings-retry')).toBeInTheDocument()
      await flushAsync()
      expect(callMock).toHaveBeenCalledTimes(2)
      // 留痕恰好两条:首次加载失败一条 + 重试失败一条
      expect(errorSpy).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })
})
