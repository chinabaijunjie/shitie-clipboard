/**
 * listHint 单测 — 触底提示文案(纯函数)
 *
 * 测试覆盖(随写随测 §1.22):
 * - 四种结果各一条:加载中 / 加载失败 / 还有下一页 / 已加载全部
 * - 判定顺序钉死:加载失败但没有下一页 → 显示「已加载全部 N 条」
 */
import { describe, expect, it } from 'vitest'

import { listHint } from './listHint'

describe('listHint(触底提示文案)', () => {
  it('正在加载下一页 → 加载中…', () => {
    expect(listHint({ loadingMore: true, loadMoreFailed: false, hasMore: true, total: 63 })).toBe('加载中…')
  })

  it('下一页加载失败且还有下一页 → 加载失败，下滑重试', () => {
    expect(listHint({ loadingMore: false, loadMoreFailed: true, hasMore: true, total: 63 })).toBe('加载失败，下滑重试')
  })

  it('还有下一页(不在加载、没失败) → ↓ 继续下滑加载更多', () => {
    expect(listHint({ loadingMore: false, loadMoreFailed: false, hasMore: true, total: 63 })).toBe('↓ 继续下滑加载更多')
  })

  it('没有下一页 → 已加载全部 N 条(total 用具体数)', () => {
    expect(listHint({ loadingMore: false, loadMoreFailed: false, hasMore: false, total: 63 })).toBe('已加载全部 63 条')
  })

  it('加载失败但没有下一页 → 显示「已加载全部 N 条」(钉住判定顺序:失败分支要求 hasMore)', () => {
    expect(listHint({ loadingMore: false, loadMoreFailed: true, hasMore: false, total: 63 })).toBe('已加载全部 63 条')
  })
})
