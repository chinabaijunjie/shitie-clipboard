/**
 * useClipboardItems — 剪贴板历史列表数据 hook
 *
 * 职责(单一):管理剪贴板列表数据状态。
 * - 初次加载:invoke('list_items')(走 reload 的重取环,见 reload 注释)
 * - 实时更新:订阅 clipboard://added 事件(useTauriEvent,注册失败自动重试)→ 把新条目前置(去重)
 * - 后端删除联动:订阅 clipboard://removed 事件(自动清理 / 改上限清理 / 清空历史后,
 *   后端把真删掉的 id 推过来)→ 按 id 把对应行剔掉、总数减下去(单条删除不走这条,
 *   deleteItem 已在本地移除,再处理会重复);注册失败(自动重试耗尽)点亮 removedListenFailed
 * - 竞态守卫:added/removed 事件成功 apply 后递增数据版本(dataVersionRef),
 *   reload/loadMore 的在途响应落地前校验版本,过期整页作废——否则请求在途期间删掉的条目
 *   会被旧响应带回列表(幽灵行)、总数被盖回旧值
 * - 删除:invoke('delete_item') → 从列表移除
 *
 * 不关心 UI 怎么展示(那是 ClipboardList 的事),不关心键盘交互(那是 SpotlightPanel 的事),
 * 也不关心监听线程是否已停止:见 useWatcherStopped(应用级状态,不随面板卸载丢失)。
 *
 * 随写随测(§1.22):列表更新逻辑抽成纯函数 applyAddedItem / removeItem / removeItems,可单测。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { call } from '@core/api'
import { TAURI_EVENTS } from '@core/events'
import { ClipboardItemSchema, ClipboardRemovedEventSchema, ListPageSchema } from '@core/types'
import type { ClipboardItem, ListPage } from '@core/types'
import { toErrorMessage } from '@core/utils'

import { useTauriEvent } from './useTauriEvent'

/** 每页拉取条数(与 Rust DEFAULT_LIST_LIMIT 对齐;触底自动加载下一页) */
const PAGE_SIZE = 50

/**
 * reload 重取环的轮数上限。为什么是 3:删除事件至少要间隔一次捕获才来(后端轮询周期),
 * 本地库毫秒级返回,在途窗口撞上事件的概率低,撞上了重取一轮(第 2 轮)基本就稳;
 * 3 轮仍不稳定说明事件在连发,此时采用最后一页(与旧响应落地同级的降级),下一轮交互自愈。
 */
const MAX_STABLE_ATTEMPTS = 3

/**
 * 置顶优先排序(不可变)。
 *
 * 排序规则:
 * 1. 置顶项(pinned=true)在前,普通项在后
 * 2. 置顶组内按 pinnedAt 倒序(最近置顶的在前)
 * 3. 普通组内按 lastCopiedAt 倒序(最近复制的在前)
 *
 * 纯函数,可单测。前端所有列表更新(togglePin/applyAddedItem/moveToFront)
 * 最终都经此函数保证「置顶在前」不变量。
 */
