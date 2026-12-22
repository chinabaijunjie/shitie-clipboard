/**
 * SpotlightPanel 状态位测试 — 「监听已停止」的显示逻辑
 *
 * 两块覆盖:
 * - 纯函数 statusIndicator:watcherStopped 优先于一切探活状态;
 *   探活三种状态的文案沿用现状(后端就绪 / 连接中… / 连接超时)
 * - 集成:真实组件 + 假后端;收到 clipboard://watcher-stopped 事件后
 *   顶栏出现「监听已停止，请重启应用」红字(role=status 可定位)。
 *   事件监听注册在应用级模块 useWatcherStopped(不随面板卸载丢失),
 *   所以面板的 hook 只注册 added;「卸载再挂载提示仍在」「面板不在场期间事件不丢」
 *   两条集成用例验证的正是这个归属。
 *
 * 策略同其它 SpotlightPanel 测试文件:假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit;
 * @tauri-apps/api/event 的 mock 在本文件里自己写一份按事件名存的
 * (套件里那个单槽 mock 是给别的文件用的,不动套件)。
 */
import { callsOf, fakeBackend, renderLoadedPanel, resetFakeBackend, selectedRowIndex } from '@/test/spotlightTestKit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'

import { EVENTS_FAILED_LABEL, SHORTCUT_FAILED_LABEL, SHORTCUT_UNREADABLE_LABEL, WATCHER_STOPPED_LABEL, statusIndicator } from '@components/SpotlightPanel'
import { __resetWatcherStoppedForTest } from '@hooks/useWatcherStopped'

// 按事件名存回调的 event mock(本文件私有;面板数据 hook 只注册 added,
// watcher-stopped 由应用级模块 useWatcherStopped 注册——同一份 mock 按事件名都能接住)。
// failTimes:按事件名预置的注册失败次数,listen 被调时 >0 就减一并 throw(用完为止),驱动重试路径;
// callCounts:按事件名记的 listen 调用次数,断言「重试耗尽后不再重试」用。
const statusMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  failTimes: {} as Record<string, number>,
  callCounts: {} as Record<string, number>,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    statusMock.callCounts[event] = (statusMock.callCounts[event] ?? 0) + 1
    if ((statusMock.failTimes[event] ?? 0) > 0) {
      statusMock.failTimes[event] -= 1
      throw new Error(`注册失败(${event})`)
    }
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
  statusMock.failTimes = {}
  statusMock.callCounts = {}
  // 闩锁与注册标记是 useWatcherStopped 的模块级状态,用例之间必须复位,
  // 否则前一个用例的置位会污染后一个用例的初值断言
  __resetWatcherStoppedForTest()
})

