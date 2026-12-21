/**
 * SettingsPanel 组件测试 — 唤起快捷键的显示写法
 *
 * 平台不依赖 navigator,直接经 shortcutDisplayPlatform 属性注入:
 * - mac 显示符号写法(⌥V),other 显示 Ctrl/Win 写法,原始存储串不再出现在界面
 * - 录入与保存仍是存储写法(格式化串不进 state、不进 onUpdate)
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { SettingsPanel, SHORTCUT_CONFLICT_HINT } from '@components/SettingsPanel'
import type { ShortcutDisplayPlatform } from '@core/settings/shortcutDisplay'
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

function renderPanel(
  platform: ShortcutDisplayPlatform,
  overrides: Partial<Settings> = {},
): { onUpdate: ReturnType<typeof vi.fn> } {
  const onUpdate = vi.fn().mockResolvedValue(undefined)
  render(
    <SettingsPanel
      settings={{ ...baseSettings, ...overrides }}
      onUpdate={onUpdate}
      onBack={vi.fn()}
      shortcutDisplayPlatform={platform}
    />,
  )
  return { onUpdate }
}

describe('SettingsPanel 唤起快捷键 — 显示写法', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('mac:非编辑态显示符号写法 ⌥V,原始存储串不出现', () => {
    renderPanel('mac')
    expect(screen.getByText('⌥V')).toBeInTheDocument()
    expect(screen.queryByText('Alt+KeyV')).toBeNull()
  })

  it('other:非编辑态显示 Alt+V,原始存储串与符号写法都不出现', () => {
    renderPanel('other')
    expect(screen.getByText('Alt+V')).toBeInTheDocument()
    expect(screen.queryByText('Alt+KeyV')).toBeNull()
    expect(screen.queryByText('⌥V')).toBeNull()
  })

  it('mac:CommandOrControl+Shift+V 显示为 ⇧⌘V', () => {
    renderPanel('mac', { shortcut: 'CommandOrControl+Shift+V' })
    expect(screen.getByText('⇧⌘V')).toBeInTheDocument()
  })

  it('mac:编辑态空态显示占位「按下快捷键…」+ 确定禁用,录入后占位消失', async () => {
    const user = userEvent.setup()
    renderPanel('mac')
    await user.click(screen.getByText('⌥V'))
    expect(screen.getByText('按下快捷键…')).toBeInTheDocument()
    expect(screen.getByText('确定')).toBeDisabled()
    await user.keyboard('{Alt>}v{/Alt}')
    expect(screen.queryByText('按下快捷键…')).toBeNull()
    expect(screen.getByText('⌥V')).toBeInTheDocument()
  })

  it('mac:录入 Alt+V 后显示 ⌥V,保存的仍是存储写法 Alt+KeyV', async () => {
    const user = userEvent.setup()
    const { onUpdate } = renderPanel('mac')
    await user.click(screen.getByText('⌥V'))
    // code: 'KeyV' + altKey: true → 存储串 Alt+KeyV
    await user.keyboard('{Alt>}v{/Alt}')
    expect(screen.getByText('⌥V')).toBeInTheDocument()
    expect(screen.queryByText('Alt+KeyV')).toBeNull()
    await user.click(screen.getByText('确定'))
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith({ ...baseSettings, shortcut: 'Alt+KeyV' }),
    )
  })

  it('other:录入后显示 Alt+V,保存的仍是存储写法 Alt+KeyV', async () => {
    const user = userEvent.setup()
    const { onUpdate } = renderPanel('other')
    await user.click(screen.getByText('Alt+V'))
    await user.keyboard('{Alt>}v{/Alt}')
    expect(screen.getByText('Alt+V')).toBeInTheDocument()
    expect(screen.queryByText('Alt+KeyV')).toBeNull()
    expect(screen.queryByText('⌥V')).toBeNull()
    await user.click(screen.getByText('确定'))
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith({ ...baseSettings, shortcut: 'Alt+KeyV' }),
    )
  })
})

describe('SettingsPanel 唤起快捷键 — macOS 冲突提示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('mac:冲突提示那行字出现', () => {
    renderPanel('mac')
    expect(screen.getByText(SHORTCUT_CONFLICT_HINT)).toBeInTheDocument()
  })

  it('other:冲突提示不出现', () => {
    renderPanel('other')
    expect(screen.queryByText(SHORTCUT_CONFLICT_HINT)).toBeNull()
  })

  it('提示文案逐字锁定(全角问号与逗号)', () => {
    expect(SHORTCUT_CONFLICT_HINT).toBe('按了没反应？可能与其它应用的快捷键冲突，换一组试试')
  })

  it('mac:编辑态提示仍在', async () => {
    const user = userEvent.setup()
    renderPanel('mac')
    await user.click(screen.getByText('⌥V'))
    expect(screen.getByText(SHORTCUT_CONFLICT_HINT)).toBeInTheDocument()
  })

  it('现状守护:原有说明文字还在;mac 下提示行全页恰好 1 个(只有快捷键这一行有)', () => {
    renderPanel('mac')
    expect(screen.getByText('全局快捷键,随时唤起/隐藏窗口')).toBeInTheDocument()
    expect(screen.getAllByTestId('setting-row-hint')).toHaveLength(1)
  })
})
