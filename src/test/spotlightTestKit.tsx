/**
 * SpotlightPanel 交互测试共用套件 — 假 Tauri 后端 + 夹具 / 查询 / 渲染辅助函数。
 *
 * 供 src/components/SpotlightPanel.*.test.tsx 系列共用
 * (谁用谁 import,这里不逐一列)。
 * 通信层的三处 vi.mock 是文件级的,留在各测试文件里,工厂里引用本套件的 fakeBackend。
 *
 * 用法:测试文件把本套件的 import 写在所有 import 的最前面(套件必须先于组件模块完成求值),
 * 再 beforeEach(resetFakeBackend) 重置假后端。
 */
import { vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'

import { SpotlightPanel } from '@components/SpotlightPanel'
import type { ClipboardItem } from '@core/types'

// ============================================================
// 假 Tauri 通信层
// ============================================================

/**
 * vi.mock 工厂会被提升到文件顶部,可变状态必须经 vi.hoisted 提升才能被工厂访问
 * (照 useClipboardItems.test.ts 的做法)。
 * 注:vitest 禁止「export const x = vi.hoisted(...)」直接导出提升变量,故先声明、再单独 export。
 */
const fakeBackend = vi.hoisted(() => {
  /** 内存条目形状(与 ClipboardItem 结构对齐;hoisted 工厂里引用不了外部类型) */
  type Item = {
    id: number
    firstCopiedAt: number
    lastCopiedAt: number
    copyCount: number
    title: string
    contentKind: string
    contentSubtype?: string | null
    pinned: boolean
    pinnedAt?: number | null
    thumbPath?: string | null
    imagePath?: string | null
    fileUrl?: string | null
  }

  const state: {
    items: Item[]
    calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }>
    /** 测试塞进来的「下一次 delete_item 的拒绝错误」;null = 正常删除。用完即清空(hoisted 工厂里拿不到导入,错误对象由测试用真实 InvokeError 构造后塞入) */
    nextDeleteError: unknown
    /** get_shortcut_status 的返回(默认「已注册」);用例可预置为未注册,驱动面板的快捷键提示 */
    shortcutStatus: { registered: boolean; error: string | null }
    /** 测试塞进来的「下一次 get_shortcut_status 的拒绝错误」;null = 正常返回。用完即清空(照 nextDeleteError 的做法) */
    nextShortcutStatusError: unknown
    /** get_shortcut_status 连续拒绝的剩余次数;>0 时拒绝并减一(用完为止),驱动「读失败自动重试」路径 */
    shortcutStatusFailTimes: number
    /** 捕获 listen 注册的 added 回调(用例可手动触发后端 emit);null = 未注册/已注销 */
    listenCallback: ((event: { payload: unknown }) => void) | null
    /** 捕获 listen 注册的 clipboard://removed 回调(用例可手动触发「条目被清理/清空」);null = 未注册/已注销 */
    removedCallback: ((event: { payload: unknown }) => void) | null
    /** 捕获 listen 注册的 window://shown 回调(用例可手动触发「面板已显示」);null = 未注册/已注销 */
    shownCallback: ((event: { payload: unknown }) => void) | null
    /** 按命令名的放行闸门:call mock 在调 handle 前取出并 await(取到即删,一次性);空对象 = 没有闸门 */
    gates: Record<string, Promise<void>>
  } = {
    items: [],
    calls: [],
    nextDeleteError: null,
    shortcutStatus: { registered: true, error: null },
    nextShortcutStatusError: null,
    shortcutStatusFailTimes: 0,
    listenCallback: null,
    removedCallback: null,
    shownCallback: null,
    gates: {},
  }

  /** list_items / search_items 共用的 kinds 口径,与后端 storage/items.rs::kind_where 同一个口径:
   *  空筛选恒命中(后端空 Vec = 不过滤:kind_where 的 None/空短路,commands 层再 filter(|ks| !ks.is_empty()));
   *  不带前缀的值要求 contentKind 相等**且条目没有子类型**(链接 / Markdown 有自己的筛选条件,不算普通「文字」),
   *  subtype: 前缀的值比 contentSubtype;各条件任一命中即算匹配。
   *  与生产 hook matchesKindFilter 共用的用例表在 src/test/kindFilterCases.ts。 */
  function matchesKinds(item: Item, kinds: string[]): boolean {
    if (kinds.length === 0) return true
    return kinds.some((k) =>
      k.startsWith('subtype:')
        ? item.contentSubtype === k.slice('subtype:'.length)
        : item.contentKind === k && (item.contentSubtype ?? null) === null,
    )
  }

  /** 后端排序口径:置顶优先(组内 pinnedAt 倒序),普通组按 lastCopiedAt 倒序 */
  function byBackendOrder(a: Item, b: Item): number {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.pinned && b.pinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
    return b.lastCopiedAt - a.lastCopiedAt
  }

  function sorted(list: Item[]): Item[] {
    return [...list].sort(byBackendOrder)
  }

  /** 按命令名分发;每次调用都先记录进 state.calls(供用例断言参数与次数) */
  function handle(cmd: string, args?: Record<string, unknown>): unknown {
    state.calls.push({ cmd, args })
    switch (cmd) {
      case 'ping':
        return 'pong'
      case 'list_items': {
        const kinds = args?.kinds as string[] | undefined
        const filtered = kinds ? state.items.filter((it) => matchesKinds(it, kinds)) : state.items
        const result = sorted(filtered)
        return { items: result, total: result.length }
      }
      case 'search_items': {
        // 真实后端 search_items 已接收 kinds(与 list_items 同一过滤口径),
        // 假后端对齐:先按 kinds 过滤,再按查询词搜索
        const kinds = args?.kinds as string[] | undefined
        const query = String(args?.query ?? '').toLowerCase()
        const pool = kinds ? state.items.filter((it) => matchesKinds(it, kinds)) : state.items
        const result = sorted(pool.filter((it) => it.title.toLowerCase().includes(query)))
        return { items: result, total: result.length }
      }
      case 'delete_item': {
        // 测试可指定下一次删除以某个错误拒绝(兜底路径用);用完即清空,防泄漏到后续调用
        if (state.nextDeleteError !== null) {
          const err = state.nextDeleteError
          state.nextDeleteError = null
          throw err
        }
        const id = args?.id
        state.items = state.items.filter((it) => it.id !== id)
        return null
      }
      case 'toggle_pin': {
        const item = state.items.find((it) => it.id === args?.id)
        if (!item) throw new Error(`fake backend: toggle_pin 找不到条目 id=${String(args?.id)}`)
        item.pinned = !item.pinned
        item.pinnedAt = item.pinned ? Date.now() : null
        return item.pinned
      }
      case 'copy_back': {
        const item = state.items.find((it) => it.id === args?.id)
        return item ? item.title : ''
      }
      case 'get_item_text': {
        const item = state.items.find((it) => it.id === args?.id)
        return item ? item.title : ''
      }
      case 'get_shortcut_status': {
        // 测试可指定下一次以某个错误拒绝(读不到状态时的兜底路径用);用完即清空,防泄漏到后续调用
        if (state.nextShortcutStatusError !== null) {
          const err = state.nextShortcutStatusError
          state.nextShortcutStatusError = null
          throw err
        }
        // 测试可指定「连续失败 N 次」(读失败自动重试路径用);>0 拒绝并减一,用完为止
        if (state.shortcutStatusFailTimes > 0) {
          state.shortcutStatusFailTimes -= 1
          throw new Error('读取失败(连续失败)')
        }
        return state.shortcutStatus
      }
      case 'hide_window':
        return null
      default:
        throw new Error(`fake backend: 未知命令 ${cmd}`)
    }
  }

  return { state, handle, matchesKinds }
})

