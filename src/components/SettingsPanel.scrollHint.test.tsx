/**
 * SettingsPanel 组件测试 — 「向下滚动查看更多」提示
 *
 * - S-1:jsdom/happy-dom 里滚动容器尺寸为 0(内容「放得下」)→ 不渲染提示
 * - S-2:容器内容 800 / 可视 400 → 派发 window resize 后提示出现;
 *   滚一下(派发 scroll,scrollTop 50)→ 提示消失
 *
 * 文件头两段 vi.mock 照 SettingsPanel.test.tsx 抄(invoke 一律 mock 为拒绝,
 * 存储统计卡片走错误兜底不阻断渲染;dev 下不查 autostart)。
 */
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'

import { SettingsPanel } from '@components/SettingsPanel'
import type { Settings } from '@core/settings/models'

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
}))

vi.mock('@core/api', () => ({
  call: vi.fn().mockRejectedValue(new Error('invoke 不可用(测试环境)')),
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

function renderPanel() {
  render(<SettingsPanel settings={baseSettings} onUpdate={vi.fn()} onBack={vi.fn()} />)
}

/** 拿到滚动容器并把尺寸 mock 成「内容 800 / 可视 400」(scrollTop 可变) */
function mockScrollContainer(): { el: HTMLElement; scrollTopBox: { value: number } } {
  const el = screen.getByTestId('settings-scroll')
  const scrollTopBox = { value: 0 }
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 800 })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => scrollTopBox.value })
  return { el, scrollTopBox }
}

describe('SettingsPanel 向下滚动查看更多提示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('S-1 默认渲染(尺寸为 0,内容放得下)→ 不显示提示', () => {
    renderPanel()
    expect(screen.queryByText('向下滚动查看更多')).toBeNull()
    // 提示容器本身也不该挂载(只在显示时才挂载)
    expect(screen.queryByTestId('settings-scroll-hint')).toBeNull()
  })

  it('S-2 内容 800 / 可视 400 → resize 后提示出现;滚一下 → 提示消失', () => {
    renderPanel()
    const { el, scrollTopBox } = mockScrollContainer()

    // mock 前挂载 recompute 已按真实 0 尺寸算过 → 不显示;mock 后派发 resize → 出现
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(screen.getByText('向下滚动查看更多')).toBeInTheDocument()
    expect(screen.getByTestId('settings-scroll-hint')).toBeInTheDocument()

    // 滚一下(scrollTop 50)→ 提示消失
    act(() => {
      scrollTopBox.value = 50
      el.dispatchEvent(new Event('scroll'))
    })
    expect(screen.queryByText('向下滚动查看更多')).toBeNull()
    expect(screen.queryByTestId('settings-scroll-hint')).toBeNull()
  })
})
