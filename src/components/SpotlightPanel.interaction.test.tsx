/**
 * SpotlightPanel 键盘交互测试(WP-0)— 真实组件 + 假 Tauri 后端,钉住当前键盘交互的现状行为。
 *
 * 策略(只替换通信层,组件与数据 hook 全部用真实实现——要钉的排序/筛选行为都在真实 hook 里):
 * 渲染真实 SpotlightPanel(连带真实 useClipboardItems / ClipboardList / ItemPreviewPanel),
 * 只替换通信层三处 mock;假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit。
 * 按键用 @testing-library/user-event(真实计时器),搜索防抖 300ms 用 waitFor 等待,不造假时钟。
 */
import {
  callsOf,
  fakeBackend,
  firePanelShown,
  getSearchInput,
  makeItem,
  pinnedPlusTwo,
  renderLoadedPanel,
  resetFakeBackend,
  selectedRowIndex,
  selectedRowTitle,
  settleMountDebounce,
  threeTextItems,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { SpotlightPanel, hasCommandModifier } from '@components/SpotlightPanel'

// listen mock:捕获 clipboard://added 与 window://shown 的回调(分别存进
// fakeBackend.state.listenCallback / shownCallback,供用例手动触发后端 emit);
// 注销函数只清自己这个事件名的槽位(面板同时挂着两个监听,卸载一个不该抹掉另一个);
// 其它事件名的注册照常返回注销函数(空操作)。
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_event: string, cb: (event: { payload: unknown }) => void) => {
    if (_event === 'clipboard://added') {
      fakeBackend.state.listenCallback = cb
      return () => {
        fakeBackend.state.listenCallback = null
      }
    }
    if (_event === 'window://shown') {
      fakeBackend.state.shownCallback = cb
      return () => {
        fakeBackend.state.shownCallback = null
      }
    }
    return () => {}
  }),
}))

// 保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call——
// 否则组件里的 InvokeError 是 undefined,instanceof 判别走不通(兜底路径用例需要真类)
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => {
    // 命令闸门:用例先把未决 Promise 挂到 gates[cmd],该命令在放行前一直悬着(取到即删,一次性)
    const gate = fakeBackend.state.gates[cmd]
    if (gate) {
      delete fakeBackend.state.gates[cmd]
      await gate
    }
    return fakeBackend.handle(cmd, args)
  },
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照 ClipboardList.test.tsx)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(resetFakeBackend)

