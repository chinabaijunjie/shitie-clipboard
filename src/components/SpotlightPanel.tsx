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

import { call, fetchShortcutStatus, InvokeError, InvokeErrorCode } from '@core/api'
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

/** 探活状态:checking 探活中 / ready 就绪 / timeout 超时 */
export type ProbeStatus = 'checking' | 'ready' | 'timeout'

/** 右上角状态位的呈现种类。stopped = 监听线程已停止(优先于一切探活状态);events = 事件监听注册失败(仅次于 stopped);shortcut = 快捷键没注册成功(排在 stopped、events 之后) */
export type StatusKind = 'ready' | 'checking' | 'timeout' | 'stopped' | 'shortcut' | 'events'

/** 状态位的呈现(纯函数 statusIndicator 的返回):kind 决定长相,label 决定文案 */
export interface StatusIndicator {
  readonly kind: StatusKind
  readonly label: string
}

/** 监听已停止的提示文案(界面与测试共用这一份文案) */
export const WATCHER_STOPPED_LABEL = '监听已停止，请重启应用'

/** 快捷键没注册成功时的提示文案(界面与测试共用这一份文案) */
export const SHORTCUT_FAILED_LABEL = '快捷键未生效，可能被其它应用占用；请到设置里更换'

/** 事件监听注册失败(自动重试后仍失败)时的提示文案(界面与测试共用这一份文案) */
export const EVENTS_FAILED_LABEL = '事件监听失败，请重启应用'

/**
 * 计算右上角状态位的呈现(纯函数,可单测)。
 *
 * - watcherStopped 为真 → stopped(监听已停止),优先于一切探活状态:
 *   应用还活着但复制不再进历史,这比探活结果更需要被看到
 * - eventsBroken 为真 → events:新复制的内容不会实时出现,用户必须知道
 * - shortcut 为 'failed'(后端报告快捷键没注册成功)→ shortcut,优先于探活结果、仅次于监听已停止与事件监听失败:
 *   用户按快捷键面板不出来,这比「后端就绪」更需要被看到
 * - 否则按探活结果:ready「后端就绪」/ checking「连接中…」/ timeout「连接超时」(文案沿用现状)
 */
export function statusIndicator(
  probe: ProbeStatus,
  watcherStopped: boolean,
  shortcut: 'ok' | 'failed' | 'unknown' = 'unknown',
  eventsBroken = false,
): StatusIndicator {
  if (watcherStopped) {
    return { kind: 'stopped', label: WATCHER_STOPPED_LABEL }
  }
  if (eventsBroken) return { kind: 'events', label: EVENTS_FAILED_LABEL }
  if (shortcut === 'failed') return { kind: 'shortcut', label: SHORTCUT_FAILED_LABEL }
  if (probe === 'ready') return { kind: 'ready', label: '后端就绪' }
  if (probe === 'checking') return { kind: 'checking', label: '连接中…' }
  return { kind: 'timeout', label: '连接超时' }
}

/** 右上角状态位(纯展示):六种 kind 的长相各写一支,文案统一取 status.label。 */
function StatusIndicatorView({
  status,
  onOpenSettings,
}: {
  status: StatusIndicator
  onOpenSettings: () => void
}) {
  switch (status.kind) {
    case 'ready':
      return (
        <span
          className="h-[7px] w-[7px] rounded-full"
          style={{
            backgroundColor: 'hsl(var(--status-ready))',
            boxShadow: '0 0 6px hsl(var(--status-ready) / 0.6)',
          }}
          title={status.label}
        />
      )
    case 'checking':
      return <span className="text-[10px] text-text-tertiary">{status.label}</span>
    case 'timeout':
      return (
        <span
          className="h-[7px] w-[7px] rounded-full bg-destructive"
          title={status.label}
        />
      )
    case 'stopped':
      /* 监听已停止 —— 红点(与连接超时同款)+ 一行红字提示 */
      return (
        <>
          <span
            className="h-[7px] w-[7px] rounded-full bg-destructive"
            title={status.label}
          />
          <span
            className="text-[10px] text-destructive"
            role="status"
            title={status.label}
          >
            {status.label}
          </span>
        </>
      )
    case 'shortcut':
      /* 快捷键没注册成功 —— 琥珀点(与列表图钉同一个金色)+ 一行同色文字;整块可点,直达设置页 */
      return (
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex items-center gap-1.5"
          title={status.label}
        >
          <span
            className="h-[7px] w-[7px] rounded-full"
            style={{ backgroundColor: 'var(--badge-gold)' }}
          />
          <span
            className="whitespace-nowrap text-[10px]"
            role="status"
            style={{ color: 'var(--badge-gold)' }}
          >
            {status.label}
          </span>
        </button>
      )
    case 'events':
      /* 事件监听注册失败 —— 琥珀点 + 一行同色文字(与快捷键提示同一个金色);
         与快捷键提示的区别:这块只是提示不是按钮,不可点(重启应用才能恢复,设置页解决不了) */
      return (
        <>
          <span
            className="h-[7px] w-[7px] rounded-full"
            style={{ backgroundColor: 'var(--badge-gold)' }}
            title={status.label}
          />
          <span
            className="whitespace-nowrap text-[10px]"
            role="status"
            style={{ color: 'var(--badge-gold)' }}
            title={status.label}
          >
            {status.label}
          </span>
        </>
      )
  }
}

