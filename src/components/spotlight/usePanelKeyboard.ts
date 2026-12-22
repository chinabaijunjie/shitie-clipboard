/**
 * usePanelKeyboard — 键盘交互 hook。
 *
 * 管什么:window keydown 的分派——搜索框聚焦分支(Esc 两段式 / ↓↑ / 回车)与列表分支
 * (↑↓ 导航、回车回填、⌫ 删除、P 置顶、/ 聚焦搜索、Esc 隐藏)。
 * 为什么单独放:按键分派规则自成一块,组件不再直接管键盘。
 */
import { useEffect } from 'react'
import type { RefObject } from 'react'

import { nextIndex, hasCommandModifier } from './keyboard'
import type { ClipboardItem } from '@core/types'

export interface PanelKeyboardDeps {
  items: ClipboardItem[]
  selectedIndex: number
  searchText: string
  hasMore: boolean
  searchInputRef: RefObject<HTMLInputElement>
  setSelectedId: (id: number | null) => void
  setSearchText: (text: string) => void
  handleCopyBack: (id: number) => Promise<void>
  handleDelete: (id: number) => Promise<void>
  handleTogglePin: (id: number) => Promise<void>
  hidePanel: () => void
  loadMore: () => Promise<void>
}

export function usePanelKeyboard(deps: PanelKeyboardDeps): void {
  const {
    items,
    selectedIndex,
    searchText,
    hasMore,
    searchInputRef,
    setSelectedId,
    setSearchText,
    handleCopyBack,
    handleDelete,
    handleTogglePin,
    hidePanel,
    loadMore,
  } = deps
  useEffect(() => {
    // 当前选中条目由下标现算(与 usePanelSelection 同式):它是 items / selectedIndex 的派生值,
    // 不会单独变化,所以不再作为属性传入、也不进依赖数组;items.length 与 items 重复,一并去掉。
    // 监听仍随下方依赖数组的任一项变化重挂(含 searchText 与各回调)。
    const selectedItem = selectedIndex >= 0 ? (items[selectedIndex] ?? null) : null
    // ↑↓ 移动选中(聚焦/非聚焦分支共用):nextIndex 算新下标 → 存对应条目的 id
    const moveSelection = (direction: -1 | 1) => {
      // loadMore 副作用移出 setState updater(updater 需纯函数,StrictMode 下会双调)
      const next = nextIndex(selectedIndex, direction, items.length)
      setSelectedId(items[next]?.id ?? null)
      // 只在向下且接近已加载尾部(剩 3 条内)→ 预加载下一页,保证连续导航不断档
      if (direction === 1 && hasMore && next >= items.length - 3) void loadMore()
    }
    // 搜索框聚焦时:Esc 两段式;↓ / ↑ 失焦并移动选中;回车回填;其余交给输入框
    const handleSearchFocusedKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (searchText) {
          setSearchText('')
          searchInputRef.current?.blur()
        } else {
          hidePanel()
        }
      }
      // ↓ / ↑:先失焦(焦点交给列表,后续按键按非聚焦分支处理),再用同一套算法移动选中;列表空时不动
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (items.length === 0) return
        e.preventDefault()
        searchInputRef.current?.blur()
        moveSelection(e.key === 'ArrowDown' ? 1 : -1)
      }
      // 回车:列表空 → 不动;有选中 → 回填选中;无选中 → 回填结果第 0 条并设为选中
      else if (e.key === 'Enter') {
        if (hasCommandModifier(e)) return // ⌘/⌃/⌥+回车不回填(全局快捷键常占用)
        if (items.length === 0) return
        e.preventDefault()
        const target = selectedItem ?? items[0]
        if (!target) return
        if (!selectedItem) setSelectedId(target.id)
        void handleCopyBack(target.id)
      }
      // 其余按键照旧交给输入框(打字、Tab 等),不触发任何动作
    }
    // 非搜索框聚焦:列表导航 + / 聚焦搜索 + Esc 隐藏
    const handleListKey = (e: KeyboardEvent) => {
      switch (e.key) {
        case '/':
          e.preventDefault()
          searchInputRef.current?.focus()
          break
        case 'Escape':
          e.preventDefault()
          hidePanel()
          break
        case 'ArrowUp':
          if (items.length === 0) return
          e.preventDefault()
          moveSelection(-1)
          break
        case 'ArrowDown':
          if (items.length === 0) return
          e.preventDefault()
          moveSelection(1)
          break
        case 'Enter':
          if (hasCommandModifier(e)) return // ⌘/⌃/⌥+回车不回填
          if (items.length === 0) return
          e.preventDefault()
          if (selectedItem) void handleCopyBack(selectedItem.id)
          break
        case 'Backspace':
        case 'Delete':
          if (hasCommandModifier(e)) return // ⌘/⌃/⌥+⌫ 不删(误触删条目最疼)
          if (items.length === 0) return
          e.preventDefault()
          if (selectedItem) void handleDelete(selectedItem.id)
          break
        case 'p':
        case 'P':
          if (hasCommandModifier(e)) return // ⌘/⌃/⌥+P 不置顶(⇧ 放行:大写 P 靠它)
          if (items.length === 0) return
          e.preventDefault()
          if (selectedItem) void handleTogglePin(selectedItem.id)
          break
      }
    }
    const onKey = (e: KeyboardEvent) => {
      const searchFocused = document.activeElement === searchInputRef.current
      if (searchFocused) {
        handleSearchFocusedKey(e)
        return
      }
      handleListKey(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, searchText, selectedIndex, handleCopyBack, handleDelete, handleTogglePin, hidePanel, hasMore, loadMore])
}