export { fakeBackend }

/** 假后端的类型筛选谓词(matchesKinds,行为与内部使用完全一致),供 kindFilterCases.test.ts 喂共用用例表 */
export const { matchesKinds } = fakeBackend

// ============================================================
// 测试辅助
// ============================================================

/** 最小可用条目 fixture(字段照 ClipboardList.test.tsx 的 makeItem) */
export function makeItem(id: number, title: string, extra: Partial<ClipboardItem> = {}): ClipboardItem {
  return {
    id,
    firstCopiedAt: 1728800000000,
    lastCopiedAt: 1728800000000,
    copyCount: 1,
    title,
    contentKind: 'text',
    pinned: false,
    ...extra,
  }
}

/** 默认夹具:3 条纯文本,lastCopiedAt 递减 → 后端返回顺序固定 [第一条, 第二条, 第三条] */
export function threeTextItems(): ClipboardItem[] {
  return [
    makeItem(1, '第一条', { lastCopiedAt: 1728800000300 }),
    makeItem(2, '第二条', { lastCopiedAt: 1728800000200 }),
    makeItem(3, '第三条', { lastCopiedAt: 1728800000100 }),
  ]
}

/** 取某命令的全部调用记录 */
export function callsOf(cmd: string): Array<{ cmd: string; args: Record<string, unknown> | undefined }> {
  return fakeBackend.state.calls.filter((c) => c.cmd === cmd)
}

/** DOM 里当前选中行(li 含 text-primary)的下标;-1 = 无选中 */
export function selectedRowIndex(): number {
  for (const li of document.querySelectorAll<HTMLLIElement>('li[data-index]')) {
    if (li.className.split(/\s+/).includes('text-primary')) return Number(li.dataset.index)
  }
  return -1
}

