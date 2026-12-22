/**
 * usePanelActions — 面板动作 hook(回填 / 删除 / 置顶 / 隐藏面板)。
 *
 * 管什么:四个动作回调,连同「置顶条目不能删」的提示文案与 ITEM_PINNED 判别。
 * 为什么单独放:动作语义与失败提示自成一块,键盘 / 列表两个调用方共用。
 */
import { useCallback } from 'react'

import { call, InvokeError, InvokeErrorCode } from '@core/api'
import { hideWindow } from '@core/window'
import { toErrorMessage } from '@core/utils'
import type { ClipboardItem } from '@core/types'

/** 置顶条目删除拦截提示(置顶条目不允许删除)。前端预判与后端 ITEM_PINNED 兜底显示同一句 */
const PINNED_DELETE_HINT = '置顶条目不能删除，先按 P 取消置顶'

/**
 * 删除失败的错误是否为「条目已置顶」(存储层兜底返回 ITEM_PINNED)。
 * 抽成小纯函数:instanceof 判别不散落在 handler 里。
 */
function isPinnedDeleteError(e: unknown): boolean {
  return e instanceof InvokeError && e.code === InvokeErrorCode.ITEM_PINNED
}

export interface PanelActionsDeps {
  items: ClipboardItem[]
  searchText: string
  showActionError: (msg: string) => void
  moveToFront: (id: number) => void
  deleteItem: (id: number) => Promise<void>
  togglePin: (id: number) => Promise<void>
  setSelectedId: (id: number | null) => void
  setSearchText: (text: string) => void
}

export function usePanelActions(deps: PanelActionsDeps): {
  hidePanel: () => void
  handleCopyBack: (id: number) => Promise<void>
  handleDelete: (id: number) => Promise<void>
  handleTogglePin: (id: number) => Promise<void>
} {
  const { items, searchText, showActionError, moveToFront, deleteItem, togglePin, setSelectedId, setSearchText } = deps
  // 隐藏面板(Esc 的两个分支共用):失败必须接住并提示——按 Esc 没反应又没有提示,
  // 比失败本身更让人困惑;口径与删除 / 置顶失败一致(console.error + 底栏提示)
  const hidePanel = useCallback(() => {
    hideWindow().catch((e: unknown) => {
      console.error('[hide_window] 失败:', e)
      showActionError(`隐藏窗口失败:${toErrorMessage(e)}`)
    })
  }, [showActionError])
  // 回填选中条目(按 id 找条目,取不到早退)
  const handleCopyBack = useCallback(
    async (id: number) => {
      const item = items.find((it) => it.id === id)
      if (!item) return
      try {
        await call<string>('copy_back', { id: item.id })
      } catch (e) {
        // UI 层给用户友好提示(§8「绝不静默吞错」),保留 console.error 供调试
        console.error('[copy_back] 失败:', e)
        showActionError(`回填失败:${toErrorMessage(e)}`)
        return
      }
      // 回填成功后 → 前置该 item(移到最前)+ 隐藏窗口
      moveToFront(item.id)
      // 搜索模式下回填:清空搜索(回退全列表)
      if (searchText) {
        setSearchText('')
      }
      // 隐藏失败单独提示:此刻剪贴板已改写成功,报「回填失败」会误导用户再按一次
      try {
        await hideWindow()
      } catch (e) {
        console.error('[hide_window] 失败:', e)
        showActionError(`已回填，但隐藏窗口失败:${toErrorMessage(e)}`)
      }
    },
    [items, showActionError, moveToFront, searchText, setSearchText],
  )
  // 删除选中条目(按 id 找条目;删除成功后选中「删除前紧挨在它下面的那条」)
  const handleDelete = useCallback(
    async (id: number) => {
      const index = items.findIndex((it) => it.id === id)
      const item = items[index]
      if (!item) return
      // 置顶条目不允许删除:前端预判拦截,不发请求
      if (item.pinned) {
        showActionError(PINNED_DELETE_HINT)
        return
      }
      // 邻居要在调 deleteItem 之前从列表里取好:优先它下面那条;它是最后一条 → 上面那条;
      // 删空 → 无选中(下标 -1 取不到条目,自然落到 null)。删除失败(含置顶拦截)时选中不动。
      const neighborId = items[index + 1]?.id ?? items[index - 1]?.id ?? null
      try {
        await deleteItem(item.id)
        setSelectedId(neighborId)
      } catch (e) {
        console.error('[delete] 失败:', e)
        // 后端兜底:存储层仍拦下置顶删除(ITEM_PINNED)→ 与预判同一句人话
        if (isPinnedDeleteError(e)) {
          showActionError(PINNED_DELETE_HINT)
          return
        }
        showActionError(`删除失败:${toErrorMessage(e)}`)
      }
    },
    [items, deleteItem, showActionError, setSelectedId],
  )
  // 切换置顶选中条目(按 id 找条目)
  const handleTogglePin = useCallback(
    async (id: number) => {
      const item = items.find((it) => it.id === id)
      if (!item) return
      try {
        await togglePin(item.id)
      } catch (e) {
        console.error('[toggle_pin] 失败:', e)
        showActionError(`置顶失败:${toErrorMessage(e)}`)
      }
    },
    [items, togglePin, showActionError],
  )
  return { hidePanel, handleCopyBack, handleDelete, handleTogglePin }
}
