/**
 * 触底提示文案 — 列表底部加载状态提示行的纯函数。
 *
 * 管什么:listHint(按「加载中 > 下一页加载失败 > 还有下一页 > 已加载全部」的顺序
 * 算出触底提示行的文案)。
 * 为什么单独放:提示文案的判定顺序自成一块,可脱离 React 单测,面板只消费结果。
 */

/** 触底提示行用到的状态 */
export interface ListHintState {
  /** 正在加载下一页 */
  loadingMore: boolean
  /** 最近一次「加载下一页」失败 */
  loadMoreFailed: boolean
  /** 还有下一页 */
  hasMore: boolean
  /** 过滤口径下的命中总数 */
  total: number
}

/** 列表底部触底提示行的文案(纯函数,可单测)。判定顺序:加载中 > 下一页加载失败 > 还有下一页 > 已加载全部 */
export function listHint(state: ListHintState): string {
  if (state.loadingMore) return '加载中…'
  if (state.loadMoreFailed && state.hasMore) return '加载失败，下滑重试'
  if (state.hasMore) return '↓ 继续下滑加载更多'
  return `已加载全部 ${state.total} 条`
}
