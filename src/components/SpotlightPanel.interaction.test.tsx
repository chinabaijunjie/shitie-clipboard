/**
 * SpotlightPanel 键盘交互测试(WP-0)— 真实组件 + 假 Tauri 后端,钉住当前键盘交互的现状行为
 *
 * 策略(只替换通信层,组件与数据 hook 全部用真实实现——要钉的排序/筛选行为都在真实 hook 里):
 * - 渲染真实 SpotlightPanel(连带真实 useClipboardItems / ClipboardList / ItemPreviewPanel),
 *   不 mock 组件与 hook——要钉的「置顶后重排」「搜索时筛选不生效」都在真 hook 里。
 * - 只替换通信层三处 mock:
 *   · @core/api 的 call → 本文件内的假后端(内存列表 + 按命令名分发,全部调用记录进 calls)
 *   · @tauri-apps/api/event 的 listen → 永不回调(本组用例不测实时 added 事件)
 *   · @tauri-apps/api/core 的 convertFileSrc → 照 ClipboardList.test.tsx 的做法
 * - 假后端口径对齐真实后端:list_items 按 kinds 过滤(subtype: 前缀比 contentSubtype,
 *   其余比 contentKind,同 useClipboardItems.ts 的 added 事件过滤);search_items 忽略 kinds
 *   ——这正是要钉住的 I7;ping 返回字符串避免探活每 100ms 重试。
 * - 按键用 @testing-library/user-event(真实计时器),搜索防抖 300ms 用 waitFor 等待,不造假时钟。
 *
 * 「选中哪条」的观察口:选中行 li 带 text-primary(ClipboardList.tsx),行带 data-index,
 * 内容 span 带 title=条目标题。统一走 selectedRowIndex / selectedRowTitle 辅助函数。
 *
 * 行为背景:挂载时列表还没加载(items 为空),「选中索引边界保护」effect(SpotlightPanel.tsx:126-130)
 * 会把 selectedIndex 置为 -1,列表加载完成后也不会自动回到 0——所以加载完成后没有任何选中行,
 * 右侧预览区保持空态。无选中(-1)时回车 / ⌫ / Delete / P 取不到条目全部空转;
 * 第一次 ↓ 从 -1 落到 0(选中第一条)。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { SpotlightPanel } from '@components/SpotlightPanel'
import { InvokeError } from '@core/api'
import type { ClipboardItem } from '@core/types'

// ============================================================
// 假 Tauri 通信层
// ============================================================

/**
 * vi.mock 工厂会被提升到文件顶部,可变状态必须经 vi.hoisted 提升才能被工厂访问
 * (照 useClipboardItems.test.ts 的做法)。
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
  } = { items: [], calls: [], nextDeleteError: null }

  /** list_items 的 kinds 口径(照 useClipboardItems.ts:239-244 的过滤实现) */
  function matchesKinds(item: Item, kinds: string[]): boolean {
    return kinds.some((k) =>
      k.startsWith('subtype:')
        ? item.contentSubtype === k.slice('subtype:'.length)
        : item.contentKind === k,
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
        // ⚠️ I7:真实后端搜索不接收 kinds(前端也没传),这里故意忽略任何筛选口径
        const query = String(args?.query ?? '').toLowerCase()
        const result = sorted(state.items.filter((it) => it.title.toLowerCase().includes(query)))
        return { items: result, total: result.length }
      }
      case 'delete_item': {
        // WP-1:测试可指定下一次删除以某个错误拒绝(兜底路径用);用完即清空,防泄漏到后续调用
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
      case 'hide_window':
        return null
      default:
        throw new Error(`fake backend: 未知命令 ${cmd}`)
    }
  }

  return { state, handle }
})

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}))

// WP-1 改动:保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call——
// 否则组件里的 InvokeError 是 undefined,instanceof 判别走不通(兜底路径用例需要真类)
vi.mock('@core/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => fakeBackend.handle(cmd, args),
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照 ClipboardList.test.tsx)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

// ============================================================
// 测试辅助
// ============================================================

