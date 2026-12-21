/**
 * 类型筛选口径共用用例表(数据,无依赖)。
 *
 * 同一个筛选口径在仓里有三份实现,本表给其中两份 TS 实现喂同一组输入与期望,
 * 保证有意改口径时两处同步:
 * - 生产 hook:src/hooks/useClipboardItems.ts 的 matchesKindFilter(自带空筛选短路:空 = 恒命中)
 * - 测试底座假后端:src/test/spotlightTestKit.tsx 的 matchesKinds(同样自带空筛选短路,
 *   与后端「空 Vec = 不过滤」一致)
 * 第三份是 Rust storage/items.rs::kind_where,与上两份同口径(None / 空 = 不过滤;
 * 普通值要求条目无子类型;subtype: 前缀比 contentSubtype;各条件任一命中即命中),
 * 本表不改它,仅供人工对照。
 */

import type { ClipboardItem } from '@core/types'

/** 一行用例:给定条目(口径只涉及这两个字段)与筛选值列表,期望是否命中 */
export interface KindFilterCase {
  /** 用例名(it.each 测试标题用) */
  name: string
  /** 被判定的条目(只含口径涉及的两个字段) */
  item: Pick<ClipboardItem, 'contentKind' | 'contentSubtype'>
  /** 筛选值列表;空数组 = 不过滤(恒命中) */
  kinds: string[]
  /** 期望:条目是否命中 */
  expected: boolean
}

export const KIND_FILTER_CASES: KindFilterCase[] = [
  {
    name: '普通值命中:条目无子类型,kinds 含同名普通值',
    item: { contentKind: 'text' },
    kinds: ['text'],
    expected: true,
  },
  {
    name: '普通值不命中:条目有子类型(link),kinds 只含普通值 text(链接不算普通「文字」)',
    item: { contentKind: 'text', contentSubtype: 'link' },
    kinds: ['text'],
    expected: false,
  },
  {
    name: '普通值不命中:contentKind 不同(image ≠ text)',
    item: { contentKind: 'image' },
    kinds: ['text'],
    expected: false,
  },
  {
    name: 'subtype:xxx 命中:子类型相等(link)',
    item: { contentKind: 'text', contentSubtype: 'link' },
    kinds: ['subtype:link'],
    expected: true,
  },
  {
    name: 'subtype:xxx 不命中:子类型不同(markdown ≠ link)',
    item: { contentKind: 'text', contentSubtype: 'markdown' },
    kinds: ['subtype:link'],
    expected: false,
  },
  {
    name: 'subtype:xxx 只比子类型,不看 contentKind',
    item: { contentKind: 'image', contentSubtype: 'link' },
    kinds: ['subtype:link'],
    expected: true,
  },
  {
    name: '空筛选 = 不过滤,恒命中',
    item: { contentKind: 'image' },
    kinds: [],
    expected: true,
  },
  {
    name: '多个筛选值:任一命中即命中(image 不中但 subtype:link 中)',
    item: { contentKind: 'text', contentSubtype: 'link' },
    kinds: ['image', 'subtype:link'],
    expected: true,
  },
]
