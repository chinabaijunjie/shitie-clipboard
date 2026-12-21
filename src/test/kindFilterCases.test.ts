/**
 * 类型筛选口径共用用例表(kindFilterCases)的双份消费:
 * - 生产 hook 的 matchesKindFilter:整表直喂。
 * - 测试底座假后端的 matchesKinds:整表直喂(两份实现都自带空筛选短路,空 = 恒命中)。
 * 另有一条边界一致性用例:假后端 handle 收到 kinds: [] 同样放行全部条目,与真后端
 * 「空 Vec = 不过滤」(storage/items.rs::kind_where 的 None/空短路 + commands 层
 * kinds.filter(|ks| !ks.is_empty()))一致。
 *
 * 两份实现共用同一张表:有意调整口径时改 kindFilterCases.ts 一处,两侧同时被约束。
 */
import { beforeEach, describe, expect, it } from 'vitest'

import { matchesKindFilter } from '@hooks/useClipboardItems'

import { KIND_FILTER_CASES } from './kindFilterCases'
import { fakeBackend, makeItem, matchesKinds, resetFakeBackend } from './spotlightTestKit'

describe('matchesKindFilter(生产 hook 的类型筛选口径,整表直喂)', () => {
  it.each(KIND_FILTER_CASES)('$name', ({ item, kinds, expected }) => {
    expect(matchesKindFilter(item, kinds)).toBe(expected)
  })
})

describe('matchesKinds(测试底座假后端的类型筛选口径,同一张表)', () => {
  beforeEach(resetFakeBackend)

  it.each(KIND_FILTER_CASES)('$name', ({ item, kinds, expected }) => {
    expect(matchesKinds(makeItem(1, '条目', item), kinds)).toBe(expected)
  })

  it('空筛选在假后端边界同样不过滤:handle 收到 kinds: [] 返回全部条目', () => {
    // lastCopiedAt 递减 → 后端排序口径下顺序固定 [1, 2]
    fakeBackend.state.items = [
      makeItem(1, '甲', { lastCopiedAt: 1728800000200 }),
      makeItem(2, '乙', { contentKind: 'image', lastCopiedAt: 1728800000100 }),
    ]

    const page = fakeBackend.handle('list_items', { kinds: [] }) as { items: Array<{ id: number }> }
    expect(page.items.map((it) => it.id)).toEqual([1, 2])
  })
})