/** 最小可用条目 fixture(字段照 ClipboardList.test.tsx 的 makeItem) */
function makeItem(id: number, title: string, extra: Partial<ClipboardItem> = {}): ClipboardItem {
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
function threeTextItems(): ClipboardItem[] {
  return [
    makeItem(1, '第一条', { lastCopiedAt: 1728800000300 }),
    makeItem(2, '第二条', { lastCopiedAt: 1728800000200 }),
    makeItem(3, '第三条', { lastCopiedAt: 1728800000100 }),
  ]
}

/** 取某命令的全部调用记录 */
function callsOf(cmd: string): Array<{ cmd: string; args: Record<string, unknown> | undefined }> {
  return fakeBackend.state.calls.filter((c) => c.cmd === cmd)
}

/** DOM 里当前选中行(li 含 text-primary)的下标;-1 = 无选中 */
function selectedRowIndex(): number {
  for (const li of document.querySelectorAll<HTMLLIElement>('li[data-index]')) {
    if (li.className.split(/\s+/).includes('text-primary')) return Number(li.dataset.index)
  }
  return -1
}

/** DOM 里当前选中行的条目标题(选中 li 内带 title 属性的内容 span) */
function selectedRowTitle(): string | null {
  for (const li of document.querySelectorAll<HTMLLIElement>('li[data-index]')) {
    if (li.className.split(/\s+/).includes('text-primary')) {
      return li.querySelector('span[title]')?.getAttribute('title') ?? null
    }
  }
  return null
}

/** 面板上唯一的搜索输入框 */
function getSearchInput(): HTMLInputElement {
  return screen.getByRole('textbox') as HTMLInputElement
}

/** 渲染面板并等到列表加载完成(底部「已加载全部 N 条」只在 !error && !loading && 有条目时出现) */
async function renderLoadedPanel(total = 3) {
  const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
  await screen.findByText(`已加载全部 ${total} 条`)
  return view
}

/**
 * 等过挂载自带的搜索防抖定时器:SpotlightPanel 对空 searchText 也会排一次 300ms debounce,
 * 挂载 300ms 后会补发一次 search('') → list_items。要断言调用日志的用例先 settle 再清日志,
 * 避免这条固定背景调用污染「调用了几次」的计数。
 */
async function settleMountDebounce(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
}

beforeEach(() => {
  fakeBackend.state.items = threeTextItems()
  fakeBackend.state.calls = []
  fakeBackend.state.nextDeleteError = null
})

// ClipboardList 选中变化时会调 scrollIntoView(ClipboardList.tsx:55);happy-dom 已实现该方法,无需打桩。

// ============================================================
// 用例(每条上方注释标明钉住的行为与改写者)
// ============================================================

describe('SpotlightPanel 键盘交互(真实组件 + 假后端,钉住现状)', () => {
  // 钉住当前行为(体检 #1),现状,保持——给 TODO「全新启动无选中项」定案
  // 挂载时 items 为空,边界保护 effect 把 selectedIndex 置成 -1,加载完成后不会回到 0。
  it('列表加载完成后没有任何选中行(selectedIndex 被挂载边界效应置为 -1,预览区空态)', async () => {
    await renderLoadedPanel()
    expect(selectedRowIndex()).toBe(-1)
    expect(selectedRowTitle()).toBeNull()
    // 3 行都渲染出来了,但没有一行带选中态
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3)
    // 预览区是空态(无选中 → selectedItem null)
    expect(screen.getByText('选择一条记录')).toBeInTheDocument()
  })

  // 钉住当前行为(体检 I1),WP-3 会改写
  it('搜索框聚焦时 ↓ / ↑ / 回车:选中项不变,不调用任何命令(对照:失焦后 ↓ 生效)', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    expect(document.activeElement).toBe(input)

    await user.keyboard('{ArrowDown}')
    await user.keyboard('{ArrowUp}')
    await user.keyboard('{Enter}')

    expect(selectedRowIndex()).toBe(-1)
    expect(fakeBackend.state.calls).toEqual([])

    // 对照(防空转):失焦后同样的 ↓ 生效(从无选中 -1 落到第 0 条)→ 证明 keydown 确实冒泡到了 window 监听
    input.blur()
    await user.keyboard('{ArrowDown}')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 钉住当前行为(Esc 三分支),WP-3 要保持不变
  it('Esc:聚焦有搜索词→清空+失焦+不隐藏;聚焦无词→hide_window;非聚焦→hide_window', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    // 分支 1:聚焦 + 有搜索词
    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('第二')
    await screen.findByText('已加载全部 1 条') // 搜索已生效(防抖已过)
    fakeBackend.state.calls = []

    await user.keyboard('{Escape}')
    expect(input.value).toBe('')
    expect(document.activeElement).not.toBe(input)
    expect(callsOf('hide_window')).toHaveLength(0)
    await screen.findByText('已加载全部 3 条') // 清空搜索 → 回退全列表

    // 分支 2:聚焦 + 无搜索词
    await user.click(input)
    fakeBackend.state.calls = []
    await user.keyboard('{Escape}')
    expect(callsOf('hide_window')).toHaveLength(1)

    // 分支 3:非聚焦
    input.blur()
    fakeBackend.state.calls = []
    await user.keyboard('{Escape}')
    expect(callsOf('hide_window')).toHaveLength(1)
  })

  // 钉住当前行为(/ 聚焦搜索框),现状,保持
  it('非聚焦按 / → 搜索框获得焦点且 / 不落入输入框', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    const input = getSearchInput()
    expect(document.activeElement).not.toBe(input)
    await user.keyboard('/')
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('')
  })

  // 钉住当前行为(nextIndex 循环导航),现状,保持
  // 起点是无选中 -1(挂载时边界保护所致):第一次 ↓ 落到 0,之后 0→1→2→0 循环;↑ 从 0 循环到 2
  it('非聚焦 ↓ 从无选中(-1)落到第 0 条后 0→1→2→0 循环,↑ 从 0 循环到 2', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    expect(selectedRowIndex()).toBe(-1)

    await user.keyboard('{ArrowDown}')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('第二条')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowIndex()).toBe(2)
    expect(selectedRowTitle()).toBe('第三条')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')

    await user.keyboard('{ArrowUp}')
    expect(selectedRowIndex()).toBe(2)
    expect(selectedRowTitle()).toBe('第三条')
  })

  // 钉住当前行为(回车回填),现状,保持
  // 无选中(-1)时取不到条目早退,回车空转不调命令;有选中时 copy_back {id} → hide_window,顺序钉死
  it('回车:无选中时空转不调命令;先 ↓ 选中后再按 → copy_back(选中 id) 随后 hide_window', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 无选中时回车 → 空转
    expect(selectedRowIndex()).toBe(-1)
    await user.keyboard('{Enter}')
    expect(fakeBackend.state.calls).toEqual([])

    // 对照(防空转):先 ↓ 选中第 0 条,回车生效
    await user.keyboard('{ArrowDown}')
    expect(selectedRowIndex()).toBe(0)
    await user.keyboard('{Enter}')
    await waitFor(() => expect(callsOf('hide_window')).toHaveLength(1))

    // 顺序钉死:先 copy_back,后 hide_window
    expect(fakeBackend.state.calls.map((c) => c.cmd)).toEqual(['copy_back', 'hide_window'])
    expect(callsOf('copy_back')[0]?.args).toEqual({ id: 1 })
    // 回填成功后该条前置(本就在第 0 行,列表与选中不变)
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 钉住当前行为(⌫ / Delete 删除),WP-1 前端轮会拦置顶条、WP-2 会改选中跟随
  // 无选中(-1)时取不到条目早退,删除键空转;选中后删除 selectedIndex 不动 → 选中的是「原来的下一条」
  it('⌫ 与 Delete:无选中空转;选中后都调 delete_item({id}),列表少一条,选中保持同下标(落到原下一条)', async () => {
    const user = userEvent.setup()

    // ── Backspace ──
    const first = await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    // 无选中时按 ⌫ → 空转
    expect(selectedRowIndex()).toBe(-1)
    await user.keyboard('{Backspace}')
    expect(fakeBackend.state.calls).toEqual([])

    // 对照(防空转):先 ↓ 选中第 0 条再 ⌫ → 生效
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第一条')
    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 1 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第二条')
    first.unmount()

    // ── Delete(重置夹具重渲染,两键互不依赖)──
    fakeBackend.state.items = threeTextItems()
    await renderLoadedPanel()
    fakeBackend.state.calls = []
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第一条')
    await user.keyboard('{Delete}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 1 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第二条')
  })

  // 钉住当前行为(体检 I3:置顶后 selectedIndex 不动 → 选中串条),WP-2 会改写
  // 夹具 [id1,id2,id3] 全未置顶,选中下标 1 = id2;按 p → toggle_pin {id:2} → 重排 [id2,id1,id3],
  // selectedIndex 仍为 1 → 选中落在 id1(第一条),紧接着的 P 置顶的是 id1。
  it('非聚焦 P 与 Shift+P 调 toggle_pin({id});置顶重排后选中串到别的条目', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 选中下标 1(第二条):从无选中 -1 起按两次 ↓(-1 → 0 → 1)
    await user.keyboard('{ArrowDown}')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    // P → toggle_pin({id:2});该条跳到第 0 行,selectedIndex 仍为 1 → 选中变成重排后下标 1 的「第一条」
    await user.keyboard('p')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    expect(callsOf('toggle_pin')[0]?.args).toEqual({ id: 2 })
    await waitFor(() => expect(selectedRowTitle()).toBe('第一条'))
    // 预览区显示的也是 id1 的标题(列表行 + 预览各一次)
    expect(screen.getAllByText('第一条')).toHaveLength(2)
    const firstRowTitle = document
      .querySelector('li[data-index="0"] span[title]')
      ?.getAttribute('title')
    expect(firstRowTitle).toBe('第二条') // 被置顶的条跳到了列表顶部

    // Shift+P → toggle_pin 收到的是此刻选中的 id(重排后下标 1 = 原第 0 条「第一条」)
    await user.keyboard('P')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(2))
    expect(callsOf('toggle_pin')[1]?.args).toEqual({ id: 1 })
  })

  // 钉住当前行为(体检 I7:搜索不接收类型筛选),WP-7 会改写
  it('搜索时类型筛选不生效:点筛选标签 list_items 带 kinds,search_items 不带 kinds', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [
      makeItem(1, '文字甲', { lastCopiedAt: 1728800000300 }),
      makeItem(2, '文字乙', { lastCopiedAt: 1728800000200 }),
      makeItem(3, '图片丙', { lastCopiedAt: 1728800000100, contentKind: 'image' }),
    ]
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 点「文字」筛选标签 → list_items 带 kinds=['text'],图片条目被滤掉
    await user.click(screen.getByRole('button', { name: '文字' }))
    await screen.findByText('已加载全部 2 条')
    expect(
      callsOf('list_items').some((c) => JSON.stringify(c.args?.kinds) === JSON.stringify(['text'])),
    ).toBe(true)
    expect(screen.queryByText('图片丙', { selector: 'li span' })).toBeNull()

    // 接着在搜索框打字、等防抖过去 → search_items 参数里没有 kinds;
    // 假后端(对齐真实后端)也忽略筛选 → 被滤掉的图片条目经搜索回来了
    fakeBackend.state.calls = []
    await user.click(getSearchInput())
    await user.keyboard('丙')
    await waitFor(() => expect(callsOf('search_items')).toHaveLength(1))
    const searchArgs = callsOf('search_items')[0]?.args ?? {}
    expect(searchArgs['query']).toBe('丙')
    expect(searchArgs).not.toHaveProperty('kinds')
    expect(await screen.findByText('图片丙', { selector: 'li span' })).toBeInTheDocument()
  })
})

