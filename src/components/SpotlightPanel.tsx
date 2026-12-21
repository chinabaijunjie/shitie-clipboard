/**
 * SpotlightPanel — Spotlight 风格主面板(master-detail 布局)
 *
 * 窗口形态:无边框 + 透明 + 圆角 + 阴影(tauri.conf.json + index.css)。
 *
 * 职责(容器):
 * - 装配 useClipboardItems(数据)+ ClipboardList(列表)+ ItemPreviewPanel(预览)
 * - 布局:顶/底栏跨全宽,中间左列表(~70%)/ 右预览(30%)
 * - 键盘交互:↑↓ 导航 / ⏎ 回填 / ⌫ 删除
 * - 探活:ping 探活(列表加载成功即代表就绪)
 *
 * 探活机制(Tauri v2 setup 时序坑):用 invoke 调通即就绪。
 *
 * 模块化(§1.21):本组件是容器,数据逻辑在 hook,展示在 ClipboardList/
 * ItemPreviewPanel,键盘导航边界计算在 nextIndex 纯函数(可单测)。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Settings, Search, Type, FileText, Image as ImageIcon, Layers, Link2, FileCode } from 'lucide-react'

import { call, InvokeError, InvokeErrorCode } from '@core/api'
import { TAURI_EVENTS } from '@core/events'
import { hideWindow } from '@core/window'
import { APP_VERSION } from '@core/constants'
import { toErrorMessage } from '@core/utils'
import { cn } from '@lib/utils'
import { useClipboardItems } from '@hooks/useClipboardItems'
import { useTauriEvent } from '@hooks/useTauriEvent'
import { useWatcherListenFailed, useWatcherStopped } from '@hooks/useWatcherStopped'
import { useItemFullText } from '@hooks/useItemFullText'
import { ClipboardList } from '@components/ClipboardList'
import { ItemPreviewPanel } from '@components/ItemPreviewPanel'
import { statusIndicator } from '@components/spotlight/status'
import { StatusIndicatorView } from '@components/spotlight/StatusIndicatorView'
import { nextIndex, hasCommandModifier } from '@components/spotlight/keyboard'
import { useProbeStatus } from '@components/spotlight/useProbeStatus'
import { useShortcutStatus } from '@components/spotlight/useShortcutStatus'
import { useActionError } from '@components/spotlight/useActionError'
import { usePanelSelection } from '@components/spotlight/usePanelSelection'
import { usePanelSearch } from '@components/spotlight/usePanelSearch'

// 状态位与键盘的纯逻辑实现在 spotlight/ 下,这里保留原有导出,调用方与测试的 import 路径不变
export type { ProbeStatus, StatusKind, StatusIndicator } from '@components/spotlight/status'
export { WATCHER_STOPPED_LABEL, SHORTCUT_FAILED_LABEL, EVENTS_FAILED_LABEL, statusIndicator } from '@components/spotlight/status'
export { nextIndex, hasCommandModifier } from '@components/spotlight/keyboard'

/** 置顶条目删除拦截提示(置顶条目不允许删除)。前端预判与后端 ITEM_PINNED 兜底显示同一句 */
const PINNED_DELETE_HINT = '置顶条目不能删除，先按 P 取消置顶'

/**
 * 删除失败的错误是否为「条目已置顶」(存储层兜底返回 ITEM_PINNED)。
 * 抽成小纯函数:instanceof 判别不散落在 handler 里。
 */
function isPinnedDeleteError(e: unknown): boolean {
  return e instanceof InvokeError && e.code === InvokeErrorCode.ITEM_PINNED
}

/** 类型筛选 tag 配置
 *  filter 值:content_kind 直接用名称;子类型用 'subtype:link' / 'subtype:markdown' */
