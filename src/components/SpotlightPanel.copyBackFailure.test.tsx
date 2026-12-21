/**
 * SpotlightPanel 回填 / 隐藏失败路径测试 — 真实组件 + 假 Tauri 后端。
 *
 * 覆盖:
 * - copy_back 成功、只是 hide_window 失败:底栏提示「已回填，但隐藏窗口失败:…」——
 *   剪贴板此刻已改写成功,提示不能写成「回填失败」,那会诱导用户再按一次
 * - copy_back 失败:报「回填失败:…」,回填没成功就不触发 hide_window
 * - 按 Esc 隐藏面板失败:底栏出现「隐藏窗口失败:…」,失败被 catch、无未处理 rejection
 *
 * 策略同其它 SpotlightPanel 测试文件:假后端 / 夹具 / 辅助函数在 @/test/spotlightTestKit;
 * 通信层 mock 在本文件自己写一份——call 需要按命令注入拒绝错误(hide_window / copy_back /
 * ping),套件里的统一 mock 不带这些开关。
 */
import {
  fakeBackend,
  renderLoadedPanel,
  resetFakeBackend,
  settleMountDebounce,
} from '@/test/spotlightTestKit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { SpotlightPanel } from '@components/SpotlightPanel'

// 按事件名存回调的 event mock(added / shown 照常注册;面板数据 hook 与应用级订阅都能接住)
const panelMock = vi.hoisted(() => ({
  callbacks: {} as Record<string, (event: { payload: unknown }) => void>,
  /** 按命令名记的 call 次数(注入错误的调用到不了假后端的调用日志,计数器放注入之前) */
  attempts: { copy_back: 0, hide_window: 0, ping: 0 } as Record<string, number>,
  /** 下一次 copy_back 调用以该错误拒绝(null = 正常);用完即清空 */
  nextCopyBackError: null as unknown,
  /** 下一次 hide_window 调用以该错误拒绝(null = 正常);用完即清空 */
  nextHideWindowError: null as unknown,
  /** ping 持续以该错误拒绝(null = 正常返回);探活失败路径用,不被消费清空 */
  pingError: null as unknown,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
    panelMock.callbacks[event] = cb
    return () => {
      delete panelMock.callbacks[event]
    }
  }),
}))

// 保留 @core/api 的真实导出(InvokeError / InvokeErrorCode 等),只替换 call:
// hideWindow 内部同样走这里的 call,错误注入对两条调用路径都生效
vi.mock('@core/api/invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api/invoke')>()),
  call: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'copy_back' || cmd === 'hide_window' || cmd === 'ping') {
      panelMock.attempts[cmd] = (panelMock.attempts[cmd] ?? 0) + 1
    }
    if (cmd === 'copy_back' && panelMock.nextCopyBackError !== null) {
      const err = panelMock.nextCopyBackError
      panelMock.nextCopyBackError = null
      throw err
    }
    if (cmd === 'hide_window' && panelMock.nextHideWindowError !== null) {
      const err = panelMock.nextHideWindowError
      panelMock.nextHideWindowError = null
      throw err
    }
    if (cmd === 'ping' && panelMock.pingError !== null) {
      throw panelMock.pingError
    }
    return fakeBackend.handle(cmd, args)
  },
}))

// convertFileSrc 依赖 Tauri 运行时,测试环境 mock 掉(照其它 SpotlightPanel 测试文件)
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => `asset://mock${path}`,
}))

beforeEach(() => {
  resetFakeBackend()
  panelMock.callbacks = {}
  panelMock.attempts = { copy_back: 0, hide_window: 0, ping: 0 }
  panelMock.nextCopyBackError = null
  panelMock.nextHideWindowError = null
  panelMock.pingError = null
})

describe('回填成功但隐藏窗口失败', () => {
  it('copy_back 成功、hide_window 失败:底栏提示「已回填,但隐藏窗口失败:…」,不报「回填失败」', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    panelMock.nextHideWindowError = new Error('窗口已被关闭')
    await user.keyboard('{Enter}')

    // 两条命令都被发起(隐藏确实尝试过,只是失败了)
    await waitFor(() => expect(panelMock.attempts['hide_window']).toBe(1))
    expect(panelMock.attempts['copy_back']).toBe(1)
    // 提示说的是「已回填，但隐藏窗口失败」,带着隐藏失败的原因
    const msg = await screen.findByText(/已回填，但隐藏窗口失败/)
    expect(msg).toHaveTextContent('窗口已被关闭')
    // 提示不能写成「回填失败」:剪贴板已改写成功,那样写会诱导用户再按一次
    expect(screen.queryByText(/回填失败/)).toBeNull()
  })

  it('copy_back 失败:仍报「回填失败:…」,且不触发 hide_window', async () => {
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    panelMock.nextCopyBackError = new Error('存储层拒绝')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(panelMock.attempts['copy_back']).toBe(1))
    const msg = await screen.findByText(/回填失败/)
    expect(msg).toHaveTextContent('存储层拒绝')
    // 回填没成功,不能去藏窗口
    expect(panelMock.attempts['hide_window']).toBe(0)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(panelMock.attempts['hide_window']).toBe(0)
  })
})

