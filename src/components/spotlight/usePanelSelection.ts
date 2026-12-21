/**
 * usePanelSelection — 列表选中状态 hook。
 *
 * 管什么:选中的条目 id、由 id 现算的下标与条目、列表被整体换掉后的回落补选。
 * 为什么单独放:「选中只存 id」的口径与回落时机自成一块,列表渲染、键盘导航、呼出复位共用。
 */
import { useEffect, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'

import type { ClipboardItem } from '@core/types'

export function usePanelSelection(items: ClipboardItem[]): {
  selectedId: number | null
  setSelectedId: Dispatch<SetStateAction<number | null>>
  selectedIndex: number
  selectedItem: ClipboardItem | null
} {
  // 选中状态只存「条目 id」:列表重排(置顶/回填前置/新条目插入/删除)时,
  // 选中的自然是同一条;null = 无选中行(呼出复位后的瞬态,或列表为空;非空列表会被下方回落 effect 自动补选第 0 条)。
  const [selectedId, setSelectedId] = useState<number | null>(null)
  // 下标由 id 现算(每个渲染):选中 id 不在列表里 → -1(无选中行)。右侧预览、ClipboardList 都用它。
  const selectedIndex = selectedId === null ? -1 : items.findIndex((it) => it.id === selectedId)
  // 右侧预览区:当前选中条目 + 应展示文本(title 被截断的超长条目自动拉全文)
  const selectedItem = selectedIndex >= 0 ? (items[selectedIndex] ?? null) : null
  // 列表被整体换掉之后(搜索/筛选/清除搜索/重新加载/首次加载)的选中回落:
  // 列表非空 且 当前没有选中行(selectedId 为 null,或选中的 id 不在新列表)→ 选中第 0 条;
  // 选中的 id 还在新列表 → 不动;列表为空 → 选中状态原样留着(此刻没有选中行,等列表回来再按本规则判)。
  // 删除不走这里:删除的选中跟随由 handleDelete 在删除前取好的邻居负责。
  useEffect(() => {
    if (selectedIndex >= 0) return
    if (items.length === 0) return
    setSelectedId(items[0].id)
  }, [items, selectedIndex])
  return { selectedId, setSelectedId, selectedIndex, selectedItem }
}