describe('SpotlightPanel 键盘交互(真实组件 + 假后端)', () => {
  // 新行为(列表非空而没有选中行时自动选中第 0 条):加载完成后第 0 行(「第一条」)带选中态,
  // 右侧预览区显示它的内容,不再是空态文案「选择一条记录」。
  it('列表加载完成后自动选中第 0 条(第一条),预览区显示它的内容而非空态', async () => {
    await renderLoadedPanel()
    await waitFor(() => expect(selectedRowIndex()).toBe(0))
    expect(selectedRowTitle()).toBe('第一条')
    // 3 行都渲染出来了,第 0 行带选中态
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3)
    // 预览区显示第 0 条内容(列表行 + 预览各一次),空态文案消失
    expect(screen.getAllByText('第一条')).toHaveLength(2)
    expect(screen.queryByText('选择一条记录')).toBeNull()
  })

  // 新行为(WP-3,改写自体检 I1 现状例):搜索框聚焦时 ↓ / ↑ 导航生效——
  // 按 ↓ 先让输入框失焦(焦点交给列表,后续按键按非聚焦分支处理)、搜索词保留、
  // 选中从第 0 条(搜索结果出来时已自动选中)移到第 1 条;↑ → 回到第 0 条。
  it('搜索框聚焦时按 ↓ / ↑:输入框失焦,搜索词保留,选中跟着移动', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    expect(document.activeElement).toBe(input)
    await user.keyboard('条')
    await screen.findByText('已加载全部 3 条') // 三条都命中「条」,搜索已生效
    expect(selectedRowTitle()).toBe('第一条') // 结果第 0 行已自动选中

    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).not.toBe(input) // 输入框失焦
    expect(input.value).toBe('条') // 搜索词保留
    expect(selectedRowIndex()).toBe(1)
    expect(selectedRowTitle()).toBe('第二条')

    await user.keyboard('{ArrowUp}')
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 新行为(自动选中第 0 条,改写自原「聚焦 + 无选中 + 回车」):搜索结果出来后第 0 行已是选中行;
  // 回车回填选中的那条 → copy_back {id:2} 随后 hide_window(顺序钉死);选中仍在第 0 行。
  it('聚焦 + 搜索后第 0 行已是选中行 + 回车:copy_back 收到选中那条的 id,随后 hide_window', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('第二')
    await screen.findByText('已加载全部 1 条') // 只剩第二条
    expect(selectedRowIndex()).toBe(0) // 第 0 行已是选中行
    expect(selectedRowTitle()).toBe('第二条')
    fakeBackend.state.calls = []

    await user.keyboard('{Enter}')
    await waitFor(() => expect(callsOf('hide_window')).toHaveLength(1))
    expect(fakeBackend.state.calls.map((c) => c.cmd)).toEqual(['copy_back', 'hide_window'])
    expect(callsOf('copy_back')[0]?.args).toEqual({ id: 2 })
    // 回填成功:该条前置(本就是唯一一条)+ 选中仍在第 0 行
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第二条')
  })

  // 新行为(WP-3):聚焦前已选中一条且它在结果里 + 回车 → 回填的是选中的那条,不是第 0 条。
  // 加载后第 0 行已自动选中「第一条」,↓ 一次选中「第二条」(id=2);再聚焦搜索框打「条」出
  // 3 条结果(选中 id=2 仍在结果里),回车 → {id:2}。
  it('聚焦前已选中一条且在结果里 + 回车:copy_back 收到选中那条的 id,不是第 0 条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 非聚焦 ↓ → 从自动选中的第 0 行落到第 1 行(第二条)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    // 聚焦 + 打「条」出 3 条结果;选中 id=2 在结果里 → 回落规则不动它
    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('条')
    await screen.findByText('已加载全部 3 条')
    expect(selectedRowTitle()).toBe('第二条')
    fakeBackend.state.calls = []

    await user.keyboard('{Enter}')
    await waitFor(() => expect(callsOf('hide_window')).toHaveLength(1))
    expect(callsOf('copy_back')[0]?.args).toEqual({ id: 2 })
    // 回填成功 → 第二条前置到第 0 行,选中跟随条目
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第二条')
  })

  // 新行为(WP-3):聚焦 + 搜索无结果 + 回车 → 不动:既没有 copy_back 也没有 hide_window。
  it('聚焦 + 搜索无结果 + 回车:不调用任何命令', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('不存在')
    await waitFor(() => expect(callsOf('search_items')).toHaveLength(1)) // 搜索已发出且返回
    fakeBackend.state.calls = []

    await user.keyboard('{Enter}')
    await settleMountDebounce() // 留出时间窗:若误触发任何命令都会被记录
    expect(fakeBackend.state.calls).toEqual([])
  })

  // 新行为(WP-3):聚焦时其余按键仍归输入框——按字母 p 只打进搜索框,不触发置顶。
  it('聚焦时按字母 p:字打进搜索框,toggle_pin 没被调用', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('p')
    expect(input.value).toBe('p')
    await settleMountDebounce() // 等打字触发的搜索防抖走完,给误触发留出时间窗
    expect(callsOf('toggle_pin')).toHaveLength(0)
  })

  // 新行为(自动选中第 0 条,改写自原完整链路):聚焦 → 打「条」出 3 条结果(第 0 行已自动选中
  // 「第一条」)→ ↓ 失焦并把选中移到第 1 条(第二条)→ 回车回填 ↓ 之后选中的那条:
  // copy_back {id:2} 随后 hide_window。
  it('完整链路:聚焦 → 打「条」→ ↓ → 回车 → copy_back(↓ 之后选中的那条) 随后 hide_window', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('条')
    await screen.findByText('已加载全部 3 条')
    expect(selectedRowTitle()).toBe('第一条') // 结果第 0 行已自动选中

    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).not.toBe(input) // ↓ 已失焦
    expect(selectedRowTitle()).toBe('第二条') // ↓ 之后选中的是第 1 条,不是第 0 条
    fakeBackend.state.calls = []

    await user.keyboard('{Enter}')
    await waitFor(() => expect(callsOf('hide_window')).toHaveLength(1))
    expect(fakeBackend.state.calls.map((c) => c.cmd)).toEqual(['copy_back', 'hide_window'])
    expect(callsOf('copy_back')[0]?.args).toEqual({ id: 2 })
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
  // 加载后已自动选中第 0 行:↓ 1→2→0 循环;↑ 从 0 循环到最后一行(2)
  it('非聚焦 ↓ 从自动选中的第 0 行 1→2→0 循环,↑ 从 0 循环到最后一行', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await waitFor(() => expect(selectedRowIndex()).toBe(0))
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

  // 钉住当前行为(回车回填),现状,保持。两段:
  // 夹具清空(列表为空)时取不到条目早退,回车空转不调命令;正常加载后第 0 行已自动选中,
  // 不按方向键直接回车 → copy_back({id:1}) → hide_window,顺序钉死
  it('回车:列表为空时空转不调命令;正常加载后直接按 → copy_back({id:1}) 随后 hide_window', async () => {
    const user = userEvent.setup()

    // ── 列表为空:回车空转 ──
    fakeBackend.state.items = []
    const empty = render(<SpotlightPanel onOpenSettings={() => {}} />)
    await screen.findByText('还没有复制记录') // 加载完成且列表为空
    await settleMountDebounce() // 等挂载自带的 search('') 防抖走完再清日志
    fakeBackend.state.calls = []
    expect(selectedRowIndex()).toBe(-1) // 空列表没有选中行
    await user.keyboard('{Enter}')
    expect(fakeBackend.state.calls).toEqual([])
    empty.unmount()

    // ── 正常加载:不按方向键直接回车 → 回填自动选中的第 0 条 ──
    fakeBackend.state.items = threeTextItems()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    await waitFor(() => expect(selectedRowIndex()).toBe(0))
    expect(selectedRowTitle()).toBe('第一条')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(callsOf('hide_window')).toHaveLength(1))

    // 顺序钉死:先 copy_back,后 hide_window
    expect(fakeBackend.state.calls.map((c) => c.cmd)).toEqual(['copy_back', 'hide_window'])
    expect(callsOf('copy_back')[0]?.args).toEqual({ id: 1 })
    // 回填成功后该条前置(本就在第 0 行,列表与选中不变)
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 钉住当前行为(⌫ / Delete 删除),WP-1 前端轮拦置顶条、WP-2 起删除后选中「删除前下面那条」:
  // 加载后第 0 行已自动选中,直接 ⌫ / Delete → 都调 delete_item({id:1}),列表少一条,
  // 选中的是新的第 0 行(原第 1 条「第二条」,邻居恰是原下一条)。
  it('⌫ 与 Delete:加载后直接按都调 delete_item({id:1}),列表少一条,选中的是新的第 0 行(第二条)', async () => {
    const user = userEvent.setup()

    // ── Backspace ──
    const first = await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowIndex()).toBe(0)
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
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowTitle()).toBe('第一条')
    await user.keyboard('{Delete}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 1 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第二条')
  })

  // 新行为(WP-2,改写自体检 I3 现状例):置顶重排后选中的还是同一条
  // 夹具 [id1,id2,id3] 全未置顶,选中下标 1 = id2;按 p → toggle_pin {id:2} → 重排 [id2,id1,id3],
  // 选中 id2 跟着条目走 → 落到第 0 行;紧接着按 Shift+P,toggle_pin 收到的仍是 id2(取消的是它),
  // 取消后重排回 [id1,id2,id3],选中的仍是 id2(回到第 1 行)。
  it('非聚焦 P 与 Shift+P 调 toggle_pin({id});置顶后选中的还是同一条,再按 P 取消的也是它', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 选中下标 1(第二条):加载后第 0 行已自动选中,↓ 一次落到第 1 行
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    // P → toggle_pin({id:2});该条跳到第 0 行,选中跟随 id2 → 还是「第二条」(第 0 行)
    await user.keyboard('p')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    expect(callsOf('toggle_pin')[0]?.args).toEqual({ id: 2 })
    await waitFor(() => expect(selectedRowIndex()).toBe(0))
    expect(selectedRowTitle()).toBe('第二条')
    // 选中行 + 右侧预览都是 id2 的标题(列表行 + 预览各一次)
    expect(screen.getAllByText('第二条')).toHaveLength(2)
    const firstRowTitle = document
      .querySelector('li[data-index="0"] span[title]')
      ?.getAttribute('title')
    expect(firstRowTitle).toBe('第二条') // 被置顶的条跳到了列表顶部

    // Shift+P → toggle_pin 收到的仍是同一个 id(取消的是 id2,不是滑过来的别的条目)
    await user.keyboard('P')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(2))
    expect(callsOf('toggle_pin')[1]?.args).toEqual({ id: 2 })
    // 取消置顶后重排回 [id1,id2,id3],选中的仍是 id2(第 1 行)
    await waitFor(() => expect(selectedRowIndex()).toBe(1))
    expect(selectedRowTitle()).toBe('第二条')
  })

  // W5/WP-7 改写(原钉旧现状「search_items 不带 kinds」,真后端已接收 kinds):搜索必须沿用
  // 类型筛选——search_items 带上同一个 kinds,被筛掉的类型经搜索也不回来。
  it('搜索时类型筛选生效:search_items 带 kinds,被筛掉的类型不出现在搜索结果里', async () => {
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

    // 接着在搜索框打字、等防抖过去 → search_items 带上同一个筛选;
    // 「丙」只命中图片丙、图片丙又被筛选滤掉 → 搜索无结果,被筛掉的类型不回来
    fakeBackend.state.calls = []
    await user.click(getSearchInput())
    await user.keyboard('丙')
    await waitFor(() => expect(callsOf('search_items')).toHaveLength(1))
    const searchArgs = callsOf('search_items')[0]?.args ?? {}
    expect(searchArgs['query']).toBe('丙')
    expect(JSON.stringify(searchArgs['kinds'])).toBe(JSON.stringify(['text']))
    await screen.findByText('0 条结果')
    expect(screen.queryByText('图片丙', { selector: 'li span' })).toBeNull()
  })

  // W5 新增:搜索中切换筛选标签 → 以新筛选重新发起搜索(search_items,不是 list_items),
  // 被新筛选拦住又放行的条目随重新搜索出现。
  it('搜索中切换筛选标签:以新筛选重新发起 search_items,新筛选命中的条目出现', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [
      makeItem(1, '文字甲', { lastCopiedAt: 1728800000300 }),
      makeItem(2, '文字乙', { lastCopiedAt: 1728800000200 }),
      makeItem(3, '图片丙', { lastCopiedAt: 1728800000100, contentKind: 'image' }),
    ]
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('丙')
    await screen.findByText('1 条结果') // 无筛选:只有图片丙命中「丙」

    // 选着「文字」搜「丙」→ 丙只命中图片丙,被文字筛选滤掉 → 无结果
    await user.click(screen.getByRole('button', { name: '文字' }))
    await screen.findByText('0 条结果')
    expect(screen.queryByText('图片丙', { selector: 'li span' })).toBeNull()

    // 再点「图片」标签 → 以新筛选重新发起 search_items,图片丙出现
    await user.click(screen.getByRole('button', { name: '图片' }))
    await screen.findByText('1 条结果')
    expect(await screen.findByText('图片丙', { selector: 'li span' })).toBeInTheDocument()
    expect(callsOf('list_items')).toHaveLength(0) // 搜索模式下换筛选不发 list_items
    const lastSearch = callsOf('search_items').at(-1)?.args ?? {}
    expect(JSON.stringify(lastSearch['kinds'])).toBe(JSON.stringify(['text', 'image'])) // 两个标签都选中
  })
})