// ============================================================
// WP-1 前端轮新增:置顶条目不可删除(前端预判拦截 + 后端 ITEM_PINNED 兜底同一句)
// 文案常量(组件里 PINNED_DELETE_HINT)的原文断言一字不差:
//   「置顶条目不能删除，先按 P 取消置顶」
// ============================================================

/** WP-1 夹具:一条置顶 + 两条未置顶。
 *  置顶甲的 lastCopiedAt 最小 → 按 P 取消置顶后按 lastCopiedAt 重排为 [普通乙, 普通丙, 置顶甲],
 *  顺序确定(选中串条是 I3 现状,WP-2 才修,所以用例里取消置顶后要用方向键重新走到它)。 */
function pinnedPlusTwo(): ClipboardItem[] {
  return [
    makeItem(1, '置顶甲', { pinned: true, pinnedAt: 1728800001000, lastCopiedAt: 1728800000100 }),
    makeItem(2, '普通乙', { lastCopiedAt: 1728800000300 }),
    makeItem(3, '普通丙', { lastCopiedAt: 1728800000200 }),
  ]
}

describe('SpotlightPanel 置顶条目不可删除(新行为,WP-1 前端轮)', () => {
  // 新行为(WP-1 前端轮):选中置顶条目按 ⌫ → 前端预判拦截,不发 delete_item,底栏给人话提示
  it('选中置顶条目按 ⌫:delete_item 不被调用,底栏出现置顶提示原文,列表行数不变', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 从无选中 -1 按 ↓ 选中第 0 行(置顶条;假后端 sorted() 置顶优先)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('置顶甲')

    await user.keyboard('{Backspace}')
    // 预判拦截:请求根本没发出去
    expect(callsOf('delete_item')).toHaveLength(0)
    // 底栏是置顶提示原文,不是后端技术话
    expect(screen.getByText('置顶条目不能删除，先按 P 取消置顶')).toBeInTheDocument()
    expect(screen.queryByText(/删除失败/)).toBeNull()
    // 列表行数不变
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3)
  })

  // 新行为(WP-1 前端轮):Delete 键与 ⌫ 同一套拦截
  it('选中置顶条目按 Delete:delete_item 不被调用,底栏出现置顶提示原文,列表行数不变', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('置顶甲')

    await user.keyboard('{Delete}')
    expect(callsOf('delete_item')).toHaveLength(0)
    expect(screen.getByText('置顶条目不能删除，先按 P 取消置顶')).toBeInTheDocument()
    expect(screen.queryByText(/删除失败/)).toBeNull()
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3)
  })

  // 新行为(WP-1 前端轮):兜底路径——未置顶条目、后端仍以 ITEM_PINNED 拒绝 → 同一句人话,不是「删除失败:…」
  it('未置顶条目、后端以 ITEM_PINNED 拒绝:delete_item 发出了,但底栏是置顶提示原文而非「删除失败:…」', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第一条')

    // 假后端下一次 delete_item 以真实 InvokeError 拒绝(模拟存储层兜底拦下置顶删除)
    fakeBackend.state.nextDeleteError = new InvokeError(
      'ITEM_PINNED',
      '条目 1 已置顶,请先取消置顶再删除',
    )
    await user.keyboard('{Backspace}')
    // 请求确实发出去了(这是兜底路径,不是预判)
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    // 但底栏显示的是与预判同一句人话
    expect(screen.getByText('置顶条目不能删除，先按 P 取消置顶')).toBeInTheDocument()
    expect(screen.queryByText(/删除失败/)).toBeNull()
    // 后端拦下删除 → 列表行数不变
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3)
  })

  // 新行为(WP-1 前端轮):置顶不是死刑——按 P 取消置顶后同一行可以正常删
  // 现状提醒(体检 I3,WP-2 才修):按 P 后选中会串到重排后同下标的别的条目,
  // 所以取消置顶后要用方向键重新走到目标行再删(夹具 lastCopiedAt 已让重排顺序确定)。
  it('置顶条目按 P 取消置顶、方向键重新走到它、再按 ⌫:delete_item 收到它的 id,列表少一行', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 选中第 0 行 = 置顶甲
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('置顶甲')

    // P → toggle_pin 取消置顶;重排为 [普通乙, 普通丙, 置顶甲],selectedIndex 不动 → 选中串到「普通乙」(I3 现状)
    await user.keyboard('p')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    await waitFor(() => expect(selectedRowTitle()).toBe('普通乙'))

    // 方向键重新走到置顶甲:当前下标 0 → ↓ → 1(普通丙)→ ↓ → 2(置顶甲)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('普通丙')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('置顶甲')

    // 此时它是未置顶条目 → 正常删除
    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 1 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
  })

  // 新行为(WP-1 前端轮):非 ITEM_PINNED 的删除失败仍走存量口径「删除失败:<后端 message>」
  it('未置顶条目、后端以 INTERNAL_ERROR 拒绝:底栏仍是「删除失败:<后端 message>」', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第一条')

    fakeBackend.state.nextDeleteError = new InvokeError('INTERNAL_ERROR', '后端炸了')
    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    // 存量行为保持:后端 message 原样拼进「删除失败:」
    expect(screen.getByText('删除失败:后端炸了')).toBeInTheDocument()
    expect(screen.queryByText('置顶条目不能删除，先按 P 取消置顶')).toBeNull()
  })
})
