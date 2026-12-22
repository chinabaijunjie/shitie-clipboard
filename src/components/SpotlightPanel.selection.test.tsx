/**
 * SpotlightPanel 选中跟随测试 — 选中状态从「下标」改成「条目 id」后的选中跟随规则:
 * 删除→选邻居,列表整体换掉→id 在则不动,搜索/筛选结果里不在则落第 0 条。
 * 策略同 interaction 文件:真实组件 + 假 Tauri 后端;假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit。
 */
import {
  callsOf,
  fakeBackend,
  fireItemsRemoved,
  getSearchInput,
  makeItem,
  renderLoadedPanel,
  resetFakeBackend,
  selectedRowIndex,
  selectedRowTitle,
  settleMountDebounce,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// listen mock:只捕获 clipboard://added 与 clipboard://removed 的回调(分别存进
// fakeBackend.state.listenCallback / removedCallback,供用例手动触发后端 emit);
// 注销函数只清自己这个事件名的槽位(面板同时挂着 added / removed / shown,互不抹除)。
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_event: string, cb: (event: { payload: unknown }) => void) => {
    if (_event === 'clipboard://added') fakeBackend.state.listenCallback = cb
    if (_event === 'clipboard://removed') fakeBackend.state.removedCallback = cb
    return () => {
      if (_event === 'clipboard://added') fakeBackend.state.listenCallback = null
      if (_event === 'clipboard://removed') fakeBackend.state.removedCallback = null
    }
  }),
}))

// 保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call——
// 否则组件里的 InvokeError 是 undefined,instanceof 判别走不通(兜底路径用例需要真类)
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => fakeBackend.handle(cmd, args),
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照 ClipboardList.test.tsx)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(resetFakeBackend)

// ============================================================
// 选中状态从「下标」改成「条目 id」后的选中跟随规则
// 删除→选邻居(最后一条→上面那条,删空→无选中);列表整体换掉→id 在则不动,不在且非空则落第 0 条;
// 点筛选标签→保持「落第 0 条」旧口径(按当前列表第 0 条的 id)
// ============================================================

