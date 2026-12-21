/**
 * useScrollBottomHint — 「下面还有内容但用户还没滚过」的提示判定
 *
 * 设置页是隐形细滚动条,窗口小的时候用户看不出下面还有内容。本 hook 判定:
 * 内容比可视区高(超出阈值)且用户从没滚过 → 显示「向下滚动查看更多」;
 * 用户一开始滚动(哪怕滚回顶部)或内容本来就放得下 → 不再显示(一次性)。
 *
 * 重算时机(都走同一个 recompute):
 * ① 挂载后;② window resize;③ 容器尺寸变化(有 ResizeObserver 才监听)。
 * 「滚过没有」放 ref 不进 state——它只翻真、不翻假,不该触发重渲染。
 *
 * 不抛错:拿不到元素 / 尺寸为 0(jsdom/happy-dom 默认)一律按「不显示」处理。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

/** 判定「下面还有没有内容」的阈值:剩余可滚距离不超过它就算到底了 */
export const SCROLL_HINT_THRESHOLD_PX = 8

export interface ScrollMetrics {
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly scrollTop: number
}

/** 是否显示提示:内容比可视区高(超出阈值)且用户还没滚过(纯函数,可单测) */
export function shouldShowScrollHint(metrics: ScrollMetrics, scrolled: boolean): boolean {
  if (scrolled) return false
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop > SCROLL_HINT_THRESHOLD_PX
}

/**
 * 给可滚动容器用:返回 ref、onScroll 和「提示是否显示」。
 * ref 的类型是 React 18 的 RefObject<HTMLDivElement>(current 同为 HTMLDivElement | null)。
 */
export function useScrollBottomHint(): {
  ref: React.RefObject<HTMLDivElement>
  onScroll: () => void
  hintVisible: boolean
} {
  const ref = useRef<HTMLDivElement>(null)
  // 「滚过没有」只翻真不翻假,放 ref:变化不需要重渲染,hintVisible 的重渲染自然会带上最新值
  const scrolledRef = useRef(false)
  const [hintVisible, setHintVisible] = useState(false)

  /** 从 ref 读三个尺寸重算一次;元素不存在或尺寸异常 → 不显示 */
  const recompute = useCallback(() => {
    const el = ref.current
    if (!el) {
      setHintVisible(false)
      return
    }
    const metrics: ScrollMetrics = {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
    }
    if (!Number.isFinite(metrics.scrollHeight) || !Number.isFinite(metrics.clientHeight)) {
      setHintVisible(false)
      return
    }
    setHintVisible(shouldShowScrollHint(metrics, scrolledRef.current))
  }, [])

  /** 挂到滚动容器 onScroll 上:第一次收到 scrollTop > 0 就把「滚过」钉成真,然后重算 */
  const onScroll = useCallback(() => {
    const el = ref.current
    if (el && el.scrollTop > 0) {
      scrolledRef.current = true
    }
    recompute()
  }, [recompute])

  // ① 挂载后先算一次(首帧就知道要不要提示)
  useEffect(() => {
    recompute()
  }, [recompute])

  // ② 窗口 resize(设置窗口尺寸变化会改变可视区高度)
  useEffect(() => {
    window.addEventListener('resize', recompute)
    return () => window.removeEventListener('resize', recompute)
  }, [recompute])

  // ③ 容器尺寸变化(设置项增删 / 内容加载后高度跳变)。测试环境没有这个 API 就跳过
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(recompute)
    observer.observe(el)
    return () => observer.disconnect()
  }, [recompute])

  return { ref, onScroll, hintVisible }
}
