/**
 * TypeFilterRow 组件测试
 *
 * 纯展示组件:六个筛选按钮是「按类型缩小历史范围」的唯一入口(标签文字或顺序乱了,用户找不到入口);
 * 选中态 bg-primary 是「当前筛着哪类」的唯一可见反馈(丢了就分不清筛没筛);
 * 点按只上报 filter 值、自己不记状态(切换决策在容器 handleToggleKind,这里记状态会跟容器打架)。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { TypeFilterRow } from '@components/spotlight/TypeFilterRow'

describe('TypeFilterRow', () => {
  it('六个按钮的文字与顺序:文字 / 图片 / 文件 / 混合 / 链接 / Markdown', () => {
    render(<TypeFilterRow kindFilter={[]} onToggleKind={() => {}} />)

    const labels = screen.getAllByRole('button').map((b) => b.textContent)
    expect(labels).toEqual(['文字', '图片', '文件', '混合', '链接', 'Markdown'])
  })

  it('kindFilter 含 text 时只有「文字」按钮带 bg-primary;kindFilter 为空时都不带', () => {
    const { unmount } = render(<TypeFilterRow kindFilter={['text']} onToggleKind={() => {}} />)
    const buttons = screen.getAllByRole('button')
    expect(buttons[0]).toHaveClass('bg-primary')
    for (const b of buttons.slice(1)) {
      expect(b).not.toHaveClass('bg-primary')
    }
    unmount()

    render(<TypeFilterRow kindFilter={[]} onToggleKind={() => {}} />)
    for (const b of screen.getAllByRole('button')) {
      expect(b).not.toHaveClass('bg-primary')
    }
  })

  it('点「图片」上报 image、点「链接」上报 subtype:link;同一按钮连点两次都上报同一个值(组件不记状态)', async () => {
    const user = userEvent.setup()
    const onToggleKind = vi.fn()
    render(<TypeFilterRow kindFilter={['image']} onToggleKind={onToggleKind} />)

    await user.click(screen.getByRole('button', { name: '图片' }))
    await user.click(screen.getByRole('button', { name: '图片' }))
    await user.click(screen.getByRole('button', { name: '链接' }))

    expect(onToggleKind).toHaveBeenCalledTimes(3)
    expect(onToggleKind).toHaveBeenNthCalledWith(1, 'image')
    expect(onToggleKind).toHaveBeenNthCalledWith(2, 'image')
    expect(onToggleKind).toHaveBeenNthCalledWith(3, 'subtype:link')
  })
})
