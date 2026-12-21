/**
 * 键盘导航纯逻辑 — 选中下标计算与修饰键判别。
 *
 * 管什么:nextIndex(循环导航的目标下标)与 hasCommandModifier(⌘/⌃/⌥ 判别)两个纯函数。
 * 为什么单独放:键盘交互的边界规则可脱离 React 单测,组件只消费结果。
 */

/**
 * 计算键盘导航后的新索引(纯函数,可单测)。
 *
 * - 方向 -1 = 上,方向 +1 = 下
 * - 循环:到顶按上 → 跳到底;到底按下 → 跳到顶
 * - 空列表 → 始终 -1
 */
export function nextIndex(current: number, direction: -1 | 1, length: number): number {
  if (length === 0) return -1
  // (current + direction) 模 length,处理负数(上到顶循环到底)
  return ((current + direction) % length + length) % length
}

/** 按键是否带着 ⌘ / ⌃ / ⌥(⇧ 不算:大写 P 靠它)。带这些修饰键时,删除 / 回填 / 置顶不响应 */
export function hasCommandModifier(mods: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
}): boolean {
  return mods.metaKey || mods.ctrlKey || mods.altKey
}