const TYPE_TAGS = [
  { filter: 'text', label: '文字', icon: Type },
  { filter: 'image', label: '图片', icon: ImageIcon },
  { filter: 'file', label: '文件', icon: FileText },
  { filter: 'mixed', label: '混合', icon: Layers },
  { filter: 'subtype:link', label: '链接', icon: Link2 },
  { filter: 'subtype:markdown', label: 'Markdown', icon: FileCode },
] as const

interface SpotlightPanelProps {
  onOpenSettings: () => void
}

export function SpotlightPanel({ onOpenSettings }: SpotlightPanelProps) {
  const { items, loading, error, listenFailed, total, hasMore, loadingMore, loadMoreFailed, loadMore, searchQuery, kindFilter, setKindFilter, deleteItem, search, resetToFullList, moveToFront, togglePin } = useClipboardItems()
  // 监听线程是否已停止:应用级状态(useWatcherStopped 模块级闩锁),不随本面板卸载丢失
  const watcherStopped = useWatcherStopped()
  // 这条通道自己的订阅重试耗尽仍失败:stopped 警告送不到,必须提示用户重启应用
  const watcherListenFailed = useWatcherListenFailed()
  const { setSelectedId, selectedIndex, selectedItem } = usePanelSelection(items)
  const probe = useProbeStatus()
  const shortcutState = useShortcutStatus(probe)
  const { actionError, showActionError } = useActionError()
  // 「面板已显示」的订阅重试耗尽后仍失败
  const [shownListenFailed, setShownListenFailed] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const { searchText, setSearchText } = usePanelSearch(search)

  const fullText = useItemFullText(selectedItem)

  // 三条事件通道(shown / added / watcher-stopped)任一订阅重试耗尽
  const eventsBroken = shownListenFailed || listenFailed || watcherListenFailed
  // 右上角状态位:watcherStopped 优先于一切,事件监听失败次之,快捷键没注册成功再次之,详情见 statusIndicator
  const status = statusIndicator(probe, watcherStopped, shortcutState, eventsBroken)

  // 列表滚动触底(距底 < 200px)→ 加载下一页
  const handleListScroll = useCallback(() => {
    const el = listScrollRef.current
    if (!el || !hasMore || loadingMore) return
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200) {
      void loadMore()
    }
  }, [hasMore, loadingMore, loadMore])

  // 隐藏面板(Esc 的两个分支共用):失败必须接住并提示——按 Esc 没反应又没有提示,
  // 比失败本身更让人困惑;口径与删除 / 置顶失败一致(console.error + 底栏提示)
  const hidePanel = useCallback(() => {
    hideWindow().catch((e: unknown) => {
      console.error('[hide_window] 失败:', e)
      showActionError(`隐藏窗口失败:${toErrorMessage(e)}`)
    })
  }, [showActionError])

  // 面板每次呼出 → 选中复位 + 退出搜索(呼出后直接回车,回填的必须是最新一条,不是上次的选中/旧搜索结果)。
  // 后端 show_main_window(快捷键 toggle / 托盘 show / 启动可见的唯一显示入口)在发起显示时
  // emit window://shown,这里收到后:清空搜索框、把选中清成「无选中」;若上次搜索词还残留
  // (搜索态下失焦隐藏或收起面板都不会自动清它),resetToFullList 先把列表清空再重拉全量——
  // 列表空着时按键全部空转,回车不会回填旧搜索结果;全量列表到达后,上面现成的回落 effect
  // 把第 0 条(最新一条;有置顶则是置顶区最上面那条)选中;列表为空则保持无选中。
  // macOS 上面板实际显示要晚 PANEL_SHOW_DELAY,事件在发起显示时即发出、先于真实可见到达;
  // 复位只看事件,提前到达无碍(setSearchText 在本就是空串时不重渲染,resetToFullList
  // 自行判断是否在搜索模式,重复呼出也不会多发请求)。
  // 注册失败会自动重试;重试耗尽仍失败 → 右上角提示(见 eventsBroken)
  useTauriEvent<unknown>(
    TAURI_EVENTS.WINDOW_SHOWN,
    () => {
      setSelectedId(null)
      setSearchText('')
      void resetToFullList()
    },
    () => setShownListenFailed(true),
  )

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
    [items, showActionError, moveToFront, searchText],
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
    [items, deleteItem, showActionError],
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

  // 键盘交互
  useEffect(() => {
    // ↑↓ 移动选中(聚焦/非聚焦分支共用):nextIndex 算新下标 → 存对应条目的 id
    const moveSelection = (direction: -1 | 1) => {
      // loadMore 副作用移出 setState updater(updater 需纯函数,StrictMode 下会双调)
      const next = nextIndex(selectedIndex, direction, items.length)
      setSelectedId(items[next]?.id ?? null)
      // 只在向下且接近已加载尾部(剩 3 条内)→ 预加载下一页,保证连续导航不断档
      if (direction === 1 && hasMore && next >= items.length - 3) void loadMore()
    }
    const onKey = (e: KeyboardEvent) => {
      const searchFocused = document.activeElement === searchInputRef.current
      // 搜索框聚焦时:Esc 两段式;↓ / ↑ 失焦并移动选中;回车回填;其余交给输入框
      if (searchFocused) {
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
        return
      }
      // 非搜索框聚焦:列表导航 + / 聚焦搜索 + Esc 隐藏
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
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, searchText, items.length, selectedIndex, selectedItem, handleCopyBack, handleDelete, handleTogglePin, hidePanel, hasMore, loadMore])

  return (
    <div
      className="glass-window flex h-full w-full flex-col text-foreground"
    >
      {/* 顶栏:标题 + 设置 + 状态
          - data-tauri-drag-region 支持拖动窗口(整条顶栏可拖)
          - select-none 防止文字被选中
          - Windows 失焦问题在 Rust 端 handle_window_event 用 50ms 去抖解决 */}
      <div
        data-tauri-drag-region
        className="flex items-center justify-between px-3.5 py-2.5 select-none"
      >
        <span
          data-tauri-drag-region
          className="text-xs font-semibold tracking-tightish select-none text-foreground"
        >
          拾贴
        </span>
        <div className="flex items-center gap-1.5">
          <button
            onClick={onOpenSettings}
            className="flex h-5 w-5 items-center justify-center rounded-card-small text-text-secondary transition-colors duration-fast ease-out-strong hover:bg-hover hover:text-foreground"
            title="设置"
            aria-label="设置"
          >
            <Settings className="h-3.5 w-3.5" aria-hidden />
          </button>
          <StatusIndicatorView status={status} onOpenSettings={onOpenSettings} />
        </div>
      </div>

      {/* 中间区:左列表栏(~70%) + 右预览栏(30%) */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* 搜索框 —— 圆角卡片样式(左右留白 + 半透明背景 + 圆角边框) */}
          <div className="px-3 py-2">
            <div className="flex items-center gap-2 rounded-card border border-divider bg-card-raised px-3 py-1.5">
              <Search className="h-[13px] w-[13px] shrink-0 text-text-tertiary" aria-hidden />
              {/* 关掉系统的拼写检查/自动更正/自动大写建议浮层——浮层会抢走 ↓ 和回车 */}
              <input
                ref={searchInputRef}
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="搜索剪贴板历史…  (按 / 快速聚焦)"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-text-tertiary focus:outline-none"
              />
              {searchQuery && (
                <span className="shrink-0 text-[10px] text-text-tertiary">
                  {total} 条结果
                </span>
              )}
            </div>

            {/* 类型筛选 tag 行(全部未选中 = 不过滤;选中 = 只显示对应类型) */}
            <div className="mt-1.5 flex items-center gap-1 overflow-x-auto scrollbar-thin">
              {TYPE_TAGS.map((tag) => {
                const active = kindFilter.includes(tag.filter)
                return (
                  <button
                    key={tag.filter}
                    onClick={() => {
                      const next = active
                        ? kindFilter.filter((k) => k !== tag.filter)
                        : [...kindFilter, tag.filter]
                      setKindFilter(next)
                      // 保持「选中第 0 条」口径,但存的是当前列表第 0 条的 id
                      // (筛选结果出来后若它不在结果里,由回落规则自然落到结果的第 0 条)
                      setSelectedId(items[0]?.id ?? null)
                    }}
                    className={cn(
                      'flex shrink-0 items-center gap-1 rounded-card-small px-2 py-0.5 text-[10px] font-medium',
                      'transition-colors duration-fast ease-out-strong',
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'text-text-tertiary hover:bg-hover hover:text-foreground',
                    )}
                  >
                    <tag.icon className="h-2.5 w-2.5" aria-hidden />
                    {tag.label}
                  </button>
                )
              })}
            </div>
          </div>

          {/* 列表区(可滚动 + 隐形细滚动条 + 禁止横向溢出;触底自动加载下一页) */}
          <div
            ref={listScrollRef}
            onScroll={handleListScroll}
            className="scrollbar-thin flex-1 overflow-y-auto overflow-x-hidden py-1"
          >
            {error ? (
              <p className="py-8 text-center text-xs text-destructive">加载失败:{error}</p>
            ) : loading ? (
              <p className="py-8 text-center text-xs text-text-secondary">加载中…</p>
            ) : (
              <ClipboardList
                items={items}
                selectedIndex={selectedIndex}
                /* ClipboardList 的下标接口不变:这里把下标翻成条目 id 再交给 handler */
                onSelect={(index) => setSelectedId(items[index]?.id ?? null)}
                onCopyBack={(index) => {
                  const id = items[index]?.id
                  if (id !== undefined) void handleCopyBack(id)
                }}
                onTogglePin={(index) => {
                  // 点图钉 = 选中这一行 + 切换置顶(和键盘 P 的区别只是选中由这次点击决定)
                  const item = items[index]
                  if (!item) return
                  setSelectedId(item.id)
                  void handleTogglePin(item.id)
                }}
              />
            )}
            {/* 触底加载指示:加载中… / 加载失败，下滑重试 / ↓ 继续下滑加载更多 / 已加载全部 N 条(total 仅在非空时有意义) */}
            {!error && !loading && items.length > 0 && (
              <p className="py-2 text-center text-[10px] text-text-tertiary select-none">
                {loadingMore
                  ? '加载中…'
                  : loadMoreFailed && hasMore
                    ? '加载失败，下滑重试'
                    : hasMore
                      ? '↓ 继续下滑加载更多'
                      : `已加载全部 ${total} 条`}
              </p>
            )}
          </div>
        </div>

        {/* 右侧预览区(30% 宽):选中条目的完整内容 + 元信息 */}
        <div className="w-[30%] min-w-0 shrink-0">
          <ItemPreviewPanel item={selectedItem} fullText={fullText} />
        </div>
      </div>

      {/* 底栏:快捷键提示(左) + 版本号(右) / 操作错误 —— 顶部半透明分隔线 */}
      <div className="flex select-none items-center justify-between border-t border-divider px-3.5 py-1.5 text-[10px]">
        {actionError ? (
          <span className="text-destructive">{actionError}</span>
        ) : (
          <span className="text-text-tertiary">
            <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">↑↓</kbd>
            {' '}导航{' · '}
            <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">⏎</kbd>
            <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">双击</kbd>
            {' '}回填{' · '}
            <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">⌫</kbd>
            {' '}删除{' · '}
            <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">P</kbd>
            {' '}置顶{' · '}
            <kbd className="mx-0.5 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px] text-badge-text">/</kbd>
            {' '}搜索
          </span>
        )}
        <kbd className="shrink-0 rounded-[4px] bg-badge-bg px-1 py-px text-[9.5px]" style={{ color: 'var(--badge-gold)' }}>v{APP_VERSION}</kbd>
      </div>
    </div>
  )
}