describe('面板呼出复位选中(window://shown)与搜索框属性', () => {
  // S1:呼出复位的核心行为——面板每次呼出都选中第 0 行(最新一条),不是沿用上次的选中。
  // 加载后第 0 行已自动选中,↓ 移到第 2 行(第二条);触发「面板已显示」→ 选中复位到第 0 行。
  it('呼出(window://shown)后选中复位到第 0 行(第一条),不沿用呼出前的选中', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await waitFor(() => expect(selectedRowIndex()).toBe(0))

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条') // 选中已移离第 0 行

    await firePanelShown()
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('第一条')
  })

  // S2:有置顶条目时,「第一行」是置顶区最上面那条——呼出后选中的是置顶甲(第 0 行)。
  it('有置顶条目时呼出:选中复位到置顶区第一条(置顶甲,第 0 行)', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await waitFor(() => expect(selectedRowTitle()).toBe('置顶甲')) // 置顶区第 0 行自动选中

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('普通乙') // 选中已移离第 0 行

    await firePanelShown()
    expect(selectedRowIndex()).toBe(0)
    expect(selectedRowTitle()).toBe('置顶甲')
  })

  // S3:列表为空时呼出 → 保持无选中行(回落 effect 对空列表不动,等有数据再选)。
  it('列表为空时呼出:仍然没有选中行', async () => {
    fakeBackend.state.items = []
    const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
    await screen.findByText('还没有复制记录') // 加载完成且列表为空

    await firePanelShown()
    expect(selectedRowIndex()).toBe(-1)
    view.unmount()
  })

  // S4:搜索框关闭系统的自动更正 / 自动大写 / 拼写检查——macOS 的建议浮层会吃掉 ↓ 和回车。
  it('搜索框带 spellcheck=false / autocorrect=off / autocapitalize=off', async () => {
    await renderLoadedPanel()
    const input = getSearchInput()
    expect(input.getAttribute('spellcheck')).toBe('false')
    expect(input.getAttribute('autocorrect')).toBe('off')
    expect(input.getAttribute('autocapitalize')).toBe('off')
  })

  // 搜索态呼出的复位——上次搜索词残留(失焦隐藏/收起面板都不会自动清)时,呼出必须
  // 退出搜索:搜索框清空、列表清空后重拉全量(而不是沿用旧搜索结果),全量列表到达后
  // 回落 effect 把第 0 条(最新一条)选中;呼出本身不发搜索,只补一次 list_items。
  it('搜索态呼出:搜索词清空、列表回到全量、选中落到最新一条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('第二')
    await screen.findByText('已加载全部 1 条') // 搜索已生效:只剩第二条
    expect(selectedRowTitle()).toBe('第二条')
    const searchCallsBefore = callsOf('search_items').length

    await firePanelShown()
    expect(input.value).toBe('') // 搜索词已清空
    await screen.findByText('已加载全部 3 条') // 全量列表回来了
    expect(selectedRowTitle()).toBe('第一条') // 选中落到最新一条
    expect(callsOf('search_items')).toHaveLength(searchCallsBefore) // 呼出不发搜索
    expect(callsOf('list_items').length).toBeGreaterThan(0) // 补拉全量
  })

  // 呼出后全量列表还没回来的窗口期,列表是空的 → 回车必须空转
  // (「列表空 → 按键空转」守卫生效),不能回填旧搜索结果、也不该藏窗口;
  // 放行后全量列表到达,选中落第 0 条(最新一条)。
  it('全量列表还没回来时按回车:不回填旧搜索结果', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('第二')
    await screen.findByText('已加载全部 1 条')
    expect(selectedRowTitle()).toBe('第二条')

    // list_items 挂闸门:呼出触发的重拉在放行前一直悬着,列表保持为空
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    fakeBackend.state.gates['list_items'] = gate

    await firePanelShown()
    await user.keyboard('{Enter}')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(callsOf('copy_back')).toHaveLength(0) // 旧搜索结果没有被回填
    expect(callsOf('hide_window')).toHaveLength(0) // 面板也没有被藏

    release()
    await screen.findByText('已加载全部 3 条')
    expect(selectedRowTitle()).toBe('第一条')
  })

  // 非搜索模式呼出不额外重拉列表(复位逻辑对非搜索态空转),选中复位行为照旧。
  it('不在搜索模式时呼出:不额外重拉列表,选中照旧复位', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    await firePanelShown()
    expect(selectedRowTitle()).toBe('第一条')
    expect(callsOf('list_items')).toHaveLength(0)
  })

  // 类型筛选 + 搜索 → 呼出:退出搜索(搜索框清空、重拉全量),但类型筛选保留。
  // W5/WP-7 改写:搜索现在沿用筛选口径(带 kinds),选「图片」搜「文字」本就出不来;
  // 原要钉的行为不变——呼出退出搜索、重拉的是带筛选的全量、选中落筛选结果第 0 条。
  it('类型筛选 + 搜索 → 呼出:退出搜索,筛选保留', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = [
      makeItem(1, '文字甲', { lastCopiedAt: 1728800000300 }),
      makeItem(2, '文字乙', { lastCopiedAt: 1728800000200 }),
      makeItem(3, '图片丙', { lastCopiedAt: 1728800000100, contentKind: 'image' }),
    ]
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 点「图片」筛选 → 只剩图片丙
    await user.click(screen.getByRole('button', { name: '图片' }))
    await screen.findByText('已加载全部 1 条')

    // 搜索「文字」→ 搜索沿用筛选,两条文字出不来
    const input = getSearchInput()
    await user.click(input)
    await user.keyboard('文字')
    await screen.findByText('0 条结果')
    expect(screen.queryByText('文字甲', { selector: 'li span' })).toBeNull()

    await firePanelShown()
    expect(input.value).toBe('') // 搜索词已清空
    await screen.findByText('已加载全部 1 条') // 重拉的是筛选后的全量(只剩图片丙)
    expect(screen.queryByText('文字甲', { selector: 'li span' })).toBeNull() // 文字仍被筛掉
    expect(await screen.findByText('图片丙', { selector: 'li span' })).toBeInTheDocument()
    expect(callsOf('list_items').at(-1)?.args).toMatchObject({ kinds: ['image'] }) // 重拉带筛选口径
    expect(selectedRowTitle()).toBe('图片丙') // 选中落筛选结果第 0 条
  })
})

