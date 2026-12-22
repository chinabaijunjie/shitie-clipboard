/**
 * useSettings 单测 — SETTINGS_CLEANUP_FAILED 时状态要跟上后端
 *
 * 背景:update_settings 在「设置已保存,但按新上限清理失败」时返回
 * SETTINGS_CLEANUP_FAILED(设置已持久化成功,不回滚)。前端若只在成功时
 * setSettings,界面内存里留着旧设置;SettingsPanel 的 save 用
 * { ...settings, ...patch } 拼完整设置再发 → 下次保存别的设置项时,
 * 刚改的上限会被那份旧设置悄悄改回去。
 *
 * 覆盖:
 * - mount 加载 get_settings → settings 就位
 * - update 成功 → 采纳后端返回(经 SettingsSchema 校验的那份)
 * - update 失败(其它错误码)→ 错误原样抛出,settings 保持旧值
 * - update 失败(SETTINGS_CLEANUP_FAILED)→ 错误照常抛出,但 settings
 *   已更新为提交的新设置(后端已存上)
 * - 首次加载失败后 reload() 成功 → settings 到位、error 清空、loading 收尾
 * - reload() 再失败 → error 置位、不向上抛
 * - 首次加载失败后 reload():请求在途时 loading 已置位、error 已清;落定后 settings 就位
 *   (reload 失败留痕 console.error 在这些用例里用 errorSpy 静音,finally 里还原)
 *
 * mock 写法照 SpotlightPanel.status.test.tsx 开头:保留 @core/api 的真实导出
 * (InvokeError / InvokeErrorCode 要参与 instanceof 判断,必须是真的),只替换 call。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettings } from './useSettings'
import { InvokeError, InvokeErrorCode } from '@core/api'
import type { Settings } from '@core/settings/models'

// ============================================================
// Mock @core/api(保留真实导出,只替换 call;按命令名配置行为)
// ============================================================

const settingsMock = vi.hoisted(() => ({
  /** 按命令名配置 call 行为:handler() 的返回值即 resolve 值,抛错即 reject。未配置的命令快速失败 */
  handlers: {} as Record<string, () => unknown>,
}))

vi.mock('@core/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api')>()),
  call: vi.fn(async (cmd: string, _args?: Record<string, unknown>) => {
    const handler = settingsMock.handlers[cmd]
    if (!handler) throw new Error(`settingsMock: 命令 ${cmd} 未配置 handler(测试夹具缺项)`)
    return handler()
  }),
}))

// ============================================================
// 测试辅助
// ============================================================

/** 一份通过 SettingsSchema 校验的合法设置(可逐字段覆盖) */
function makeSettings(extra?: Partial<Settings>): Settings {
  return {
    shortcut: 'CommandOrControl+Shift+V',
    launchVisible: true,
    maxItems: 50,
    retentionDays: 0,
    maxStorageMb: 0,
    hideOnBlur: true,
    enableSensitiveFilter: false,
    theme: 'dark',
    windowOpacity: 85,
    ...extra,
  }
}

/** flush 异步:等待 hook 内 async 调用完成 + React 状态更新生效(照 useClipboardItems.search.test.ts) */
async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** 渲染 hook 并等初次加载完成(旧设置就位),后续用例在它之上做 update */
async function renderLoadedHook() {
  settingsMock.handlers['get_settings'] = () => makeSettings()
  const rendered = renderHook(() => useSettings())
  await flushAsync()
  expect(rendered.result.current.loading).toBe(false)
  expect(rendered.result.current.settings).toEqual(makeSettings())
  return rendered
}

beforeEach(() => {
  settingsMock.handlers = {}
  vi.clearAllMocks()
})

afterEach(() => {
  settingsMock.handlers = {}
})

