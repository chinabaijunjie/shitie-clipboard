/**
 * ClipboardList 组件测试
 *
 * 行高统一回归 —— 选中不展开三行 / 图片不放大,
 * 完整内容由右侧预览面板展示。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(图片条目用)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

import { ClipboardList, previewText } from '@components/ClipboardList'
import type { ClipboardItem } from '@core/types'

/** 最小可用条目 fixture(可选字段按需覆盖) */
function makeItem(overrides: Partial<ClipboardItem> = {}): ClipboardItem {
  return {
    id: 1,
    firstCopiedAt: 1728800000000,
    lastCopiedAt: 1728800000000,
    copyCount: 1,
    title: '示例文本',
    contentKind: 'text',
    pinned: false,
    ...overrides,
  }
}

describe('previewText(单行截断纯函数)', () => {
  it('短文本原样返回,不加省略号', () => {
    expect(previewText('短文本')).toBe('短文本')
  })

  it('超长文本截断到 60 字符并加省略号', () => {
    const long = 'a'.repeat(100)
    const result = previewText(long)
    expect(result).toBe('a'.repeat(60) + '…')
  })

  it('恰好 60 字符不加省略号', () => {
    const exact = 'b'.repeat(60)
    expect(previewText(exact)).toBe(exact)
  })

  it('空文本返回占位符', () => {
    expect(previewText('')).toBe('<空>')
  })
})

describe('ClipboardList 行高统一(选中不展开)', () => {
  it('选中态文字仍单行截断(无 line-clamp-3 / whitespace-normal)', () => {
    const long = 'x'.repeat(100)
    render(
      <ClipboardList
        items={[makeItem({ title: long })]}
        selectedIndex={0}
      />,
    )
    const span = screen.getByText('x'.repeat(60) + '…')
    expect(span.className).toContain('whitespace-nowrap')
    expect(span.className).not.toContain('line-clamp-3')
    expect(span.className).not.toContain('whitespace-normal')
  })

  it('选中态仍高亮(仅变色,li 带 text-primary)', () => {
    render(
      <ClipboardList items={[makeItem()]} selectedIndex={0} />,
    )
    const li = screen.getByRole('listitem')
    expect(li.className).toContain('text-primary')
  })

  it('图片缩略图选中时仍为 20px(不放大到 h-10)', () => {
    const { container } = render(
      <ClipboardList
        items={[makeItem({
          contentKind: 'image',
          title: '图片 800×600',
          thumbPath: '/images/thumb/abc.png',
          imagePath: '/images/orig/abc.png',
        })]}
        selectedIndex={0}
      />,
    )
    // alt="" 的 img 无隐式 role(装饰图),直接 DOM 查询
    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    expect(img!.className).toContain('h-5')
    expect(img!.className).toContain('w-5')
    expect(img!.className).not.toContain('h-10')
    expect(img).toHaveAttribute('src', 'asset://mock/images/thumb/abc.png')
  })

  it('空列表渲染空态提示', () => {
    render(<ClipboardList items={[]} selectedIndex={-1} />)
    expect(screen.getByText('还没有复制记录')).toBeInTheDocument()
  })

  it('单击选中 / 双击回填回调触发', () => {
    const onSelect = vi.fn()
    const onCopyBack = vi.fn()
    render(
      <ClipboardList
        items={[makeItem()]}
        selectedIndex={0}
        onSelect={onSelect}
        onCopyBack={onCopyBack}
      />,
    )
    const li = screen.getByRole('listitem')
    fireEvent.click(li)
    expect(onSelect).toHaveBeenCalledWith(0)
    fireEvent.doubleClick(li)
    expect(onCopyBack).toHaveBeenCalledWith(0)
  })
})

describe('ClipboardList 图片 / 文件条目的次行路径', () => {
  it('图片条目次行:文本与 title 属性都是 imagePath,首行是尺寸 title', () => {
    const view = render(
      <ClipboardList
        items={[makeItem({
          contentKind: 'image',
          title: '图片 800×600',
          thumbPath: '/images/thumb/abc.png',
          imagePath: '/images/orig/abc.png',
        })]}
        selectedIndex={-1}
      />,
    )
    const pathSpan = screen.getByTitle('/images/orig/abc.png')
    expect(pathSpan.textContent).toBe('/images/orig/abc.png')
    expect(pathSpan.className).toContain('truncate')
    expect(pathSpan.className).toContain('text-[10px]')
    expect(screen.getByTitle('图片 800×600')).toBeInTheDocument()
    view.unmount()
  })

  it('文件条目次行:文本与 title 属性都是 fileUrl,首行是文件名 title', () => {
    const view = render(
      <ClipboardList
        items={[makeItem({ contentKind: 'file', title: '季度报表', fileUrl: '/files/report.pdf' })]}
        selectedIndex={-1}
      />,
    )
    const pathSpan = screen.getByTitle('/files/report.pdf')
    expect(pathSpan.textContent).toBe('/files/report.pdf')
    expect(pathSpan.className).toContain('truncate')
    expect(pathSpan.className).toContain('text-[10px]')
    expect(screen.getByTitle('季度报表')).toBeInTheDocument()
    view.unmount()
  })
})