describe('按 Esc 隐藏面板失败', () => {
  /** 挂上 unhandledRejection 监听,返回读取计数的取回函数(测试收尾必须调 off) */
  function trackUnhandledRejections(): { count: () => number; off: () => void } {
    const reasons: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      reasons.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)
    return {
      count: () => reasons.length,
      off: () => process.off('unhandledRejection', onUnhandledRejection),
    }
  }

  it('搜索框聚焦、无搜索词时按 Esc,hide_window 失败:出现「隐藏窗口失败:…」,无未处理 rejection', async () => {
    const unhandled = trackUnhandledRejections()
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    try {
      panelMock.nextHideWindowError = new Error('窗口管理器无响应')
      await user.click(screen.getByRole('textbox'))
      await user.keyboard('{Escape}')

      expect(panelMock.attempts['hide_window']).toBe(1)
      const msg = await screen.findByText(/隐藏窗口失败/)
      expect(msg).toHaveTextContent('窗口管理器无响应')

      // 失败必须被 catch:留出微任务与计时器窗口,若有漏网 rejection 此刻必然已触发
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      expect(unhandled.count()).toBe(0)
    } finally {
      unhandled.off()
    }
  })

  it('非聚焦时按 Esc,hide_window 失败:同样出现提示,无未处理 rejection', async () => {
    const unhandled = trackUnhandledRejections()
    const user = userEvent.setup()
    await renderLoadedPanel()
    await settleMountDebounce()

    try {
      panelMock.nextHideWindowError = new Error('窗口已被销毁')
      await user.keyboard('{Escape}')

      expect(panelMock.attempts['hide_window']).toBe(1)
      const msg = await screen.findByText(/隐藏窗口失败/)
      expect(msg).toHaveTextContent('窗口已被销毁')

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      expect(unhandled.count()).toBe(0)
    } finally {
      unhandled.off()
    }
  })
})

describe('探活轮询节奏(假计时器)', () => {
  it('ping 一直失败:5 秒内每 100ms 重试一次,超时后间隔拉长到 1000ms;首次失败只 warn 一次', async () => {
    panelMock.pingError = new Error('后端未就绪')
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
      // 挂载即发起第一次探活;留微任务让首次失败落地
      await act(async () => {})
      expect(panelMock.attempts['ping']).toBe(1)
      // 首次失败记一条 warn:钉住「持续失败也只 warn 一次」的口径
      expect(warnSpy).toHaveBeenCalledTimes(1)

      // 5 秒内:每 100ms 一次(t=100..4900 共 49 次重试 + 首次 = 50)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900)
      })
      expect(panelMock.attempts['ping']).toBe(50)
      // t=5000 恰是超时点:这一次之后按慢节奏
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(panelMock.attempts['ping']).toBe(51)
      // 这次失败已落在超时点之后:排出的间隔是 1000ms,推进 1000ms 恰好触到一次
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(panelMock.attempts['ping']).toBe(52)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(panelMock.attempts['ping']).toBe(53)
      // 失败持续重试,但 warn 只在首次
      expect(warnSpy).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })

  it('超时后 ping 恢复:状态回到「后端就绪」,轮询停止', async () => {
    panelMock.pingError = new Error('后端未就绪')
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const view = render(<SpotlightPanel onOpenSettings={() => {}} />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(screen.getByTitle('连接超时')).toBeInTheDocument()

      // 后端恢复:下一次(慢节奏)探活成功 → ready
      panelMock.pingError = null
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(screen.getByTitle('后端就绪')).toBeInTheDocument()

      // 回归守护:恢复到「后端就绪」后轮询就停——探活成功不排下一次,再推进 5 秒次数不变
      const after = panelMock.attempts['ping']
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(panelMock.attempts['ping']).toBe(after)
      view.unmount()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })
})