describe('useSettings', () => {
  it('loads_settings_on_mount', async () => {
    settingsMock.handlers['get_settings'] = () => makeSettings()
    const { result } = renderHook(() => useSettings())
    expect(result.current.loading).toBe(true)

    await flushAsync()

    expect(result.current.loading).toBe(false)
    expect(result.current.settings).toEqual(makeSettings())
    expect(result.current.error).toBeNull()
  })

  it('update_success_adopts_backend_response', async () => {
    const { result } = await renderLoadedHook()
    const submitted = makeSettings({ maxStorageMb: 50, theme: 'light' })
    const response = makeSettings({ maxStorageMb: 50, theme: 'light' })
    settingsMock.handlers['update_settings'] = () => response

    await act(async () => {
      await result.current.update(submitted)
    })

    expect(result.current.settings).toEqual(response)
  })

  it('update_failure_with_other_code_keeps_old_settings', async () => {
    const { result } = await renderLoadedHook()
    const newSettings = makeSettings({ maxStorageMb: 50 })
    settingsMock.handlers['update_settings'] = () => {
      throw new InvokeError('SHORTCUT_REGISTER_FAILED', 'x')
    }

    let caught: unknown
    await act(async () => {
      await result.current.update(newSettings).catch((e) => {
        caught = e
      })
    })

    // 错误原样抛给调用方
    expect(caught).toBeInstanceOf(InvokeError)
    const err = caught as InvokeError
    expect(err.code).toBe('SHORTCUT_REGISTER_FAILED')
    expect(err.message).toBe('x')
    // 非SETTINGS_CLEANUP_FAILED 的失败 → 后端没存上,settings 保持旧值
    expect(result.current.settings).toEqual(makeSettings())
  })

  it('update_cleanup_failed_still_adopts_new_settings_and_rethrows', async () => {
    const { result } = await renderLoadedHook()
    const newSettings = makeSettings({ maxStorageMb: 50, theme: 'light' })
    settingsMock.handlers['update_settings'] = () => {
      throw new InvokeError(
        InvokeErrorCode.SETTINGS_CLEANUP_FAILED,
        '设置已保存，但按新上限清理失败：boom',
      )
    }

    let caught: unknown
    await act(async () => {
      await result.current.update(newSettings).catch((e) => {
        caught = e
      })
    })

    // 错误照常抛给调用方(信息原样,不能吞)
    expect(caught).toBeInstanceOf(InvokeError)
    const err = caught as InvokeError
    expect(err.code).toBe(InvokeErrorCode.SETTINGS_CLEANUP_FAILED)
    expect(err.message).toBe('设置已保存，但按新上限清理失败：boom')
    // 但后端已存上新设置,状态要跟上——否则下次保存别的项会把上限改回去
    expect(result.current.settings).toEqual(newSettings)
  })

  it('reload_success_after_initial_failure_sets_settings_clears_error', async () => {
    // reload 失败时 hook 会 console.error 留痕(口径同 useStorageStats.refresh),测试里静音
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 首次加载(mount effect)失败
      settingsMock.handlers['get_settings'] = () => {
        throw new InvokeError('BACKEND_ERROR', '后端还没就绪')
      }
      const { result } = renderHook(() => useSettings())
      await flushAsync()
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('后端还没就绪')
      expect(result.current.settings).toBeNull()

      // reload() 重试成功:settings 到位、error 清空、loading 收尾
      settingsMock.handlers['get_settings'] = () => makeSettings()
      await act(async () => {
        await result.current.reload()
      })

      expect(result.current.settings).toEqual(makeSettings())
      expect(result.current.error).toBeNull()
      expect(result.current.loading).toBe(false)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('reload_failure_again_sets_error_and_does_not_throw', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      settingsMock.handlers['get_settings'] = () => {
        throw new InvokeError('BACKEND_ERROR', '第一次失败')
      }
      const { result } = renderHook(() => useSettings())
      await flushAsync()
      expect(result.current.error).toBe('第一次失败')

      // 重试仍失败:error 置为最新原因,promise 正常 resolve(不向上抛)
      settingsMock.handlers['get_settings'] = () => {
        throw new InvokeError('BACKEND_ERROR', '第二次还是失败')
      }
      await act(async () => {
        await expect(result.current.reload()).resolves.toBeUndefined()
      })

      expect(result.current.error).toBe('第二次还是失败')
      expect(result.current.loading).toBe(false)
      expect(result.current.settings).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('reload_in_flight_shows_loading_and_clears_error_until_resolve', async () => {
    // 首次加载失败 + reload 留痕都走 console.error,静音(照 useStorageStats.test 的 errorSpy 写法)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let phase: 'first' | 'second' = 'first'
      let resolveRetry!: (value: Settings) => void
      settingsMock.handlers['get_settings'] = () => {
        if (phase === 'first') throw new InvokeError('BACKEND_ERROR', '后端还没就绪')
        // 重试请求悬着不落定,钉住「在途」状态(写法照 useStorageStats.test 的 retry 在途用例)
        return new Promise<Settings>((resolve) => {
          resolveRetry = resolve
        })
      }
      const { result } = renderHook(() => useSettings())
      await flushAsync()
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('后端还没就绪')

      phase = 'second'
      let reloadPromise!: Promise<void>
      act(() => {
        reloadPromise = result.current.reload()
      })
      // 请求在途:loading 已置位(「加载设置中…」那一屏),旧 error 已清(不残留上一次的失败原因)
      expect(result.current.loading).toBe(true)
      expect(result.current.error).toBeNull()

      resolveRetry(makeSettings())
      await act(async () => {
        await reloadPromise
      })
      expect(result.current.settings).toEqual(makeSettings())
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBeNull()
      // console.error 留痕照旧保留(只对失败那次;首次加载失败触发)
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})
