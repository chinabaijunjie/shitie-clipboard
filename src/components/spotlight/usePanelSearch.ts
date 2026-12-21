/**
 * usePanelSearch — 搜索词状态 hook。
 *
 * 管什么:搜索框文本状态 + 300ms 防抖触发一次 search。
 * 为什么单独放:防抖节奏是独立的输入侧关注点,组件只读写文本。
 */
import { useEffect, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'

export function usePanelSearch(search: (query: string) => Promise<void>): { searchText: string; setSearchText: Dispatch<SetStateAction<string>> } {
  const [searchText, setSearchText] = useState('')
  // 搜索:searchText 变化后 debounce 300ms 触发(避免每次按键都查询)
  useEffect(() => {
    const handle = window.setTimeout(() => {
      void search(searchText)
    }, 300)
    return () => window.clearTimeout(handle)
  }, [searchText, search])
  return { searchText, setSearchText }
}
