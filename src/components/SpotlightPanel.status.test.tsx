/**
 * SpotlightPanel 状态位测试 — 「监听已停止」的显示逻辑
 *
 * 两块覆盖:
 * - 纯函数 statusIndicator(P1–P6):watcherStopped 优先于一切探活状态;
 *   探活三种状态的文案沿用现状(后端就绪 / 连接中… / 连接超时)
 * - 集成(I1–I3):真实组件 + 假后端;收到 clipboard://watcher-stopped 事件后
 *   顶栏出现「监听已停止，请重启应用」红字(role=status 可定位)。
 *   事件监听注册在应用级模块 useWatcherStopped(不随面板卸载丢失),
 *   所以面板的 hook 只注册 added;I2/I3 验证的正是这个归属。
 *
 * 策略同其它 SpotlightPanel 测试文件:假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit;
 * @tauri-apps/api/event 的 mock 在本文件里自己写一份按事件名存的
 * (套件里那个单槽 mock 是给别的文件用的,不动套件)。
 */
import { callsOf, fakeBackend, renderLoadedPanel, resetFakeBackend } from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'

import { SHORTCUT_FAILED_LABEL, WATCHER_STOPPED_LABEL, statusIndicator } from '@components/SpotlightPanel'
import { __resetWatcherStoppedForTest } from '@hooks/useWatcherStopped'

// 按事件名存回调的 event mock(本文件私有;面板数据 hook 只注册 added,
// watcher-stopped 由应用级模块 useWatcherStopped 注册——同一份 mock 按事件名都能接住)
const statusMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    statusMock.callbacks[event] = cb
    return () => {
      delete statusMock.callbacks[event]
    }
  }),
}))

// 保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call(照 selection 文件写法)
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => fakeBackend.handle(cmd, args),
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照其它 SpotlightPanel 测试文件)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(() => {
  resetFakeBackend()
  statusMock.callbacks = {}
  // 闩锁与注册标记是 useWatcherStopped 的模块级状态,用例之间必须复位,
  // 否则前一个用例的置位会污染后一个用例的初值断言
  __resetWatcherStoppedForTest()
})

/** 手动触发某事件名的后端 emit(payload 与 Rust emit 对齐:watcher-stopped 为原因字符串) */
function emitTauriEvent(name: string, payload: unknown): void {
  const cb = statusMock.callbacks[name]
  if (!cb) throw new Error(`emitTauriEvent: 事件 ${name} 尚未注册监听`)
  cb({ payload })
}

const STOP_REASON = 'watcher exited unexpectedly'

// ============================================================
// 纯函数 statusIndicator(可单测)
// ============================================================

