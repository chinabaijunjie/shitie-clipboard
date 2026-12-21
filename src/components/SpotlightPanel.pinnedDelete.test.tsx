/**
 * SpotlightPanel 置顶条目不可删除测试 — 前端预判拦截,后端 ITEM_PINNED 兜底同一句提示,
 * 非 ITEM_PINNED 的删除失败仍走存量「删除失败:<后端 message>」口径。
 * 策略同 interaction 文件:真实组件 + 假 Tauri 后端;假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit。
 */
import {
  callsOf,
  fakeBackend,
  pinnedPlusTwo,
  renderLoadedPanel,
  resetFakeBackend,
  selectedRowIndex,
  selectedRowTitle,
  settleMountDebounce,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { InvokeError } from '@core/api'

// listen mock:只捕获 clipboard://added 的回调(存进 fakeBackend.state.listenCallback,供用例手动触发后端 emit);
// 其它事件名的注册照常返回注销函数。
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_event: string, cb: (event: { payload: unknown }) => void) => {
    if (_event === 'clipboard://added') fakeBackend.state.listenCallback = cb
    return () => {
      fakeBackend.state.listenCallback = null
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
// 置顶条目不可删除(前端预判拦截 + 后端 ITEM_PINNED 兜底同一句)
// 文案常量(组件里 PINNED_DELETE_HINT)的原文断言一字不差:
//   「置顶条目不能删除，先按 P 取消置顶」
// ============================================================

describe('SpotlightPanel 置顶条目不可删除', () => {
  // 选中置顶条目按 ⌫ → 前端预判拦截,不发 delete_item,底栏给人话提示
  it('选中置顶条目按 ⌫:delete_item 不被调用,底栏出现置顶提示原文,列表行数不变', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行已自动选中(置顶条;假后端 sorted() 置顶优先)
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

  // Delete 键与 ⌫ 同一套拦截
  it('选中置顶条目按 Delete:delete_item 不被调用,底栏出现置顶提示原文,列表行数不变', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行(置顶条)已自动选中
    expect(selectedRowTitle()).toBe('置顶甲')

    await user.keyboard('{Delete}')
    expect(callsOf('delete_item')).toHaveLength(0)
    expect(screen.getByText('置顶条目不能删除，先按 P 取消置顶')).toBeInTheDocument()
    expect(screen.queryByText(/删除失败/)).toBeNull()
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(3)
  })

  // 兜底路径——未置顶条目、后端仍以 ITEM_PINNED 拒绝 → 同一句人话,不是「删除失败:…」
  it('未置顶条目、后端以 ITEM_PINNED 拒绝:delete_item 发出了,但底栏是置顶提示原文而非「删除失败:…」', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行(第一条)已自动选中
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

  // 置顶不是死刑——按 P 取消置顶后选中的仍是它(现在排到最后),
  // 直接按 ⌫ 就能删,delete_item 收到它的 id(不再需要方向键重新走到它)。
  it('置顶条目按 P 取消置顶后选中仍是它(排到最后),直接按 ⌫:delete_item 收到它的 id,列表少一行', async () => {
    const user = userEvent.setup()
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行已自动选中 = 置顶甲
    expect(selectedRowTitle()).toBe('置顶甲')

    // P → toggle_pin 取消置顶;重排为 [普通乙, 普通丙, 置顶甲],选中跟随 id1 → 仍是「置顶甲」(第 2 行)
    await user.keyboard('p')
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    await waitFor(() => expect(selectedRowIndex()).toBe(2))
    expect(selectedRowTitle()).toBe('置顶甲')

    // 它已是未置顶条目 → 直接 ⌫ 正常删除,删的就是它自己
    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    expect(callsOf('delete_item')[0]?.args).toEqual({ id: 1 })
    expect(document.querySelectorAll('li[data-index]')).toHaveLength(2)
  })

  // 非 ITEM_PINNED 的删除失败仍走存量口径「删除失败:<后端 message>」
  it('未置顶条目、后端以 INTERNAL_ERROR 拒绝:底栏仍是「删除失败:<后端 message>」', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    // 加载后第 0 行(第一条)已自动选中
    expect(selectedRowTitle()).toBe('第一条')

    fakeBackend.state.nextDeleteError = new InvokeError('INTERNAL_ERROR', '后端炸了')
    await user.keyboard('{Backspace}')
    await waitFor(() => expect(callsOf('delete_item')).toHaveLength(1))
    // 存量行为保持:后端 message 原样拼进「删除失败:」
    expect(screen.getByText('删除失败:后端炸了')).toBeInTheDocument()
    expect(screen.queryByText('置顶条目不能删除，先按 P 取消置顶')).toBeNull()
  })

  // 契约:错误提示 3 秒自动清除,但每条新提示必须重新计时——
  // showActionError 换新提示时先清掉上一条排的 setTimeout 再按 3 秒重排(组件里只有这一个定时器),
  // 若第一条的定时器不清掉,它会在 3 秒整点把后一条刚显示的提示提前清掉。
  // 假计时器推进的正是这一个 setTimeout(advanceTimersByTimeAsync 逐段推进同样能构造出
  // 「A 的 3 秒已到、B 的 3 秒未到」的窗口),所以不需要真实等待 4 秒以上,毫秒级跑完验证同等严格;
  // userEvent 以 advanceTimers 驱动其内部等待,与假时钟一致。
  it('第二条错误提示不会被第一条的定时器提前清掉(新提示重新计时,3 秒后才清除)', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    fakeBackend.state.items = pinnedPlusTwo()
    await renderLoadedPanel()
    await settleMountDebounce()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    // RTL 的 asyncWrapper 在每次 userEvent 调用后用「setTimeout(0) + jest.advanceTimersByTime(0)」
    // 清空微任务;vitest 环境没有 jest 全局,这个清空不会被推进 → 用例挂死。
    // 补一个把 advance 转发给 vi 的 jest 兼容全局,让清空走同一个假时钟。
    vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) })
    try {
      // 错误 A(t=0):置顶条目按 ⌫ → 前端预判的置顶提示(加载后第 0 行已自动选中置顶甲)
      expect(selectedRowTitle()).toBe('置顶甲')
      await user.keyboard('{Backspace}')
      expect(screen.getByText('置顶条目不能删除，先按 P 取消置顶')).toBeInTheDocument()

      // 隔 1 秒(远小于 3 秒)触发错误 B:↓ 移到第 1 行(普通乙),换一条文案
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      await user.keyboard('{ArrowDown}')
      expect(selectedRowTitle()).toBe('普通乙')
      fakeBackend.state.nextDeleteError = new InvokeError('INTERNAL_ERROR', '后端炸了')
      await user.keyboard('{Backspace}')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText('删除失败:后端炸了')).toBeInTheDocument()
      expect(screen.queryByText('置顶条目不能删除，先按 P 取消置顶')).toBeNull()

      // A 的 3 秒已到(t≈3.6s)、B 的 3 秒未到的窗口里:B 仍在显示——A 的定时器没把它提前清掉
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2600)
      })
      expect(screen.getByText('删除失败:后端炸了')).toBeInTheDocument()

      // 过了 B 的 3 秒(t≈4.4s):清除
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800)
      })
      expect(screen.queryByText('删除失败:后端炸了')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
