/**
 * PanelFooter 组件测试
 *
 * 纯展示组件:底栏键位提示是快捷键的唯一说明书(文案改了字,按提示的键就不知所措),
 * 版本号取自全局常量;有操作错误时左侧整块换成错误文案——错误必须挤掉键位提示,
 * 用户才能第一时间看到刚才哪步操作失败了。
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'

import { PanelFooter } from '@components/spotlight/PanelFooter'
import { APP_VERSION } from '@core/constants'

describe('PanelFooter', () => {
  it('actionError 为 null:键位提示每一段都在(↑↓ 导航 / ⏎ 与 双击 回填 / ⌫ 删除 / P 置顶 / / 搜索),版本号是 v+APP_VERSION', () => {
    render(<PanelFooter actionError={null} />)

    // 各键帽(每个 kbd 的文本就是键名)
    expect(screen.getByText('↑↓')).toBeInTheDocument()
    expect(screen.getByText('⏎')).toBeInTheDocument()
    expect(screen.getByText('双击')).toBeInTheDocument()
    expect(screen.getByText('⌫')).toBeInTheDocument()
    expect(screen.getByText('P')).toBeInTheDocument()
    expect(screen.getByText('/')).toBeInTheDocument()
    // 键帽之间的动作词(挂在提示整块 span 里)
    const hint = screen.getByText('↑↓').closest('span')
    expect(hint).not.toBeNull()
    for (const word of ['导航', '回填', '删除', '置顶', '搜索']) {
      expect(hint?.textContent).toContain(word)
    }
    expect(screen.getByText(`v${APP_VERSION}`)).toBeInTheDocument()
    // 没有错误时自然也没有错误文案位
    expect(screen.queryByText('已回填，但隐藏窗口失败：测试')).not.toBeInTheDocument()
  })

  it('actionError 有值:左侧是那句错误文案,键位提示不显示,版本号仍在', () => {
    render(<PanelFooter actionError="已回填，但隐藏窗口失败：测试" />)

    expect(screen.getByText('已回填，但隐藏窗口失败：测试')).toBeInTheDocument()
    expect(screen.queryByText('↑↓')).not.toBeInTheDocument()
    expect(screen.queryByText('双击')).not.toBeInTheDocument()
    expect(screen.getByText(`v${APP_VERSION}`)).toBeInTheDocument()
  })

  it('六处键帽 kbd 共用的类名逐字不变(键帽之间的间距是用户看得见的东西;守护用例必须钉字面量,引用常量则常量改了照样绿)', () => {
    const { container } = render(<PanelFooter actionError={null} />)
    const kbds = Array.from(container.querySelectorAll('span kbd'))
    expect(kbds).toHaveLength(6)
    for (const kbd of kbds) {
      expect(kbd.className).toBe('mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text')
    }
  })
})
