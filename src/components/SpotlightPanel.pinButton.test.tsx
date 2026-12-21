/**
 * SpotlightPanel 图钉按钮交互测试(补审 F6/I12)— 真实组件 + 假 Tauri 后端。
 *
 * 与 interaction.test.tsx 同一套策略:渲染真实 SpotlightPanel(连带真实 useClipboardItems /
 * ClipboardList),只替换通信层三处 mock;假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit。
 * 单独成文件:interaction.test.tsx 已 620+ 行,图钉交互不再往里塞。
 *
 * 被钉的行为:点图钉 = 选中这一行 + 切换置顶;单击不触发行的选中回调、双击不回填。
 */
import {
  callsOf,
  fakeBackend,
  pinnedPlusTwo,
  renderLoadedPanel,
  resetFakeBackend,
  selectedRowTitle,
  settleMountDebounce,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// listen mock:捕获 clipboard://added 与 window://shown 的回调(照 interaction.test.tsx;
// 面板挂载时注册这两个监听,mock 缺位会让挂载报错)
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

// 保留 @core/api 的真实导出,只替换 call(照 interaction.test.tsx)
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => fakeBackend.handle(cmd, args),
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照 ClipboardList.test.tsx)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(resetFakeBackend)

/** 取指定行(li[data-index])里的图钉按钮:每行 li 内只有这一颗带 aria-pressed 的按钮 */
function pinButtonOfRow(index: number): HTMLButtonElement {
  const li = document.querySelector(`li[data-index="${index}"]`)
  if (!li) throw new Error(`找不到第 ${index} 行`)
  const btn = li.querySelector<HTMLButtonElement>('button[aria-pressed]')
  if (!btn) throw new Error(`第 ${index} 行没有图钉按钮`)
  return btn
}

/** 等列表按新排序稳定下来(条数不变但行序/按钮状态可能已换) */
async function waitForRows(count: number): Promise<void> {
  await waitFor(() => expect(document.querySelectorAll('li[data-index]')).toHaveLength(count))
}

describe('SpotlightPanel 图钉按钮(点图钉 = 选中 + 切换置顶)', () => {
  // B-1:点未置顶行的图钉 → toggle_pin 收到那一行的 id;那一行变成选中行;图钉变 aria-pressed=true。
  // 先 ↓ 把选中挪到第 1 行(第二条),再点第 0 行(第一条)的图钉:选中若跟着点击走,
  // 选中行必须从「第二条」变成「第一条」——这样才能证明 setSelectedId 生效,而不是本来就选中。
  it('点未置顶行的图钉:toggle_pin 收到该行 id,该行成为选中行,图钉变 aria-pressed=true', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.keyboard('{ArrowDown}')
    expect(selectedRowTitle()).toBe('第二条') // 选中已挪到第 1 行(id=2)

    await user.click(pinButtonOfRow(0)) // 第一条(id=1)的图钉
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    expect(callsOf('toggle_pin')[0]?.args).toEqual({ id: 1 })

    // 点击同时把第一行设为选中(从「第二条」换过来,证明不是沿用旧选中)
    await waitFor(() => expect(selectedRowTitle()).toBe('第一条'))

    // 置顶生效后该行图钉 aria-pressed 翻成 true(可达性状态跟着数据走)
    await waitForRows(3)
    expect(pinButtonOfRow(0).getAttribute('aria-pressed')).toBe('true')
    expect(pinButtonOfRow(0).getAttribute('aria-label')).toBe('取消置顶')
  })

  // B-2:点已置顶行的图钉 → toggle_pin 收到它的 id;aria-pressed 翻成 false(取消置顶)。
  // 用「一置顶两普通」夹具:置顶甲(id=1)在第 0 行,图钉常态显形(aria-pressed=true)。
  it('点已置顶行的图钉:toggle_pin 收到它的 id,aria-pressed 翻成 false', async () => {
    fakeBackend.state.items = pinnedPlusTwo()
    const user = userEvent.setup()
    await renderLoadedPanel(3)
    await settleMountDebounce()
    fakeBackend.state.calls = []
    expect(selectedRowTitle()).toBe('置顶甲') // 置顶区第 0 行已自动选中
    expect(pinButtonOfRow(0).getAttribute('aria-pressed')).toBe('true')

    await user.click(pinButtonOfRow(0))
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    expect(callsOf('toggle_pin')[0]?.args).toEqual({ id: 1 })

    // 取消置顶后重排:置顶甲(lastCopiedAt 最小)落到最后一行,按钮状态翻回 false
    await waitForRows(3)
    await waitFor(() => expect(pinButtonOfRow(2).getAttribute('aria-pressed')).toBe('false'))
    expect(pinButtonOfRow(2).getAttribute('aria-label')).toBe('置顶')
    expect(selectedRowTitle()).toBe('置顶甲') // 选中跟随条目(键盘 P 同口径)
  })

  // B-3:点图钉不触发回填——stopPropagation 拦住 li 的双击回填,单击也不带出 copy_back。
  // 注:user-event 的 dblClick 按真实浏览器口径会补发两次 click,图钉按钮的「单击切换」各触发
  // 一次是按钮固有行为;本条只钉任务书要求的 copy_back / hide_window 为 0。
  it('点图钉不会触发回填:copy_back 调用数为 0', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()
    fakeBackend.state.calls = []

    await user.click(pinButtonOfRow(1)) // 第二条(id=2)的图钉
    await waitFor(() => expect(callsOf('toggle_pin')).toHaveLength(1))
    expect(callsOf('copy_back')).toHaveLength(0) // 单击没带出回填

    // 同一颗图钉再双击:行级 onDoubleClick(回填)必须被拦住
    await user.dblClick(pinButtonOfRow(0))
    await settleMountDebounce() // 留时间窗:若误触发回填/藏窗会被记录
    expect(callsOf('copy_back')).toHaveLength(0)
    expect(callsOf('hide_window')).toHaveLength(0)
  })
})
