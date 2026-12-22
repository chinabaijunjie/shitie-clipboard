/**
 * SpotlightPanel — Spotlight 风格主面板(master-detail 布局)
 *
 * 窗口形态:无边框 + 透明 + 圆角 + 阴影(tauri.conf.json + index.css)。
 *
 * 职责(容器,只管编排):
 * - 装配 useClipboardItems(数据)与 spotlight/ 下的交互 hook,并把它们接起来
 * - 布局:顶/底栏跨全宽,中间左列表(~70%)/ 右预览(30%)
 * - 键盘交互(分派在 usePanelKeyboard):Esc 两段式 / ↑↓ 导航 / 回车回填 /
 *   `/` 聚焦搜索 / ⌫ 或 Delete 删除 / P 置顶
 * - 探活:ping 探活(列表加载成功即代表就绪)
 *
 * 探活机制(Tauri v2 setup 时序坑):用 invoke 调通即就绪。
 *
 * 模块化(§1.21):本组件是容器只管编排;面板自己的状态与交互 hook 在 spotlight/use*.ts
 * (探活 / 快捷键状态 / 操作错误 / 选中 / 搜索 / 动作 / 键盘分派);顶栏 / 类型筛选行 /
 * 底栏 / 状态位是 spotlight/ 下的纯展示组件;列表与预览在 ClipboardList / ItemPreviewPanel;
 * 键盘导航的边界计算在 nextIndex 纯函数(可单测)。
 */
import { useCallback, useRef, useState } from 'react'
import { Search } from 'lucide-react'

import { TAURI_EVENTS } from '@core/events'
import { useClipboardItems } from '@hooks/useClipboardItems'
import { useTauriEvent } from '@hooks/useTauriEvent'
import { useWatcherListenFailed, useWatcherStopped } from '@hooks/useWatcherStopped'
import { useItemFullText } from '@hooks/useItemFullText'
import { ClipboardList } from '@components/ClipboardList'
import { ItemPreviewPanel } from '@components/ItemPreviewPanel'
import { listHint } from '@components/spotlight/listHint'
import { statusIndicator } from '@components/spotlight/status'
import { LoadErrorRow } from '@components/spotlight/LoadErrorRow'
import { PanelHeader } from '@components/spotlight/PanelHeader'
import { TypeFilterRow } from '@components/spotlight/TypeFilterRow'
import { PanelFooter } from '@components/spotlight/PanelFooter'
import { useProbeStatus } from '@components/spotlight/useProbeStatus'
import { useShortcutStatus } from '@components/spotlight/useShortcutStatus'
import { useActionError } from '@components/spotlight/useActionError'
import { usePanelSelection } from '@components/spotlight/usePanelSelection'
import { usePanelSearch } from '@components/spotlight/usePanelSearch'
import { usePanelActions } from '@components/spotlight/usePanelActions'
import { usePanelKeyboard } from '@components/spotlight/usePanelKeyboard'

// 状态位与键盘的纯逻辑实现在 spotlight/ 下,这里转发导出,调用方与测试的 import 路径不变
export type { ProbeStatus, StatusKind, StatusIndicator } from '@components/spotlight/status'
export { WATCHER_STOPPED_LABEL, SHORTCUT_FAILED_LABEL, SHORTCUT_UNREADABLE_LABEL, EVENTS_FAILED_LABEL, statusIndicator } from '@components/spotlight/status'
export { nextIndex, hasCommandModifier } from '@components/spotlight/keyboard'

interface SpotlightPanelProps {
  onOpenSettings: () => void
}

export function SpotlightPanel({ onOpenSettings }: SpotlightPanelProps) {
  const {
    items, loading, error, listenFailed, removedListenFailed,
    total, hasMore, loadingMore, loadMoreFailed,
    loadMore, searchQuery, kindFilter, setKindFilter,
    deleteItem, search, resetToFullList,
    retry, moveToFront, togglePin,
  } = useClipboardItems()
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

  // 四条事件通道(shown / added / watcher-stopped / removed)任一订阅重试耗尽。
  // removed 那条的后果:已清理的条目可能留在列表里(搜索 / 筛选 / 重启后恢复)。
  // 它不复用 added 的 listenFailed——那条文案口径是「新复制的内容不会实时出现」,
  // 而 added 通道并未失败,提示会误导;四条统一并进右上角现成的「事件监听失败，
  // 请重启应用」(EVENTS_FAILED_LABEL,对 removed 通道也准确)。
  const eventsBroken = shownListenFailed || listenFailed || watcherListenFailed || removedListenFailed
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

  const handleToggleKind = useCallback((filter: string) => {
    const active = kindFilter.includes(filter)
    const next = active
      ? kindFilter.filter((k) => k !== filter)
      : [...kindFilter, filter]
    setKindFilter(next)
    // 保持「选中第 0 条」口径,但存的是当前列表第 0 条的 id
    // (筛选结果出来后若它不在结果里,由回落规则自然落到结果的第 0 条)
    setSelectedId(items[0]?.id ?? null)
  }, [kindFilter, items, setKindFilter, setSelectedId])

  const { hidePanel, handleCopyBack, handleDelete, handleTogglePin } = usePanelActions({
    items,
    searchText,
    showActionError,
    moveToFront,
    deleteItem,
    togglePin,
    setSelectedId,
    setSearchText,
  })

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

  usePanelKeyboard({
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
  })

  return (
    <div
      className="glass-window flex h-full w-full flex-col text-foreground"
    >
      <PanelHeader status={status} onOpenSettings={onOpenSettings} />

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

            <TypeFilterRow kindFilter={kindFilter} onToggleKind={handleToggleKind} />
          </div>

          {/* 列表区(可滚动 + 隐形细滚动条 + 禁止横向溢出;触底自动加载下一页) */}
          <div
            ref={listScrollRef}
            onScroll={handleListScroll}
            className="scrollbar-thin flex-1 overflow-y-auto overflow-x-hidden py-1"
          >
            {error ? (
              <LoadErrorRow message={error} onRetry={() => void retry()} />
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
            {/* 触底加载指示(四种状态与文案见 spotlight/listHint.ts;total 仅在非空时有意义) */}
            {!error && !loading && items.length > 0 && (
              <p className="py-2 text-center text-[10px] text-text-tertiary select-none">
                {listHint({ loadingMore, loadMoreFailed, hasMore, total })}
              </p>
            )}
          </div>
        </div>

        {/* 右侧预览区(30% 宽):选中条目的完整内容 + 元信息 */}
        <div className="w-[30%] min-w-0 shrink-0">
          <ItemPreviewPanel item={selectedItem} fullText={fullText} />
        </div>
      </div>

      <PanelFooter actionError={actionError} />
    </div>
  )
}