/** DOM 里当前选中行的条目标题(选中 li 内带 title 属性的内容 span) */
export function selectedRowTitle(): string | null {
  for (const li of document.querySelectorAll<HTMLLIElement>('li[data-index]')) {
    if (li.className.split(/\s+/).includes('text-primary')) {
      return li.querySelector('span[title]')?.getAttribute('title') ?? null
    }
  }
  return null
}

/** 面板上唯一的搜索输入框 */
export function getSearchInput(): HTMLInputElement {
  return screen.getByRole('textbox') as HTMLInputElement
}

/** 渲染面板并等到列表加载完成(底部「已加载全部 N 条」只在 !error && !loading && 有条目时出现)。
 *  可选参数(不传 = 旧行为):onOpenSettings 换成用例自己的(如 vi.fn() 断言被调);
 *  shortcutStatus 预设假后端的快捷键注册状态(不传 = 默认已注册)。 */
export async function renderLoadedPanel(
  total = 3,
  options: {
    onOpenSettings?: () => void
    shortcutStatus?: { registered: boolean; error: string | null }
  } = {},
) {
  if (options.shortcutStatus) {
    fakeBackend.state.shortcutStatus = options.shortcutStatus
  }
  const view = render(<SpotlightPanel onOpenSettings={options.onOpenSettings ?? (() => {})} />)
  await screen.findByText(`已加载全部 ${total} 条`)
  return view
}

/**
 * 等过挂载自带的搜索防抖定时器:SpotlightPanel 对空 searchText 也会排一次 300ms debounce,
 * 挂载 300ms 后会补发一次 search('') → list_items。要断言调用日志的用例先 settle 再清日志,
 * 避免这条固定背景调用污染「调用了几次」的计数。
 */
export async function settleMountDebounce(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
}

/** 夹具:一条置顶 + 两条未置顶。
 *  置顶甲的 lastCopiedAt 最小 → 按 P 取消置顶后按 lastCopiedAt 重排为 [普通乙, 普通丙, 置顶甲],
 *  顺序确定(选中跟随条目:取消置顶后选中自动落到最后的置顶甲)。 */
export function pinnedPlusTwo(): ClipboardItem[] {
  return [
    makeItem(1, '置顶甲', { pinned: true, pinnedAt: 1728800001000, lastCopiedAt: 1728800000100 }),
    makeItem(2, '普通乙', { lastCopiedAt: 1728800000300 }),
    makeItem(3, '普通丙', { lastCopiedAt: 1728800000200 }),
  ]
}

// ClipboardList 选中变化时会调 scrollIntoView;happy-dom 已实现该方法,无需打桩。

/**
 * 重置假后端状态(各测试文件 beforeEach 统一调):条目回默认三文本夹具,
 * 清空调用日志、「下一次 delete_item / get_shortcut_status 的拒绝错误」、
 * get_shortcut_status 连续失败次数、快捷键注册状态(回「已注册」)、「listen 捕获回调」「命令闸门」状态。
 */
export function resetFakeBackend(): void {
  fakeBackend.state.items = threeTextItems()
  fakeBackend.state.calls = []
  fakeBackend.state.nextDeleteError = null
  fakeBackend.state.shortcutStatus = { registered: true, error: null }
  fakeBackend.state.nextShortcutStatusError = null
  fakeBackend.state.shortcutStatusFailTimes = 0
  fakeBackend.state.listenCallback = null
  fakeBackend.state.removedCallback = null
  fakeBackend.state.shownCallback = null
  fakeBackend.state.gates = {}
}

/**
 * 用 act 触发「面板已显示」(模拟后端 show_main_window 发出的 window://shown 事件)。
 * Rust 侧 payload 是 (),到 JS 是 null,监听方不消费 payload,这里传 null 即可。
 * 组件尚未注册监听(shownCallback 为 null)时静默空转——用例靠断言选中行为发现异常。
 */
export async function firePanelShown(): Promise<void> {
  await act(async () => {
    fakeBackend.state.shownCallback?.({ payload: null })
  })
}

/**
 * 用 act 触发「条目已被清理/清空」(模拟后端在自动清理 / 改上限清理 / 清空历史
 * 事务提交后发出的 clipboard://removed 事件,payload 形状与 Rust
 * ClipboardRemovedPayload 对齐:{ ids: number[] })。
 * 组件尚未注册监听(removedCallback 为 null)时静默空转——用例靠断言列表行为发现异常。
 */
export async function fireItemsRemoved(ids: number[]): Promise<void> {
  await act(async () => {
    fakeBackend.state.removedCallback?.({ payload: { ids } })
  })
}