export function sortByPinned(items: ClipboardItem[]): ClipboardItem[] {
  return [...items].sort((a, b) => {
    // 置顶优先
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    // 置顶组:pinnedAt 倒序
    if (a.pinned && b.pinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
    // 普通组:lastCopiedAt 倒序
    return b.lastCopiedAt - a.lastCopiedAt
  })
}

/**
 * 把新增/更新的条目插入列表(不可变更新),保持置顶优先排序。
 *
 * - 若已存在同 id → 移除旧的,插入更新后的
 * - 新条目经 sortByPinned 找到正确位置(普通项不越过置顶区)
 *
 * 纯函数,可单测。
 */
export function applyAddedItem(items: ClipboardItem[], added: ClipboardItem): ClipboardItem[] {
  const filtered = items.filter((it) => it.id !== added.id)
  return sortByPinned([added, ...filtered])
}

/** 从列表移除指定 id(不可变更新)。纯函数,可单测。 */
export function removeItem(items: ClipboardItem[], id: number): ClipboardItem[] {
  return items.filter((it) => it.id !== id)
}

/**
 * 从列表移除一批 id(不可变更新;ids 里列表没有的忽略)。纯函数,可单测。
 *
 * 后端 clipboard://removed 事件按 id 批量剔除用:自动清理 / 改上限清理 / 清空历史后,
 * 后端把真删掉的 id 列表推过来,这里一次剔干净。
 */
export function removeItems(items: ClipboardItem[], ids: readonly number[]): ClipboardItem[] {
  const gone = new Set(ids)
  return items.filter((it) => !gone.has(it.id))
}

/**
 * 合并下一页数据(不可变更新,按 id 去重)。纯函数,可单测。
 *
 * 已存在的条目(滚动期间数据变化导致的边界重复)以旧列表为准,只追加新 id。
 */
export function mergePage(existing: ClipboardItem[], pageItems: ClipboardItem[]): ClipboardItem[] {
  const seen = new Set(existing.map((it) => it.id))
  return [...existing, ...pageItems.filter((it) => !seen.has(it.id))]
}

/**
 * 条目是否命中类型筛选(与后端 storage/items.rs::kind_where 同一个口径):
 * - 没有筛选 → 命中
 * - `subtype:xxx` → 比 contentSubtype
 * - 普通值(text / image / file / mixed …)→ 比 contentKind,且要求条目**没有子类型**
 *   (链接 / Markdown 有自己的筛选条件,不算普通的「文字」)
 * 各条件任一命中即算命中。
 */
export function matchesKindFilter(
  item: Pick<ClipboardItem, 'contentKind' | 'contentSubtype'>,
  kinds: readonly string[],
): boolean {
  // 没有筛选 → 恒命中(与后端 kind_where 的 None/空 = 不过滤同口径)
  if (kinds.length === 0) return true
  return kinds.some((k) =>
    k.startsWith('subtype:')
      ? item.contentSubtype === k.slice('subtype:'.length)
      : item.contentKind === k && (item.contentSubtype ?? null) === null,
  )
}

/**
 * search_items / list_items 的 kinds 实参:空筛选传 undefined(后端 None = 不过滤);
 * 拷贝一份,不把 state 数组引用直接交给 invoke 层。纯函数。
 */
const kindsArg = (kinds: readonly string[]): string[] | undefined =>
  kinds.length > 0 ? [...kinds] : undefined

/**
 * 拉一页列表(第 0 页 / loadMore 下一页共用,参数只有 offset 不同):
 * 有搜索词走 search_items、否则 list_items;后端响应进入即用 Zod 校验(§8 边界校验),
 * 畸形数据快速失败。模块级纯函数,reload(首次加载也走它)与 loadMore 两处调用共用一份参数拼装。
 */
async function fetchListPage(query: string | null, kinds: readonly string[], offset: number): Promise<ListPage> {
  const raw = query
    ? await call<unknown>('search_items', { query, limit: PAGE_SIZE, offset, kinds: kindsArg(kinds) })
    : await call<unknown>('list_items', { limit: PAGE_SIZE, offset, kinds: kindsArg(kinds) })
  return ListPageSchema.parse(raw)
}

/**
 * 把指定 id 的条目移到其分区的最前(不可变更新)。纯函数,可单测。
 *
 * - 置顶条目:移到置顶区最前
 * - 普通条目:移到普通区最前(不越过置顶区)
 *
 * 回填后将该条移到最前(与后端 UPDATE last_copied_at 对齐)。
 * 若 id 不存在,返回原列表(不变)。
 */
export function moveToFront(items: ClipboardItem[], id: number): ClipboardItem[] {
  const idx = items.findIndex((it) => it.id === id)
  if (idx === -1) return items
  const item = items[idx]
  const rest = items.slice(0, idx).concat(items.slice(idx + 1))

  // 普通项:插到第一个置顶项之后(即置顶区末尾 + 普通区开头)
  if (!item.pinned) {
    const lastPinnedIdx = rest.reduce(
      (last, it, i) => (it.pinned ? i : last),
      -1,
    )
    const insertAt = lastPinnedIdx + 1
    return [...rest.slice(0, insertAt), item, ...rest.slice(insertAt)]
  }

  // 置顶项:插到最前(置顶区开头)
  return [item, ...rest]
}

export interface UseClipboardItemsResult {
  items: ClipboardItem[]
  loading: boolean
  error: string | null
  /** added 事件订阅注册失败(自动重试耗尽):true 时新复制的内容不会实时出现,界面据此提示用户 */
  listenFailed: boolean
  /** removed 事件订阅注册失败(自动重试耗尽):true 时已清理的条目可能留在列表里(搜索 / 筛选 / 重启后恢复),界面据此提示 */
  removedListenFailed: boolean
  /** 过滤口径下的命中总数(分页 total;hasMore = items.length < total) */
  total: number
  /** 是否还有下一页(触底加载用) */
  hasMore: boolean
  /** 正在加载下一页 */
  loadingMore: boolean
  /** 最近一次「加载下一页」失败(界面据此提示下滑重试;下一次成功或回到第 0 页时清除) */
  loadMoreFailed: boolean
  /** 加载下一页(滚动触底/键盘接近尾部时调用;重复调用有防重入保护) */
  loadMore: () => Promise<void>
  /** 当前搜索查询(null = 非搜索模式,显示全列表) */
  searchQuery: string | null
  /** 当前类型筛选(空数组 = 不过滤) */
  kindFilter: string[]
  /** 设置类型筛选(空数组 = 清除筛选) */
  setKindFilter: (kinds: string[]) => void
  /** 删除一条(同步更新本地列表)。失败抛错给调用方处理。 */
  deleteItem: (id: number) => Promise<void>
  /** 搜索(空字符串/纯空白 = 清空搜索,回退全列表) */
  search: (query: string) => Promise<void>
  /** 立即退出搜索模式并回到全量列表(面板呼出复位专用)。不在搜索模式时空转。失败置 error、不向上抛。 */
  resetToFullList: () => Promise<void>
  /** 加载失败后重试:按当前搜索词与筛选重拉第 0 页(就是 `reload`;同时复位触底的『加载失败，下滑重试』提示);失败置 error、不向上抛。 */
  retry: () => Promise<void>
  /** 把指定 id 的条目移到列表最前(回填后前置)。同步更新本地列表。 */
  moveToFront: (id: number) => void
  /** 切换置顶状态(置顶/取消置顶)。同步更新本地列表排序。失败抛错给调用方处理。 */
  togglePin: (id: number) => Promise<void>
}

export function useClipboardItems(): UseClipboardItemsResult {
  const [items, setItems] = useState<ClipboardItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // added 事件订阅注册失败(自动重试耗尽)的标志:界面据此提示用户「新复制的内容不会实时出现」
  const [listenFailed, setListenFailed] = useState(false)
  // removed 事件订阅注册失败(自动重试耗尽)的标志:removed 通道自己的闩锁,不复用 added 的
  // listenFailed(那条文案口径是「新复制的内容不会实时出现」,对 removed 通道是假信息)。
  // 面板把它并进右上角「事件监听失败，请重启应用」:true 时已清理的条目可能留在列表里
  const [removedListenFailed, setRemovedListenFailed] = useState(false)
  const [total, setTotal] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadMoreFailed, setLoadMoreFailed] = useState(false)
  const [searchQuery, setSearchQuery] = useState<string | null>(null)
  const [kindFilter, setKindFilterState] = useState<string[]>([])
  // ref 跟踪最新值,让 listen 回调、reload、loadMore(闭包只建一次)能读到当前值
  const searchQueryRef = useRef<string | null>(null)
  const kindFilterRef = useRef<string[]>([])
  const itemsRef = useRef<ClipboardItem[]>([])
  const totalRef = useRef(0)
  const loadingMoreRef = useRef(false)
  // 数据版本(竞态守卫):added / removed 事件每成功 apply 一次 +1。
  // 管的是什么:列表请求在途期间后端删 / 增了条目,旧响应落地会把已删的行带回列表、
  // 把总数盖回旧值 → reload/loadMore 发请求前记下版本,落地前版本变了就整页作废。
  // 它与 q/kinds 过期守卫并存:搜索 / 筛选切换不改版本(那是口径变了,守卫比对 ref)。
  const dataVersionRef = useRef(0)
  useEffect(() => {
    searchQueryRef.current = searchQuery
  }, [searchQuery])
  useEffect(() => {
    kindFilterRef.current = kindFilter
  }, [kindFilter])
  useEffect(() => {
    itemsRef.current = items
  }, [items])
  useEffect(() => {
    totalRef.current = total
  }, [total])

  // 重新加载列表第 0 页(用当前 searchQuery + kindFilter 的 ref 值)。
  // 数据版本重取环:请求在途期间 added/removed 事件可能改过列表(dataVersionRef +1),
  // 旧响应落地会把已删的行带回列表、把 total 盖回旧值 → 每轮发请求前记下版本与口径,
  // 拿到页后重读 ref,口径与版本都没变才采用;变了且还有轮次就再取一轮(每轮重新读 ref,
  // 顺带兜住搜索 / 筛选切换的窗口);到上限仍不稳定,采用最后一页(下一轮交互 / 事件自愈)。
  // 对外(retry)必须保持零参:重取轮数用内部变量,不把「第几轮」做成参数(界面可能把
  // 点击事件当参数传进来)。
  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    // 回到第 0 页意味着上一页的失败已无关紧要,触底提示一并复位
    setLoadMoreFailed(false)
    try {
      let page: ListPage
      let attempt = 0
      do {
        attempt += 1
        const q = searchQueryRef.current
        const kinds = kindFilterRef.current
        const versionAtRequest = dataVersionRef.current
        page = await fetchListPage(q, kinds, 0)
        // 这轮在途期间口径与版本都没变 → 这页可信,采用
        if (
          searchQueryRef.current === q &&
          kindFilterRef.current === kinds &&
          dataVersionRef.current === versionAtRequest
        ) {
          break
        }
      } while (attempt < MAX_STABLE_ATTEMPTS)
      setItems(page.items)
      setTotal(page.total)
    } catch (e) {
      console.error('[clipboard] 加载列表失败:', e)
      setError(toErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  // 加载下一页(触底/键盘接近尾部调用)。
  // 失败不弹错误屏(列表已在展示):记录日志并置 loadMoreFailed(界面据此提示下滑重试),保留 hasMore 让用户可再触发重试。
  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return
    const existing = itemsRef.current
    if (existing.length >= totalRef.current) return // 没有下一页
    loadingMoreRef.current = true
    setLoadingMore(true)
    // 发请求前记下数据版本:在途期间 added/removed 事件 apply 改了列表 → 这一页的 offset
    // 与 total 快照已过期,落地会把已删的行带回列表、把 total 盖回旧值,整页丢弃
    const versionAtRequest = dataVersionRef.current
    try {
      const q = searchQueryRef.current
      const kinds = kindFilterRef.current
      const page = await fetchListPage(q, kinds, existing.length)
      // 请求期间用户切换了搜索/筛选 → 这页已过期,丢弃(refresh 会重置到第 0 页)
      if (searchQueryRef.current !== q || kindFilterRef.current !== kinds) return
      // 请求期间来了 added/removed 事件 → 同样过期,丢弃:不合并、不改 total,
      // hasMore 保持 true(触底监听会再触发一次,用新 offset 取到干净的一页)
      if (dataVersionRef.current !== versionAtRequest) return
      setItems((prev) => mergePage(prev, page.items))
      setTotal(page.total)
      setLoadMoreFailed(false)
    } catch (e) {
      console.error('[clipboard] 加载下一页失败:', e)
      setLoadMoreFailed(true)
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [])

  // ── added 事件处理(监听后端新增/更新,仅非搜索模式 + 类型筛选命中时更新)──
  // 读的全是 ref 与稳定的 setter,依赖 [] 建一次即可(useTauriEvent 每次渲染取最新引用,
  // 但这个 handler 本身不需要重建)。成功 apply(含同 id 去重更新——条目内容与位置都变了)
  // 后把数据版本 +1,让在途的列表请求落地前发现数据已被事件改过(见 dataVersionRef);
  // 校验失败、搜索模式下忽略、类型筛选不命中,都没有 apply,不改版本。
  // 卸载后理论上还可能收到一帧事件(useTauriEvent 的注销是异步的):setState 落到
  // React 18 卸载后的空操作上,没有可见差别,不再另设 cancelled 守卫。
  const handleAddedEvent = useCallback((payload: unknown) => {
    if (searchQueryRef.current !== null) return // 搜索模式:忽略新内容
    try {
      // §8 边界校验:事件 payload 同样经 Zod 校验
      const item = ClipboardItemSchema.parse(payload)
      // 有类型筛选时,按与后端 kind_where 同一个口径取舍(空筛选恒命中),见 matchesKindFilter
      if (!matchesKindFilter(item, kindFilterRef.current)) return
      // 重复复制(同 id)走后端 dedup 更新也会 emit,但列表长度不变——
      // 仅新增条目才递增 total,否则 total 单调虚增导致 hasMore 恒真
      const isNew = !itemsRef.current.some((it) => it.id === item.id)
      setItems((prev) => applyAddedItem(prev, item))
      if (isNew) setTotal((t) => t + 1)
      dataVersionRef.current += 1
    } catch (e) {
      console.error('[clipboard] added 事件 payload 校验失败:', e)
    }
  }, [])

  // ── removed 事件处理(自动清理 / 改上限清理 / 清空历史后,后端把真删掉的 id 推过来)──
  // 同 handleAddedEvent:成功 apply 后数据版本 +1;校验失败、搜索模式下忽略、空 ids 不改版本。
  const handleRemovedEvent = useCallback((payload: unknown) => {
    if (searchQueryRef.current !== null) return // 搜索模式:结果是快照,忽略(与 added 同口径)
    let ids: readonly number[]
    try {
      // §8 边界校验:事件 payload 经 Zod 校验,不合法只记日志、列表不动
      const parsed = ClipboardRemovedEventSchema.parse(payload)
      ids = parsed.ids
    } catch (e) {
      console.error('[clipboard] removed 事件 payload 校验失败:', e)
      return
    }
    if (ids.length === 0) return
    // total 口径:无类型筛选时,所有被删条目都算在 total 里(含没加载出来的)→ 按 ids 全量减;
    // 有类型筛选时,没加载出来的条目看不出是否命中筛选 → 只减列表里确实被剔掉的条数
    // (滚到底加载下一页时按后端总数校正)。
    const gone = new Set(ids)
    const removedInList = itemsRef.current.filter((it) => gone.has(it.id)).length
    setItems((prev) => removeItems(prev, ids))
    setTotal((t) =>
      kindFilterRef.current.length === 0
        ? Math.max(0, t - ids.length)
        : Math.max(0, t - removedInList),
    )
    dataVersionRef.current += 1
  }, [])

  // 首次加载第 0 页:直接走 reload(重取环 / error / console.error 同一套口径,失败也留痕可查)。
  // 放在两条事件注册之前:先发首次加载、再注册监听(与拆分前时序一致;hook 的声明顺序
  // 就是注册顺序,live 测试锁了先 added 后 removed)。
  useEffect(() => {
    void reload()
  }, [reload])

  // added 通道:注册失败自动重试(useTauriEvent 内置);重试耗尽仍失败 → 点亮 listenFailed,
  // 界面据此提示「新复制的内容不会实时出现」。卸载即注销,恰好一次(useTauriEvent 管)。
  useTauriEvent(TAURI_EVENTS.CLIPBOARD_ADDED, handleAddedEvent, () => setListenFailed(true))

  // removed 通道:注册失败同样自动重试;耗尽仍失败点亮 removedListenFailed——removed 通道
  // 自己的标志,**不**复用 added 的 listenFailed(那条文案口径是「新复制的内容不会实时出现」,
  // 而 added 通道并未失败,提示会误导)。面板把 removedListenFailed 并进右上角
  // 「事件监听失败，请重启应用」(EVENTS_FAILED_LABEL,对 removed 也准确):
  // true 时已清理的条目可能留在列表里,即修复前的表现,搜索 / 筛选 / 重启后恢复。
  useTauriEvent(TAURI_EVENTS.CLIPBOARD_REMOVED, handleRemovedEvent, () => setRemovedListenFailed(true))

  const deleteItem = useCallback(async (id: number) => {
    await call('delete_item', { id })
    // 后端确认成功后,移除本地(不可变更新)+ 同步 total
    setItems((prev) => removeItem(prev, id))
    setTotal((t) => Math.max(0, t - 1))
  }, [])

  // 设置类型筛选(同时同步 ref + 触发重新加载)
  // ⚠️ 必须先更新 ref 再 reload:reload 读的是 ref 的值,
  //    如果只更新 state,useEffect(ref 同步)在 render 后才跑,reload 会读到旧值。
  const setKindFilter = useCallback((kinds: string[]) => {
    kindFilterRef.current = kinds
    setKindFilterState(kinds)
    void reload()
  }, [reload])

  // useCallback 保证引用稳定(否则 debounce effect 会因依赖变化无限重建 → 闪烁)
  const search = useCallback(
    async (query: string) => {
      const trimmed = query.trim()
      // 与 setKindFilter 同理,必须先同步 ref 再发请求——
      // 否则 loadMore 在途响应的过期页防护(searchQueryRef 比对)在 ref 异步同步窗口内被穿透
      searchQueryRef.current = trimmed === '' ? null : trimmed
      setSearchQuery(trimmed === '' ? null : trimmed)
      await reload()
    },
    [reload],
  )

  // 面板呼出复位专用:立即退出搜索模式并重拉全量列表。
  // 必须先把 items 清空再等列表回来:列表空着时组件的「列表空 → 按键空转」守卫(回填/删除/导航)
  // 全部生效,呼出后立刻按回车不会回填旧搜索结果;全量列表到达后由选中回落 effect 自动选第 0 条。
  // 复用 reload(读 ref、置 loading、按当前筛选拉第 0 页),失败由 reload 置 error 不上抛。
  const resetToFullList = useCallback(async () => {
    if (searchQueryRef.current === null) return // 非搜索模式:空转,不动列表也不发请求
    searchQueryRef.current = null
    setSearchQuery(null)
    setItems([])
    setTotal(0)
    await reload()
  }, [reload])

  // 把指定 id 的条目移到列表最前(回填后前置)
  const moveToFrontAction = useCallback((id: number) => {
    setItems((prev) => moveToFront(prev, id))
  }, [])

  // 切换置顶:后端 toggle_pin 返回新状态 → 本地更新 + 重新排序
  const togglePin = useCallback(async (id: number) => {
    const newPinned = await call<boolean>('toggle_pin', { id })
    setItems((prev) =>
      sortByPinned(
        prev.map((it) =>
          it.id === id
            ? { ...it, pinned: newPinned, pinnedAt: newPinned ? Date.now() : null }
            : it,
        ),
      ),
    )
  }, [])

  return { items, loading, error, listenFailed, removedListenFailed, total, hasMore: items.length < total, loadingMore, loadMoreFailed, loadMore, searchQuery, kindFilter, setKindFilter, deleteItem, search, resetToFullList, retry: reload, moveToFront: moveToFrontAction, togglePin }
}
