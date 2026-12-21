/**
 * useScrollBottomHint 单测 — 「向下滚动查看更多」提示
 *
 * 三层:
 * - H-1 ~ H-4:纯函数 shouldShowScrollHint 的判定(内容放不下 / 没滚过 / 已滚过 / 阈值边界)
 * - H-5:测试环境里元素尺寸为 0 → 不显示、不抛错
 * - H-6:resize 显示 → scroll 消失 → 滚回顶部仍不显示(一次性,scrolledRef 不回退)
 *
 * mock 尺寸:Object.defineProperty 可配置 getter;事件用 dispatchEvent 包 act()。
 * React 18 把 scroll 列为 nonDelegatedEvents,直接在元素上挂 capture 监听,
 * 所以 `el.dispatchEvent(new Event('scroll'))` 能触发 React 的 onScroll 属性。
 * happy-dom 的 ResizeObserver 是空实现(observe 不触发回调),不会干扰本测试的
 * 三个重算时机(挂载 / window resize / onScroll)。
 */
import { act, render } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import {
  SCROLL_HINT_THRESHOLD_PX,
  shouldShowScrollHint,
  useScrollBottomHint,
} from './useScrollBottomHint'

describe('shouldShowScrollHint(纯函数)', () => {
  it('H-1 内容放得下(scrollHeight == clientHeight)→ false', () => {
    expect(
      shouldShowScrollHint(
        { scrollHeight: 400, clientHeight: 400, scrollTop: 0 },
        false,
      ),
    ).toBe(false)
  })

  it('H-2 内容比可视区高、没滚过 → true', () => {
    expect(
      shouldShowScrollHint(
        { scrollHeight: 800, clientHeight: 400, scrollTop: 0 },
        false,
      ),
    ).toBe(true)
  })

  it('H-3 已经滚过 → false(哪怕还剩很多)', () => {
    expect(
      shouldShowScrollHint(
        { scrollHeight: 800, clientHeight: 400, scrollTop: 0 },
        true,
      ),
    ).toBe(false)
  })

  it('H-4 离底不到阈值(剩 8px)→ false;剩 9px → true(阈值两侧都钉住)', () => {
    expect(SCROLL_HINT_THRESHOLD_PX).toBe(8)
    expect(
      shouldShowScrollHint(
        { scrollHeight: 408, clientHeight: 400, scrollTop: 0 },
        false,
      ),
    ).toBe(false)
    expect(
      shouldShowScrollHint(
        { scrollHeight: 409, clientHeight: 400, scrollTop: 0 },
        false,
      ),
    ).toBe(true)
  })
})

// ============================================================
// hook 行为(用 createElement 夹具把 ref 接到真元素上,保持 .ts 无 JSX)
// ============================================================

/** 夹具:hook 接在真 div 上(和 SettingsPanel 同款接法),提示状态用文本暴露 */
function Fixture(): ReturnType<typeof createElement> {
  const { ref, onScroll, hintVisible } = useScrollBottomHint()
  return createElement(
    'div',
    { ref, onScroll, 'data-testid': 'hook-fixture-scroll' },
    createElement('span', null, hintVisible ? 'hint-shown' : 'hint-hidden'),
  )
}

/** 把元素的三个尺寸 mock 成 getter(scrollTop 通过闭包盒子控制,可变) */
function mockScrollMetrics(
  el: Element,
  sizes: { scrollHeight: number; clientHeight: number },
  scrollTopBox: { value: number },
): void {
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => sizes.scrollHeight,
  })
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => sizes.clientHeight,
  })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTopBox.value,
  })
}

describe('useScrollBottomHint(hook)', () => {
  it('H-5 元素尺寸为 0(测试环境默认)→ 挂载后 hintVisible 为 false,不抛错', () => {
    // 场景 1:环境默认(happy-dom 带空 ResizeObserver stub)——挂载 recompute + resize 都按不显示处理
    const first = render(createElement(Fixture))
    expect(first.getByText('hint-hidden')).toBeInTheDocument()
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(first.getByText('hint-hidden')).toBeInTheDocument()
    first.unmount()
    // 场景 2:完全没有 ResizeObserver(typeof === 'undefined' 分支)——stub 掉再挂一份,同样不抛错
    vi.stubGlobal('ResizeObserver', undefined)
    const second = render(createElement(Fixture))
    expect(second.getByText('hint-hidden')).toBeInTheDocument()
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(second.getByText('hint-hidden')).toBeInTheDocument()
    second.unmount()
    vi.unstubAllGlobals()
  })

  it('H-6 resize 显示 → scroll 消失 → 滚回顶部仍不显示(一次性)', () => {
    const scrollTopBox = { value: 0 }
    const { getByTestId, getByText, queryByText } = render(createElement(Fixture))
    const el = getByTestId('hook-fixture-scroll')
    mockScrollMetrics(el, { scrollHeight: 800, clientHeight: 400 }, scrollTopBox)

    // 挂载时(未 mock 前真实尺寸全 0)→ false;mock 后派发 window resize → true
    expect(getByText('hint-hidden')).toBeInTheDocument()
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(getByText('hint-shown')).toBeInTheDocument()

    // 滚动(scrollTop 50)→ 提示消失
    act(() => {
      scrollTopBox.value = 50
      el.dispatchEvent(new Event('scroll'))
    })
    expect(queryByText('hint-shown')).toBeNull()
    expect(getByText('hint-hidden')).toBeInTheDocument()

    // 滚回顶部 → 仍不显示(提示是一次性的,scrolledRef 不回退)
    act(() => {
      scrollTopBox.value = 0
      el.dispatchEvent(new Event('scroll'))
    })
    expect(queryByText('hint-shown')).toBeNull()
    expect(getByText('hint-hidden')).toBeInTheDocument()
  })
})