describe('ClipboardList 图钉按钮(onTogglePin)', () => {
  // 传了 onTogglePin → 每行都渲染可点按钮;置顶/未置顶的 aria 状态各就各位
  it('传了 onTogglePin:已置顶行按钮 aria-label=取消置顶 + aria-pressed=true,未置顶行 aria-label=置顶 + aria-pressed=false', () => {
    render(
      <ClipboardList
        items={[makeItem({ id: 1, title: '已置顶条', pinned: true }), makeItem({ id: 2, title: '未置顶条' })]}
        selectedIndex={-1}
        onTogglePin={() => {}}
      />,
    )
    const unpinBtn = screen.getByRole('button', { name: '取消置顶' })
    expect(unpinBtn).toHaveAttribute('aria-pressed', 'true')
    const pinBtn = screen.getByRole('button', { name: '置顶' })
    expect(pinBtn).toHaveAttribute('aria-pressed', 'false')
    // aria-pressed 必须是字符串字面量(React 对 true 会写成 aria-pressed="true")
    expect(unpinBtn.getAttribute('aria-pressed')).toBe('true')
    expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
  })

  // 点图钉只切置顶,不触发行的单击选中;双击图钉不触发回填(stopPropagation 两处)
  it('点图钉只调 onTogglePin(下标),不调 onSelect;双击图钉不调 onCopyBack', () => {
    const onSelect = vi.fn()
    const onCopyBack = vi.fn()
    const onTogglePin = vi.fn()
    render(
      <ClipboardList
        items={[makeItem({ id: 1, title: '甲' }), makeItem({ id: 2, title: '乙' })]}
        selectedIndex={-1}
        onSelect={onSelect}
        onCopyBack={onCopyBack}
        onTogglePin={onTogglePin}
      />,
    )
    // 点第二行(乙)的图钉
    fireEvent.click(screen.getAllByRole('button', { name: '置顶' })[1])
    expect(onTogglePin).toHaveBeenCalledTimes(1)
    expect(onTogglePin).toHaveBeenCalledWith(1)
    expect(onSelect).not.toHaveBeenCalled()

    // 双击同一颗图钉:onCopyBack 不得被行级 onDoubleClick 带出来
    fireEvent.doubleClick(screen.getAllByRole('button', { name: '置顶' })[1])
    expect(onCopyBack).not.toHaveBeenCalled()
    expect(onTogglePin).toHaveBeenCalledTimes(1) // doubleClick 不再额外触发单击回调

    // 行本身的单击选中仍照常工作(没被图钉的 stopPropagation 误伤)
    fireEvent.click(screen.getAllByRole('listitem')[0])
    expect(onSelect).toHaveBeenCalledWith(0)
  })

  // 没传 onTogglePin → 回到纯展示:无按钮,已置顶行仍是静态图钉 aria-label=已置顶
  it('没传 onTogglePin:不渲染任何按钮,已置顶行仍是静态图钉 aria-label=已置顶', () => {
    const { container } = render(
      <ClipboardList
        items={[makeItem({ id: 1, title: '已置顶条', pinned: true }), makeItem({ id: 2, title: '未置顶条' })]}
        selectedIndex={-1}
      />,
    )
    expect(screen.queryByRole('button')).toBeNull()
    // 静态图钉是带 aria-label 的 svg(lucide 图标),用属性选择器查
    expect(container.querySelector('[aria-label="已置顶"]')).not.toBeNull()
  })

  // 琥珀色走主题 CSS 变量 --badge-gold,深浅两个主题取值不同(浅色主题取更深的金色),style 里不出现硬编码色值
  it('图钉按钮与已置顶图标的 style 用 var(--badge-gold)', () => {
    const withToggle = render(
      <ClipboardList
        items={[makeItem({ id: 1, title: '已置顶条', pinned: true }), makeItem({ id: 2, title: '未置顶条' })]}
        selectedIndex={-1}
        onTogglePin={() => {}}
      />,
    )
    const unpinBtn = screen.getByRole('button', { name: '取消置顶' })
    expect(unpinBtn.getAttribute('style')).toContain('color: var(--badge-gold)')
    expect(unpinBtn.getAttribute('style')).toContain('fill: var(--badge-gold)')
    const pinBtn = screen.getByRole('button', { name: '置顶' })
    // 未置顶行:color 走变量,fill 保持 none
    expect(pinBtn.getAttribute('style')).toContain('color: var(--badge-gold)')
    expect(pinBtn.getAttribute('style')).toContain('fill: none')
    expect(pinBtn.getAttribute('style')).not.toContain('#e8c87a')
    withToggle.unmount()

    const staticView = render(
      <ClipboardList items={[makeItem({ id: 1, title: '已置顶条', pinned: true })]} selectedIndex={-1} />,
    )
    const staticPin = staticView.container.querySelector('[aria-label="已置顶"]')
    expect(staticPin).not.toBeNull()
    expect(staticPin!.getAttribute('style')).toContain('color: var(--badge-gold)')
    expect(staticPin!.getAttribute('style')).toContain('fill: var(--badge-gold)')
    expect(staticPin!.getAttribute('style')).not.toContain('#e8c87a')
    staticView.unmount()
  })
})