describe('SpotlightPanel 选中跟随(选中状态为条目 id)', () => {
  // 删中间条 → 选中删除前它下面那条(补到同一下标)。
  it('选中第 2 条按 ⌫:删的是它,选中的是删除前它下面的第 3 条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行已自动选中「第一条」,↓ 一次落到第 1 行(第二条)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 2 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('第三条')
  })

  // 删最后一条 → 选中它上面那条(新的最后一条)。
  it('选中最后一条按 ⌫:选中的是新的最后一条(原倒数第二条),不跳回第 0 条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行已自动选中,↓↓ 落到第 2 行(第三条)
    await user.keyboard('{ArrowDown}')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第三条')

    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 3 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('第二条')
  })

  // 唯一条目被删 → 选中置回 null,没有选中行,预览区空态
  it('只有一条、选中后按 ⌫:列表删空,没有选中行,预览区空态', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [makeItem(7, '独苗', { lastCopiedAt: 1728800000300 })]
    await renderLoadedPanel(1)
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('独苗')

    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    await waitFor(() => expect(selectedRowIndex()).toBe(-1))
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(0)
    expect(selectedRowTitle()).toBeNull()
    expect(screen.getByText('选择一条记录')).toBeInTheDocument()
  })

  // 来了新条目(listen 捕获回调后 act 手动触发)→ 新条目插到顶部,选中仍是原条目(下移一行)。
  it('选中第一条后后端推来新条目:新条目插到顶部,选中的仍是原条目(下移到第 1 行)', async () => {
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行已自动选中「第一条」
    expect(selectedRowTitle()).toBe('第一条')

    act(() => {
      fakeBackend.state.listenCallback?.({
        payload: makeItem(9, '新来条目', { lastCopiedAt: 1728800000900 }),
      })
    })
    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(4))
    expect(screen.getByText('新来条目', { selector: 'li span' })).toBeInTheDocument()
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 后端清理删掉了选中行(clipboard://removed 含它的 id)→ 该行从界面消失,
  // 选中由现成的回落规则落到第 0 条(usePanelSelection:选中的 id 不在新列表 → 选第 0 条)。
  // 这是「幽灵行」修复的面板层验证:后端自动清理 / 改上限 / 清空历史后,列表同步收窄,不留死行。
  it('选中第 2 条时收到含它的 removed 事件:该行从界面消失,选中落到第 0 条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    // 加载后第 0 行已自动选中,↓ 一次落到第 1 行(第二条)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    // 后端清掉了 id=2(夹具三条里的第二条;只删它一条)
    await fireItemsRemoved([2])

    // 该行从界面消失,列表剩两行;选中落到第 0 条(第一条)
    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(2))
    expect(screen.queryByText('第二条', { selector: 'li span' })).not.toBeInTheDocument()
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // removed 不含选中行 → 选中必须保持不动(用户正在浏览的行不被别人的清理挤走),只少一行。
  it('收到不含选中行的 removed 事件:选中仍是原来那条,列表少一行', async () => {
    await renderLoadedPanel()
    await settleMountDebounce()

    // 加载后第 0 行已自动选中「第一条」;后端清掉的是 id=3(第三条,非选中行)
    expect(selectedRowTitle()).toBe('第一条')
    await fireItemsRemoved([3])

    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(2))
    expect(screen.queryByText('第三条', { selector: 'li span' })).not.toBeInTheDocument()
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 清空历史场景:removed 一次删光全部行 → 行数 0、空态出现、无选中;
  // 之后再推一条 added → 列表非空且没有选中行,由现成的回落规则自动选中第 0 条(新条目)。
  it('removed 一次删光全部行:行数 0、空态出现、无选中;再来一条 added 自动选中第 0 条', async () => {
    await renderLoadedPanel()
    await settleMountDebounce()
    expect(selectedRowTitle()).toBe('第一条')

    // 清空历史:三条全删
    await fireItemsRemoved([1, 2, 3])

    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(0))
    expect(selectedRowIndex()).toBe(-1) // 空列表:没有选中行
    expect(screen.getByText('选择一条记录')).toBeInTheDocument() // 预览区空态

    // 后端推来新条目(新复制):列表非空且没有选中行 → 自动选中第 0 条
    act(() => {
      fakeBackend.state.listenCallback?.({
        payload: makeItem(9, '新来条目', { lastCopiedAt: 1728800000900 }),
      })
    })
    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(1))
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('新来条目')
  })

  // 列表非空而没有选中行时自动选中第 0 条:删空列表后(handleDelete 邻居为 null →
  // selectedId 回 null,空列表不触发自动选中)后端推来新条目 → 列表非空且没有选中行 →
  // 自动选中第 0 条(新条目)。
  it('列表删空后后端推来新条目:新条目在第 0 行且它是选中行', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [makeItem(7, '独苗', { lastCopiedAt: 1728800000300 })]
    await renderLoadedPanel(1)
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行已自动选中(独苗),直接 ⌫ 删空
    expect(selectedRowTitle()).toBe('独苗')
    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    await waitFor(() => expect(selectedRowIndex()).toBe(-1)) // 删空:没有选中行
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(0)

    // 后端推来新条目:新条目在第 0 行,且它是选中行
    act(() => {
      fakeBackend.state.listenCallback?.({
        payload: makeItem(9, '新来条目', { lastCopiedAt: 1728800000900 }),
      })
    })
    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(1))
    expect(screen.getByText('新来条目', { selector: 'li span' })).toBeInTheDocument()
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('新来条目')
  })

  // 搜索结果里没有选中条目 → 选中落到结果第 0 条(既定口径)。
  // 夹具 [苹果手机, 安卓手机, 苹果平板]:选中安卓手机,查「苹果」只命中另两条 → 落到结果第 0 条「苹果手机」。
  it('选中的条目不在搜索结果里:选中落到结果第 0 条', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [
      makeItem(1, '苹果手机', { lastCopiedAt: 1728800000300 }),
      makeItem(2, '安卓手机', { lastCopiedAt: 1728800000200 }),
      makeItem(3, '苹果平板', { lastCopiedAt: 1728800000100 }),
    ]
    await renderLoadedPanel()
    await settleMountDebounce()

    // 加载后第 0 行已自动选中,↓ 一次落到第 1 行(安卓手机)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('安卓手机')

    await user.click(getSearchInput())
    await user.keyboard('苹果')
    await screen.findByText('已加载全部 2 条')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('苹果手机')
  })

  // 搜索结果里仍有选中条目 → 还是选中它;选中苹果平板,查「苹果」→ 它仍在,新下标 1。
  it('选中的条目仍在搜索结果里:选中保持它(下标从 2 变 1)', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [
      makeItem(1, '苹果手机', { lastCopiedAt: 1728800000300 }),
      makeItem(2, '安卓手机', { lastCopiedAt: 1728800000200 }),
      makeItem(3, '苹果平板', { lastCopiedAt: 1728800000100 }),
    ]
    await renderLoadedPanel()
    await settleMountDebounce()

    // 加载后第 0 行已自动选中,↓↓ 落到第 2 行(苹果平板)
    await user.keyboard('{ArrowDown}')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('苹果平板')

    await user.click(getSearchInput())
    await user.keyboard('苹果')
    await screen.findByText('已加载全部 2 条')
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('苹果平板')
  })

  // 点筛选标签三段。夹具 [文字甲(text), 图片乙(image), 文字丙(text)],
  // 筛选口径与真实后端一致(kinds 过滤)。每段独立渲染,互不共享 kindFilter。
  it('点筛选标签:选中条目能通过筛选则保持;通不过或无选中行(空态)则落筛选结果第 0 条', async () => {
    const user = userEvent.setup()
    const mixedKinds = () => [
      makeItem(1, '文字甲', { lastCopiedAt: 1728800000300 }),
      makeItem(2, '图片乙', { lastCopiedAt: 1728800000200, contentKind: 'image' }),
      makeItem(3, '文字丙', { lastCopiedAt: 1728800000100 }),
    ]

    // ── 段1:选中的文字甲能通过「文字」筛选 → 仍是它 ──
    fakeBackend.state.items = mixedKinds()
    const s1 = await renderLoadedPanel()
    await settleMountDebounce()
    // 加载后第 0 行已自动选中(文字甲)
    expect(selectedRowTitle()).toBe('文字甲')
    await user.click(screen.getByRole('button', { name: '文字' }))
    await screen.findByText('已加载全部 2 条')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('文字甲')
    s1.unmount()

    // ── 段2:选中的文字丙通不过「图片」筛选 → 落到筛选结果第 0 条(图片乙) ──
    fakeBackend.state.items = mixedKinds()
    const s2 = await renderLoadedPanel()
    await settleMountDebounce()
    // 加载后第 0 行已自动选中,↓↓ 落到第 2 行(文字丙)
    await user.keyboard('{ArrowDown}')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('文字丙')
    await user.click(screen.getByRole('button', { name: '图片' }))
    await screen.findByText('已加载全部 1 条')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('图片乙')
    s2.unmount()

    // ── 段3(可达等价场景):「从未选中」在加载后已构造不出来(非空列表加载即自动选中第 0 条),本例用空态构造无选中行 ——
    // 搜索 0 结果把列表行清空(选中 id 原样保留)→ 点「图片」标签时 items 为空,
    // setSelectedId(items[0]?.id ?? null) 落成 null → 清空搜索后「图片」筛选结果非空到达,
    // 没有选中行 → 自动选中筛选结果第 0 条(图片乙)。
    fakeBackend.state.items = mixedKinds()
    await renderLoadedPanel()
    await settleMountDebounce()
    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('不存在的词')
    await screen.findByText('0 条结果') // 列表行被清空,backend 夹具仍在
    await user.click(screen.getByRole('button', { name: '图片' })) // items 空 → selectedId 置 null
    await user.clear(input) // 清空搜索 → list_items kinds=['图片'] → [图片乙] 到达
    await screen.findByText('已加载全部 1 条')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('图片乙')
  })

  // 搜索 0 结果只是把选中行暂时藏掉:选中 id 在空列表期间原样保留(回落规则对空列表不动),
  // Esc 清空搜索列表恢复后,选中的还是原来那条。钉现状口径。
  it('选中第二条 → 搜索不存在的词(0 结果)→ Esc 清空搜索 → 选中的仍是第二条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    // 加载后第 0 行已自动选中,↓ 一次落到第 1 行(第二条)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    await user.click(getSearchInput())
    await user.keyboard('不存在的词')
    await screen.findByText('0 条结果')
    // 0 结果:列表行被清空,选中 id 原样保留(不落第 0 条)
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(0)

    // Esc:搜索框聚焦且有词 → 清空搜索 + 失焦,列表回退全量
    await user.keyboard('{Escape}')
    await screen.findByText('已加载全部 3 条')
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('第二条')
  })
})
