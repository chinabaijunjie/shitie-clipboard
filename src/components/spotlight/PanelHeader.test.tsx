/**
 * PanelHeader 组件测试
 *
 * 纯展示组件:设置齿轮是进设置页的常驻入口(丢了就再也打不开设置页),按无障碍名字找到它、
 * 断言 title 与点击回调;无边框窗口靠顶栏的 data-tauri-drag-region 才拖得动(属性丢了窗口就拖不动);
 * 状态位只透传不加工(label 原样出现在界面上)。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { PanelHeader } from '@components/spotlight/PanelHeader'
import type { StatusIndicator } from '@components/spotlight/status'

const readyStatus: StatusIndicator = { kind: 'ready', label: '后端就绪' }

describe('PanelHeader', () => {
  it('设置按钮按无障碍名字「设置」可找到,带 title="设置",点一下 onOpenSettings 恰好调一次', async () => {
    const user = userEvent.setup()
    const onOpenSettings = vi.fn()
    render(<PanelHeader status={readyStatus} onOpenSettings={onOpenSettings} />)

    const button = screen.getByRole('button', { name: '设置' })
    expect(button).toHaveAttribute('title', '设置')
    await user.click(button)
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('顶栏根元素与标题 span 都带 data-tauri-drag-region(整条顶栏可拖动窗口)', () => {
    render(<PanelHeader status={readyStatus} onOpenSettings={() => {}} />)

    const title = screen.getByText('拾贴')
    expect(title).toHaveAttribute('data-tauri-drag-region', 'true')
    // 标题 span 的直接父元素就是顶栏根元素
    const root = title.parentElement
    expect(root).not.toBeNull()
    expect(root).toHaveAttribute('data-tauri-drag-region', 'true')
  })

  it('status 原样交给状态位:kind=ready 时界面出现「后端就绪」', () => {
    render(<PanelHeader status={readyStatus} onOpenSettings={() => {}} />)

    // ready 呈现为状态圆点,文案挂在 title 属性上
    expect(screen.getByTitle('后端就绪')).toBeInTheDocument()
  })
})