describe('statusIndicator(WP-4b 纯函数)', () => {
  it('P1:(ready, false) → ready /「后端就绪」', () => {
    expect(statusIndicator('ready', false)).toEqual({ kind: 'ready', label: '后端就绪' })
  })

  it('P2:(checking, false) → checking /「连接中…」', () => {
    expect(statusIndicator('checking', false)).toEqual({ kind: 'checking', label: '连接中…' })
  })

  it('P3:(timeout, false) → timeout /「连接超时」', () => {
    expect(statusIndicator('timeout', false)).toEqual({ kind: 'timeout', label: '连接超时' })
  })

  it('P4:(ready, true) → stopped / 文案常量(watcherStopped 优先于 ready)', () => {
    expect(statusIndicator('ready', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('P5:(checking, true) → stopped / 文案常量(watcherStopped 优先于 checking)', () => {
    expect(statusIndicator('checking', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('P6:(timeout, true) → stopped / 文案常量(watcherStopped 优先于 timeout)', () => {
    expect(statusIndicator('timeout', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('文案常量值一字不差(界面与测试共用这一份文案)', () => {
    expect(WATCHER_STOPPED_LABEL).toBe('监听已停止，请重启应用')
  })
})

// ============================================================
// 集成:真实组件收到 watcher-stopped 事件后顶栏显示
// ============================================================

describe('SpotlightPanel 监听已停止显示(WP-4b 集成)', () => {
  it('I1:探活就绪的顶栏先没有停止文案;收到 watcher-stopped 事件后出现红字且 role=status 可定位', async () => {
    await renderLoadedPanel()

    // 对照:探活就绪(ready)时顶栏没有停止文案
    expect(screen.queryByText(WATCHER_STOPPED_LABEL)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()

    act(() => {
      emitTauriEvent('clipboard://watcher-stopped', STOP_REASON)
    })

    const statusEl = screen.getByRole('status')
    expect(statusEl.textContent).toBe(WATCHER_STOPPED_LABEL)
    expect(screen.getByText(WATCHER_STOPPED_LABEL)).toBeInTheDocument()
  })

  // 监听已停止是应用级事实(闩锁在 useWatcherStopped 模块级):面板按视图条件卸载
  // (如进设置页再返回)不应把提示弄丢,也不需要后端再发一次事件。
  it('I2:看到停止提示后卸载再挂载,提示仍在(不发第二次事件)', async () => {
    const view = await renderLoadedPanel()

    act(() => {
      emitTauriEvent('clipboard://watcher-stopped', STOP_REASON)
    })
    expect(screen.getByRole('status').textContent).toBe(WATCHER_STOPPED_LABEL)

    view.unmount()
    // 不发事件再挂载:提示不能随面板卸载丢失
    await renderLoadedPanel()
    expect(screen.getByRole('status').textContent).toBe(WATCHER_STOPPED_LABEL)
  })

  // 后端事件即发即弃、无缓冲:面板不在场期间(如用户停在设置页)到达的停止事件
  // 必须先落进应用级闩锁,面板重新挂载时直接读出来。
  it('I3:面板不在场期间到达的停止事件不丢', async () => {
    const view = await renderLoadedPanel()
    view.unmount()

    // 面板已卸载,事件照常送达(应用级监听不随面板卸载注销)
    act(() => {
      emitTauriEvent('clipboard://watcher-stopped', STOP_REASON)
    })

    await renderLoadedPanel()
    expect(screen.getByRole('status').textContent).toBe(WATCHER_STOPPED_LABEL)
  })
})

// ============================================================
// 纯函数 statusIndicator:快捷键没注册成功的呈现与优先级
// ============================================================

describe('statusIndicator 快捷键没注册成功(纯函数)', () => {
  it('后端报告快捷键没注册成功 → shortcut 种类 + 提示文案常量(探活已就绪)', () => {
    expect(statusIndicator('ready', false, 'failed')).toEqual({
      kind: 'shortcut',
      label: SHORTCUT_FAILED_LABEL,
    })
  })

  it('监听已停止优先于快捷键没注册成功(两者同现时仍显示停止)', () => {
    expect(statusIndicator('ready', true, 'failed')).toEqual({
      kind: 'stopped',
      label: WATCHER_STOPPED_LABEL,
    })
  })

  it('快捷键正常或未知时不改变原有呈现(三种探活状态各验一次)', () => {
    for (const shortcut of ['ok', 'unknown'] as const) {
      expect(statusIndicator('ready', false, shortcut)).toEqual({ kind: 'ready', label: '后端就绪' })
      expect(statusIndicator('checking', false, shortcut)).toEqual({ kind: 'checking', label: '连接中…' })
      expect(statusIndicator('timeout', false, shortcut)).toEqual({ kind: 'timeout', label: '连接超时' })
    }
  })

  it('快捷键提示文案常量值一字不差(界面与测试共用这一份文案)', () => {
    expect(SHORTCUT_FAILED_LABEL).toBe('快捷键未生效，可能被其它应用占用；请到设置里更换')
  })
})

// ============================================================
// 集成:真实组件 + 假后端,面板后端就绪后读取快捷键注册状态并显示
// ============================================================

describe('SpotlightPanel 快捷键没注册成功显示(集成)', () => {
  const FAILED = { registered: false, error: '被占用' }

  it('后端报告快捷键没注册成功:顶栏出现提示文字(role=status 可定位)', async () => {
    await renderLoadedPanel(3, { shortcutStatus: FAILED })

    const statusEl = await screen.findByRole('status')
    expect(statusEl.textContent).toBe(SHORTCUT_FAILED_LABEL)
    expect(screen.getByText(SHORTCUT_FAILED_LABEL)).toBeInTheDocument()
  })

  it('点快捷键提示那一行:打开设置页的回调被调一次', async () => {
    const onOpenSettings = vi.fn()
    await renderLoadedPanel(3, { shortcutStatus: FAILED, onOpenSettings })

    fireEvent.click(await screen.findByRole('status'))

    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('快捷键已注册(默认):顶栏没有快捷键提示', async () => {
    await renderLoadedPanel()

    // 确认面板确实读过一次快捷键状态(已注册),再断言没有提示——防止「没调接口」造成假绿
    await waitFor(() => expect(callsOf('get_shortcut_status')).toHaveLength(1))
    expect(screen.queryByText(SHORTCUT_FAILED_LABEL)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('读快捷键状态出错:顶栏没有快捷键提示,状态位照常显示探活结果', async () => {
    // 静音并捕获生产代码的 console.warn:不污染测试输出,也顺手断言兜底路径真的走了
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fakeBackend.state.nextShortcutStatusError = new Error('读取失败')
    try {
      await renderLoadedPanel()

      await waitFor(() => expect(callsOf('get_shortcut_status')).toHaveLength(1))
      expect(warnSpy).toHaveBeenCalledWith('[shortcut_status] 读取失败:', expect.any(Error))
      expect(screen.queryByText(SHORTCUT_FAILED_LABEL)).toBeNull()
      expect(screen.queryByRole('status')).toBeNull()
      expect(screen.getByTitle('后端就绪')).toBeInTheDocument()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('卸载再重挂(换好快捷键再回来):重新读状态,提示消失', async () => {
    const view = await renderLoadedPanel(3, { shortcutStatus: FAILED })
    expect((await screen.findByRole('status')).textContent).toBe(SHORTCUT_FAILED_LABEL)

    view.unmount()
    // 「到设置里换好快捷键再回来」:假后端改成已注册;重挂的面板会重新读一次
    fakeBackend.state.shortcutStatus = { registered: true, error: null }
    await renderLoadedPanel()

    await waitFor(() => expect(callsOf('get_shortcut_status')).toHaveLength(2))
    expect(screen.queryByText(SHORTCUT_FAILED_LABEL)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })
})