// 需要重试的用例自开假计时器;这里兜底恢复真实计时器,防泄漏到后续用例
afterEach(() => {
  vi.useRealTimers()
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

describe('statusIndicator(纯函数)', () => {
  it('(ready, false) → ready /「后端就绪」', () => {
    expect(statusIndicator('ready', false)).toEqual({ kind: 'ready', label: '后端就绪' })
  })

  it('(checking, false) → checking /「连接中…」', () => {
    expect(statusIndicator('checking', false)).toEqual({ kind: 'checking', label: '连接中…' })
  })

  it('(timeout, false) → timeout /「连接超时」', () => {
    expect(statusIndicator('timeout', false)).toEqual({ kind: 'timeout', label: '连接超时' })
  })

  it('(ready, true) → stopped / 文案常量(watcherStopped 优先于 ready)', () => {
    expect(statusIndicator('ready', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('(checking, true) → stopped / 文案常量(watcherStopped 优先于 checking)', () => {
    expect(statusIndicator('checking', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('(timeout, true) → stopped / 文案常量(watcherStopped 优先于 timeout)', () => {
    expect(statusIndicator('timeout', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
  })

  it('文案常量值一字不差(界面与测试共用这一份文案)', () => {
    expect(WATCHER_STOPPED_LABEL).toBe('监听已停止，请重启应用')
  })
})

// ============================================================
// 集成:真实组件收到 watcher-stopped 事件后顶栏显示
// ============================================================

describe('SpotlightPanel 监听已停止显示(集成)', () => {
  it('探活就绪的顶栏先没有停止文案;收到 watcher-stopped 事件后出现红字且 role=status 可定位', async () => {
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
  it('看到停止提示后卸载再挂载,提示仍在(不发第二次事件)', async () => {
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
  it('面板不在场期间到达的停止事件不丢', async () => {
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
// 纯函数 statusIndicator:快捷键状态读不到(重试一次仍读不到)的呈现与优先级
// ============================================================

describe('statusIndicator 快捷键状态读不到(纯函数)', () => {
  it("后端状态读不到('unreadable')→ shortcut 种类 + 未知提示文案常量(探活已就绪)", () => {
    expect(statusIndicator('ready', false, 'unreadable')).toEqual({
      kind: 'shortcut',
      label: SHORTCUT_UNREADABLE_LABEL,
    })
  })

  it('监听已停止优先于快捷键状态读不到(两者同现时仍显示停止)', () => {
    expect(statusIndicator('ready', true, 'unreadable')).toEqual({
      kind: 'stopped',
      label: WATCHER_STOPPED_LABEL,
    })
  })

  it('事件监听注册失败优先于快捷键状态读不到(两者同现时显示事件失败)', () => {
    expect(statusIndicator('ready', false, 'unreadable', true)).toEqual({
      kind: 'events',
      label: EVENTS_FAILED_LABEL,
    })
  })

  it('快捷键未知提示文案常量值一字不差(界面与测试共用这一份文案)', () => {
    expect(SHORTCUT_UNREADABLE_LABEL).toBe('快捷键状态未知，请到设置里确认')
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

  // 2026-12-22 行为变更:读失败不再停在「不知道」亮绿点——自动重试一次;
  // 第一次失败、重试成功的落点与旧行为的对外呈现一致(绿点在、无提示),但必须恰好读两次。
  it('读快捷键状态第一次失败、重试成功:恰好读两次,绿点在,无快捷键提示', async () => {
    // 静音并捕获生产代码的 console.warn:不污染测试输出,也顺手断言重试前的失败真的留了记录
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fakeBackend.state.nextShortcutStatusError = new Error('读取失败')
    try {
      await renderLoadedPanel()

      await waitFor(() => expect(callsOf('get_shortcut_status')).toHaveLength(2))
      // 重试成功,状态落在 ok:不出现任何快捷键提示
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith('[shortcut_status] 读取失败:', expect.any(Error))
      expect(screen.queryByRole('status')).toBeNull()
      expect(screen.getByTitle('后端就绪')).toBeInTheDocument()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('读快捷键状态两次都失败:琥珀点提示「快捷键状态未知」且可点进设置,warn 两条,绿点不在', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onOpenSettings = vi.fn()
    fakeBackend.state.shortcutStatusFailTimes = 2
    try {
      await renderLoadedPanel(3, { onOpenSettings })

      // 重试一次后仍失败:恰好读两次(不无限重试),右上角换成琥珀点提示
      expect(callsOf('get_shortcut_status')).toHaveLength(2)
      const statusEl = await screen.findByRole('status')
      expect(statusEl.textContent).toBe(SHORTCUT_UNREADABLE_LABEL)
      expect(warnSpy).toHaveBeenCalledTimes(2)
      // 点提示那一行直达设置页;「后端就绪」绿点被提示取代
      fireEvent.click(statusEl)
      expect(onOpenSettings).toHaveBeenCalledTimes(1)
      expect(screen.queryByTitle('后端就绪')).toBeNull()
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

// ============================================================
// 纯函数 statusIndicator:事件监听注册失败(自动重试耗尽)的呈现与优先级
// ============================================================

describe('statusIndicator 事件监听注册失败(纯函数)', () => {
  it('事件监听注册失败 → events 种类 + 提示文案常量(探活已就绪、快捷键正常)', () => {
    expect(statusIndicator('ready', false, 'ok', true)).toEqual({
      kind: 'events',
      label: EVENTS_FAILED_LABEL,
    })
  })

  it('监听已停止优先于事件监听注册失败(两者同现时仍显示停止)', () => {
    expect(statusIndicator('ready', true, 'failed', true)).toEqual({
      kind: 'stopped',
      label: WATCHER_STOPPED_LABEL,
    })
  })

  it('事件监听注册失败优先于快捷键没注册成功(两者同现时显示事件失败)', () => {
    expect(statusIndicator('ready', false, 'failed', true)).toEqual({
      kind: 'events',
      label: EVENTS_FAILED_LABEL,
    })
  })

  it('事件监听注册失败优先于三种探活结果(各验一次)', () => {
    for (const probe of ['ready', 'checking', 'timeout'] as const) {
      expect(statusIndicator(probe, false, 'ok', true)).toEqual({
        kind: 'events',
        label: EVENTS_FAILED_LABEL,
      })
    }
  })

  it('第四个参数不传或显式 false:结果与三个参数版一致(三种探活 × 快捷键取值挑代表)', () => {
    // 不传 shortcut / eventsBroken(两个默认参数全用上)
    expect(statusIndicator('ready', false)).toEqual({ kind: 'ready', label: '后端就绪' })
    expect(statusIndicator('timeout', true)).toEqual({ kind: 'stopped', label: WATCHER_STOPPED_LABEL })
    // 传 shortcut、不传 eventsBroken
    expect(statusIndicator('ready', false, 'failed')).toEqual({ kind: 'shortcut', label: SHORTCUT_FAILED_LABEL })
    expect(statusIndicator('checking', false, 'ok')).toEqual({ kind: 'checking', label: '连接中…' })
    expect(statusIndicator('checking', false, 'unknown')).toEqual({ kind: 'checking', label: '连接中…' })
    // eventsBroken 显式 false
    expect(statusIndicator('ready', false, 'ok', false)).toEqual({ kind: 'ready', label: '后端就绪' })
    expect(statusIndicator('timeout', false, 'failed', false)).toEqual({ kind: 'shortcut', label: SHORTCUT_FAILED_LABEL })
    expect(statusIndicator('timeout', false, 'unknown', false)).toEqual({ kind: 'timeout', label: '连接超时' })
  })

  it('事件监听失败提示文案常量值一字不差(界面与测试共用这一份文案)', () => {
    expect(EVENTS_FAILED_LABEL).toBe('事件监听失败，请重启应用')
  })
})

// ============================================================
// 集成:两个订阅(shown / added)注册重试耗尽后,顶栏出现事件失败提示
// ============================================================

describe('SpotlightPanel 事件监听注册失败显示(集成)', () => {
  /** 开假计时器(跟随真实时间,findBy 与 waitFor 照常可用)并静音生产代码的 console.error */
  function useFakeTimersAndCaptureErrors() {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    return vi.spyOn(console, 'error').mockImplementation(() => {})
  }

  /** 推进假时钟并等 React 状态落地:重试间隔 1s / 3s,每次推进后下一次 listen 尝试同步发生 */
  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it('「面板已显示」注册 3 次都失败:重试耗尽后顶栏出现提示,console.error 有记录,之后不再重试', async () => {
    statusMock.failTimes['window://shown'] = 3
    const errorSpy = useFakeTimersAndCaptureErrors()
    try {
      await renderLoadedPanel()
      // 第 1 次注册已在挂载时发生并失败
      expect(statusMock.callCounts['window://shown']).toBe(1)

      await advance(1000)
      expect(statusMock.callCounts['window://shown']).toBe(2)
      await advance(3000)
      expect(statusMock.callCounts['window://shown']).toBe(3)

      const statusEl = await screen.findByRole('status')
      expect(statusEl.textContent).toBe(EVENTS_FAILED_LABEL)
      expect(errorSpy).toHaveBeenCalledWith(
        '[useTauriEvent] 注册 window://shown 监听失败(已重试):',
        expect.any(Error),
      )

      // 再推进 60 秒:重试已耗尽,listen 不再被调
      await advance(60_000)
      expect(statusMock.callCounts['window://shown']).toBe(3)
    } finally {
      vi.useRealTimers()
      errorSpy.mockRestore()
    }
  })

  it('「面板已显示」第 1 次失败第 2 次成功:没有提示,事件到达后选中照常复位', async () => {
    statusMock.failTimes['window://shown'] = 1
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await renderLoadedPanel()
      await advance(1000)
      // 第 2 次注册成功:没有失败提示
      expect(statusMock.callCounts['window://shown']).toBe(2)
      expect(screen.queryByRole('status')).toBeNull()

      // 事件照常送达:先把选中挪到第 1 条,收到「面板已显示」后回落到第 0 条(复位)
      expect(selectedRowIndex()).toBe(0)
      fireEvent.keyDown(window, { key: 'ArrowDown' })
      expect(selectedRowIndex()).toBe(1)
      act(() => {
        emitTauriEvent('window://shown', null)
      })
      expect(selectedRowIndex()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('「有新内容」注册 3 次都失败:出现提示,初次加载的条目还在', async () => {
    statusMock.failTimes['clipboard://added'] = 3
    const errorSpy = useFakeTimersAndCaptureErrors()
    try {
      await renderLoadedPanel()
      await advance(1000)
      await advance(3000)

      expect(await screen.findByRole('status')).toHaveTextContent(EVENTS_FAILED_LABEL)
      // 列表照常可用:初次加载的三条还在(用 title 查列表行,避开右侧预览区同名的全文段落)
      expect(screen.getByTitle('第一条')).toBeInTheDocument()
      expect(screen.getByTitle('第二条')).toBeInTheDocument()
      expect(screen.getByTitle('第三条')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
      errorSpy.mockRestore()
    }
  })

  // removed 通道(已清理 / 清空历史后的删行通知)注册耗尽同样并入「事件监听失败」提示:
  // 通道死后幽灵行 + 偏大 total 回归,用户必须有一条可见线索,文案沿用 EVENTS_FAILED_LABEL。
  it('removed 通道注册 3 次都失败:同样出现提示,之后不再重试', async () => {
    statusMock.failTimes['clipboard://removed'] = 3
    const errorSpy = useFakeTimersAndCaptureErrors()
    try {
      await renderLoadedPanel()
      // 第 1 次注册已在挂载时发生并失败(added / shown 不受影响,按事件名定向注入)
      expect(statusMock.callCounts['clipboard://removed']).toBe(1)

      await advance(1000)
      expect(statusMock.callCounts['clipboard://removed']).toBe(2)
      await advance(3000)
      expect(statusMock.callCounts['clipboard://removed']).toBe(3)

      const statusEl = await screen.findByRole('status')
      expect(statusEl.textContent).toBe(EVENTS_FAILED_LABEL)
      expect(errorSpy).toHaveBeenCalledWith(
        '[useTauriEvent] 注册 clipboard://removed 监听失败(已重试):',
        expect.any(Error),
      )

      // 再推进 60 秒:重试已耗尽,listen 不再被调
      await advance(60_000)
      expect(statusMock.callCounts['clipboard://removed']).toBe(3)
    } finally {
      vi.useRealTimers()
      errorSpy.mockRestore()
    }
  })

  it('「监听已停止」通道注册 3 次都失败:同样出现提示(与应用级模块共用同一档),之后不再重试', async () => {
    statusMock.failTimes['clipboard://watcher-stopped'] = 3
    const errorSpy = useFakeTimersAndCaptureErrors()
    try {
      await renderLoadedPanel()
      // 第 1 次注册发生在面板挂载(useWatcherStopped 的应用级订阅),已失败
      expect(statusMock.callCounts['clipboard://watcher-stopped']).toBe(1)

      await advance(1000)
      expect(statusMock.callCounts['clipboard://watcher-stopped']).toBe(2)
      await advance(3000)
      expect(statusMock.callCounts['clipboard://watcher-stopped']).toBe(3)

      const statusEl = await screen.findByRole('status')
      expect(statusEl.textContent).toBe(EVENTS_FAILED_LABEL)
      expect(errorSpy).toHaveBeenCalledWith(
        '[useWatcherStopped] 注册监听线程停止事件失败(已重试):',
        expect.any(Error),
      )

      // 再推进 60 秒:重试已耗尽,listen 不再被调
      await advance(60_000)
      expect(statusMock.callCounts['clipboard://watcher-stopped']).toBe(3)
    } finally {
      vi.useRealTimers()
      errorSpy.mockRestore()
    }
  })

  it('事件监听失败提示不是按钮(不可点)', async () => {
    statusMock.failTimes['window://shown'] = 3
    const errorSpy = useFakeTimersAndCaptureErrors()
    try {
      await renderLoadedPanel()
      await advance(1000)
      await advance(3000)

      const statusEl = await screen.findByRole('status')
      expect(statusEl.textContent).toBe(EVENTS_FAILED_LABEL)
      // 那行字(及其外层)不在任何 button 里:与快捷键提示(可点直达设置)不同,这块不可点
      expect(statusEl.closest('button')).toBeNull()
      // 琥珀色走主题 CSS 变量 --badge-gold,深浅两个主题取值不同(浅色主题取更深的金色)
      expect(statusEl.getAttribute('style')).toContain('var(--badge-gold)')
    } finally {
      vi.useRealTimers()
      errorSpy.mockRestore()
    }
  })
})