/** 探活超时(ms) */
const PROBE_TIMEOUT_MS = 5000

/** 探活失败后的重试间隔:超时前快速重试,超时后放慢(界面已显示「连接超时」,不必高频轰炸) */
const PROBE_RETRY_FAST_MS = 100
const PROBE_RETRY_SLOW_MS = 1000

/** 置顶条目删除拦截提示(置顶条目不允许删除)。前端预判与后端 ITEM_PINNED 兜底显示同一句 */
const PINNED_DELETE_HINT = '置顶条目不能删除，先按 P 取消置顶'

/** 操作错误提示的自动清除时间(ms) */
const ACTION_ERROR_MS = 3000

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

/**
 * 计算键盘导航后的新索引(纯函数,可单测)。
 *
 * - 方向 -1 = 上,方向 +1 = 下
 * - 循环:到顶按上 → 跳到底;到底按下 → 跳到顶
 * - 空列表 → 始终 -1
 */
export function nextIndex(current: number, direction: -1 | 1, length: number): number {
  if (length === 0) return -1
  // (current + direction) 模 length,处理负数(上到顶循环到底)
  return ((current + direction) % length + length) % length
}

/** 按键是否带着 ⌘ / ⌃ / ⌥(⇧ 不算:大写 P 靠它)。带这些修饰键时,删除 / 回填 / 置顶不响应 */
export function hasCommandModifier(mods: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
}): boolean {
  return mods.metaKey || mods.ctrlKey || mods.altKey
}

interface SpotlightPanelProps {
  onOpenSettings: () => void
}