describe('带修饰键时删除 / 回填 / 置顶不响应(补审 I11/F11/S14)', () => {
  // K-1:纯函数判定口径——⌘ / ⌃ / ⌥ 任一为真即命中;⇧ 单独按下不算(大写 P 靠它),全假也不算。
  it('hasCommandModifier:⌘ / ⌃ / ⌥ 任一为真 → true;只有 ⇧ → false;全假 → false', () => {
    expect(hasCommandModifier({ metaKey: true, ctrlKey: false, altKey: false })).toBe(true)
    expect(hasCommandModifier({ metaKey: false, ctrlKey: true, altKey: false })).toBe(true)
    expect(hasCommandModifier({ metaKey: false, ctrlKey: false, altKey: true })).toBe(true)
    // 用变量传参绕开对象字面量的多余属性检查:⇧ 在真实键盘事件上存在,但不在判定入参里
    const shiftOnly = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }
    expect(hasCommandModifier(shiftOnly)).toBe(false)
    expect(hasCommandModifier({ metaKey: false, ctrlKey: false, altKey: false })).toBe(false)
  })

  // K-2:选中一条按 ⌘+⌫ → 删除不响应,列表不少行
  it('选中一条按 ⌘+⌫:delete_item 调用数为 0,列表不少行', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowTitle()).toBe('第一条') // 第 0 行已自动选中

    await user.keyboard('{Meta>}{Backspace}{/Meta}')
    await settleMountDebounce() // 留时间窗:若误触发删除会被记录
    expect(callsOf('delete_item')).toHaveLength(0)
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3) // 列表不少行
    expect(selectedRowTitle()).toBe('第一条') // 选中也没被挪走
  })

  // K-3:选中一条按 ⌥+回车 → 回填不响应
  it('选中一条按 ⌥+回车:copy_back 调用数为 0', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowTitle()).toBe('第一条')

    await user.keyboard('{Alt>}{Enter}{/Alt}')
    await settleMountDebounce()
    expect(callsOf('copy_back')).toHaveLength(0)
    expect(callsOf('hide_window')).toHaveLength(0) // 回填连带藏窗一并没发生
    expect(selectedRowTitle()).toBe('第一条')
  })

  // K-4:选中一条按 ⌃+P → 置顶不响应(⌃ 不放行)
  it('选中一条按 ⌃+P:toggle_pin 调用数为 0', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowTitle()).toBe('第一条')

    await user.keyboard('{Control>}P{/Control}')
    await settleMountDebounce()
    expect(callsOf('toggle_pin')).toHaveLength(0)
  })

  // K-5:选中一条按 ⇧+P(大写 P)→ ⇧ 放行,置顶照常
  it('选中一条按 ⇧+P(大写 P):toggle_pin 照常被调(⇧ 放行)', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowTitle()).toBe('第一条')

    await user.keyboard('{Shift>}P{/Shift}')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    expect(callsOf('toggle_pin')[0]?.args).toEqual({ id: 1 })
    await waitFor(() => expect(selectedRowTitle()).toBe('第一条')) // 置顶重排后选中跟随条目
  })

  // K-6:搜索框聚焦时按 ⌘+回车 → 回填不响应(聚焦分支同口径拦截)
  it('搜索框聚焦时按 ⌘+回车:copy_back 调用数为 0', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    const input = getSearchInput()
    await user.click(input)
    expect(document.activeElement).toBe(input)

    await user.keyboard('{Meta>}{Enter}{/Meta}')
    await settleMountDebounce()
    expect(callsOf('copy_back')).toHaveLength(0)
    expect(callsOf('hide_window')).toHaveLength(0)
    expect(input.value).toBe('') // 搜索词也没被动过(没有被当作打字输入)
  })
})
