/**
 * SpotlightPanel 筛选新鲜度测试 — 点筛选标签时,「保持选中第 0 条」的口径必须用**当下最新**的列表算。
 *
 * 点筛选标签(handleToggleKind)做两件事:切 kindFilter + 把选中设成当前列表第 0 条。
 * 两条规则各守一处:
 * - 依赖数组里的 items 不能少:少了,回调拿到的是上一次点标签那刻的旧列表——中间来过新条目时,
 *   「第 0 条」会落到旧列表的第 0 条,选中的不再是最新一条;
 * - setSelectedId(items[0]?.id ?? null) 这行不能删:删了,选中停在点的那个旧行,
 *   不再回到「点标签 = 重新从第 0 条开始」的口径。
 * 策略同 selection 文件:真实组件 + 假 Tauri 后端;假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit。
 */
import {
  fakeBackend,
  makeItem,
  renderLoadedPanel,
  resetFakeBackend,
  selectedRowTitle,
  settleMountDebounce,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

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

// 保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => fakeBackend.handle(cmd, args),
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照 ClipboardList.test.tsx)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(resetFakeBackend)

describe('SpotlightPanel 筛选新鲜度(点标签用当下最新列表算「第 0 条」)', () => {
  // 守 handleToggleKind 依赖数组里的 items:点「文字」之后来了一条新条目(进假后端 + emit),
  // 列表变 4 条再点「图片」——选中的必须是新列表第 0 条「新来的」。
  // 若依赖数组丢了 items,回调闭包里还是点「文字」那刻的三条旧列表,选中会落到「第一条」。
  it('列表变了之后再点筛选:选中的是最新列表的第 0 条「新来的」,不是旧列表的第 0 条', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce() // 等过挂载自带的 search('') 防抖,后续步骤不再有背景请求

    // 点「文字」(三条夹具都是文本,列表不变),等这次筛选重拉完成,再 ↓ 选中「第二条」
    await user.click(screen.getByRole('button', { name: '文字' }))
    await screen.findByText('已加载全部 3 条')
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    // 后端来了一条更新的条目:进假后端(之后任何重拉第 0 页它都在)+ emit 让前端列表实时更新
    const fresh = makeItem(99, '新来的', { lastCopiedAt: 1728800000900 })
    fakeBackend.state.items = [fresh, ...fakeBackend.state.items]
    await waitFor(() => expect(fakeBackend.state.listenCallback).not.toBeNull())
    act(() => {
      fakeBackend.state.listenCallback?.({ payload: fresh })
    })
    await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(4))
    // 新条目只插队,不动选中:仍是被 ↓ 选中的「第二条」
    expect(selectedRowTitle()).toBe('第二条')

    // 再点「图片」:回调此刻读到的 items 必须是含「新来的」的 4 条最新列表
    await user.click(screen.getByRole('button', { name: '图片' }))
    await screen.findByText('已加载全部 4 条')
    expect(selectedRowTitle()).toBe('新来的')
  })

  // 守 setSelectedId(items[0]?.id ?? null) 那行:选中不在第 0 行时点标签,
  // 点下去那一刻就把选中设成当前列表第 0 条(筛选结果出来后它仍命中 → 选中就是「第一条」)。
  // 若这行被删,选中停在「第二条」。
  it('选中不在第 0 行时点筛选:选中落回当前列表第 0 条「第一条」', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    // 加载后第 0 行已自动选中,↓ 一次落到第 1 行(第二条)
    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条')

    await user.click(screen.getByRole('button', { name: '文字' }))
    await screen.findByText('已加载全部 3 条')
    expect(selectedRowTitle()).toBe('第一条')
  })
})