export function SpotlightPanel({ onOpenSettings }: SpotlightPanelProps) {
  const { items, loading, error, listenFailed, total, hasMore, loadingMore, loadMoreFailed, loadMore, searchQuery, kindFilter, setKindFilter, deleteItem, search, resetToFullList, moveToFront, togglePin } = useClipboardItems()
  // 监听线程是否已停止:应用级状态(useWatcherStopped 模块级闩锁),不随本面板卸载丢失
  const watcherStopped = useWatcherStopped()
  // 这条通道自己的订阅重试耗尽仍失败:stopped 警告送不到,必须提示用户重启应用
  const watcherListenFailed = useWatcherListenFailed()
  // 选中状态只存「条目 id」:列表重排(置顶/回填前置/新条目插入/删除)时,
  // 选中的自然是同一条;null = 无选中行(呼出复位后的瞬态,或列表为空;非空列表会被下方回落 effect 自动补选第 0 条)。
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [probe, setProbe] = useState<ProbeStatus>('checking')
  // 快捷键注册状态:unknown = 还没读到 / ok = 已注册 / failed = 没注册成功(多半被其它应用占用)
  const [shortcutState, setShortcutState] = useState<'ok' | 'failed' | 'unknown'>('unknown')
  const [actionError, setActionError] = useState<string | null>(null)
  // 「面板已显示」的订阅重试耗尽后仍失败
  const [shownListenFailed, setShownListenFailed] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const [searchText, setSearchText] = useState('')

  // 下标由 id 现算(每个渲染):选中 id 不在列表里 → -1(无选中行)。右侧预览、ClipboardList 都用它。
  const selectedIndex = selectedId === null ? -1 : items.findIndex((it) => it.id === selectedId)
  // 右侧预览区:当前选中条目 + 应展示文本(title 被截断的超长条目自动拉全文)
  const selectedItem = selectedIndex >= 0 ? (items[selectedIndex] ?? null) : null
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

  const actionErrorTimerRef = useRef<number | null>(null)
  /** 设置操作错误(回填/删除/置顶失败时),ACTION_ERROR_MS 后自动清除。新提示顶替旧提示并重新计时——
   *  必须先清旧定时器,否则旧提示的定时器会把新提示提前清掉。 */
  const showActionError = useCallback((msg: string) => {
    setActionError(msg)
    if (actionErrorTimerRef.current !== null) window.clearTimeout(actionErrorTimerRef.current)
    actionErrorTimerRef.current = window.setTimeout(() => {
      actionErrorTimerRef.current = null
      setActionError(null)
    }, ACTION_ERROR_MS)
  }, [])
  // 卸载时清定时器,避免卸载后还 setState
  useEffect(() => () => {
    if (actionErrorTimerRef.current !== null) window.clearTimeout(actionErrorTimerRef.current)
  }, [])

  // 隐藏面板(Esc 的两个分支共用):失败必须接住并提示——按 Esc 没反应又没有提示,
  // 比失败本身更让人困惑;口径与删除 / 置顶失败一致(console.error + 底栏提示)
  const hidePanel = useCallback(() => {
    hideWindow().catch((e: unknown) => {
      console.error('[hide_window] 失败:', e)
      showActionError(`隐藏窗口失败:${toErrorMessage(e)}`)
    })
  }, [showActionError])

  // 探活:列表加载成功即代表后端就绪
  useEffect(() => {
    let cancelled = false
    let warned = false
    const startedAt = Date.now()
    const deadline = window.setTimeout(() => {
      if (!cancelled) setProbe('timeout')
    }, PROBE_TIMEOUT_MS)

    const probeOnce = async () => {
      if (cancelled) return
      try {
        await call<string>('ping')
        if (!cancelled) {
          window.clearTimeout(deadline)
          setProbe('ready')
        }
      } catch (e) {
        if (cancelled) return
        // 首次失败留一条痕:失败会持续到后端起来,每次都记只会刷屏
        if (!warned) {
          warned = true
          console.warn('[probe] 探活失败,重试中:', e)
        }
        // 间隔按「开始时间 + 已过时长」算,不读探活 state:state 只服务 UI 呈现,读它会让节奏跟着渲染时序走
        const elapsed = Date.now() - startedAt
        const delay = elapsed >= PROBE_TIMEOUT_MS ? PROBE_RETRY_SLOW_MS : PROBE_RETRY_FAST_MS
        window.setTimeout(probeOnce, delay)
      }
    }
    void probeOnce()

    return () => {
      cancelled = true
      window.clearTimeout(deadline)
    }
  }, [])

  // 后端就绪后读一次快捷键注册状态(探活成功才读;读不到就当不知道,不打扰)
  useEffect(() => {
    if (probe !== 'ready') return
    let cancelled = false
    void fetchShortcutStatus()
      .then((s) => { if (!cancelled) setShortcutState(s.registered ? 'ok' : 'failed') })
      .catch((e: unknown) => {
        // 读不到状态时不提示:这只是附加信息,不该盖住真正的探活结果。留一条控制台记录方便排查
        console.warn('[shortcut_status] 读取失败:', e)
      })
    return () => { cancelled = true }
  }, [probe])

  // 搜索:searchText 变化后 debounce 300ms 触发(避免每次按键都查询)
  useEffect(() => {
    const handle = window.setTimeout(() => {
      void search(searchText)
    }, 300)
    return () => window.clearTimeout(handle)
  }, [searchText, search])

  // 列表被整体换掉之后(搜索/筛选/清除搜索/重新加载/首次加载)的选中回落:
  // 列表非空 且 当前没有选中行(selectedId 为 null,或选中的 id 不在新列表)→ 选中第 0 条;
  // 选中的 id 还在新列表 → 不动;列表为空 → 选中状态原样留着(此刻没有选中行,等列表回来再按本规则判)。
  // 删除不走这里:删除的选中跟随由 handleDelete 在删除前取好的邻居负责。
  useEffect(() => {
    if (selectedIndex >= 0) return
    if (items.length === 0) return
    setSelectedId(items[0].id)
  }, [items, selectedIndex])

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
