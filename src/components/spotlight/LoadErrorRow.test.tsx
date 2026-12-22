/**
 * LoadErrorRow 组件测试 — 主列表加载失败行(红字 + 重试按钮)。
 *
 * 覆盖:
 * - 显示「加载失败:」+ 传入的 message(字面量)
 * - 点「重试」→ onRetry 恰好被调 1 次
 * - 按钮是 type="button"(不参与表单提交)
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import { LoadErrorRow } from './LoadErrorRow'

describe('LoadErrorRow(列表加载失败行)', () => {
  it('显示「加载失败:」+ 传入的 message', () => {
    render(<LoadErrorRow message="数据库打不开" onRetry={() => {}} />)
    expect(screen.getByText('加载失败:数据库打不开')).toBeInTheDocument()
  })

  it('点「重试」→ onRetry 恰好被调 1 次', () => {
    const onRetry = vi.fn()
    render(<LoadErrorRow message="数据库打不开" onRetry={onRetry} />)
    fireEvent.click(screen.getByTestId('list-retry'))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('按钮 type="button",文案是「重试」', () => {
    render(<LoadErrorRow message="数据库打不开" onRetry={() => {}} />)
    const button = screen.getByTestId('list-retry')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveTextContent('重试')
  })

  it('「重试」排在红字后面:同一 <p> 内、文案 span 在前按钮在后、<p> className 逐字不变', () => {
    render(<LoadErrorRow message="数据库打不开" onRetry={() => {}} />)
    const button = screen.getByTestId('list-retry')
    // 按钮的父元素就是那行红字 <p>(不是另起一行的并列元素)
    const row = button.parentElement
    expect(row?.tagName).toBe('P')
    // className 逐字等于原错误分支的 <p>(一个字不改)
    expect(row?.className).toBe('py-8 text-center text-xs text-destructive')
    // 子元素恰好两个:文案 span 在前、重试按钮在后
    expect(row?.children).toHaveLength(2)
    expect(row?.children[0]?.tagName).toBe('SPAN')
    expect(row?.children[0]).toHaveTextContent('加载失败:数据库打不开')
    expect(row?.children[1]).toBe(button)
  })
})
