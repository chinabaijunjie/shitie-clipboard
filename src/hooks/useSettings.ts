/**
 * useSettings — 设置数据 hook
 *
 * 职责(单一):管理用户设置的加载 + 更新。
 * - 初次加载:invoke('get_settings')
 * - 更新:invoke('update_settings', { newSettings })
 * - autostart 状态:直接调 @tauri-apps/plugin-autostart(不走 settings.json)
 *
 * 不关心 UI 怎么展示(那是 SettingsPanel 的事)。
 */
import { useCallback, useEffect, useState } from 'react'

import { call, InvokeError, InvokeErrorCode } from '@core/api'
import { SettingsSchema } from '@core/settings/models'
import type { Settings } from '@core/settings/models'
import { toErrorMessage } from '@core/utils'

export interface UseSettingsResult {
  settings: Settings | null
  loading: boolean
  error: string | null
  /** 加载失败后的重试入口:置 loading、清 error 后重新读;失败置 error、不向上抛 */
  reload: () => Promise<void>
  /** 更新设置(完整替换)。失败抛错给调用方处理。SETTINGS_CLEANUP_FAILED 时设置已存上,状态照样更新,再抛错。 */
  update: (newSettings: Settings) => Promise<void>
}

export function useSettings(): UseSettingsResult {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // 初次加载与重试共用同一个入口。不带卸载取消守卫,也没有「最新请求获胜」的时序守卫
  // (照 useStorageStats.refresh 的写法):卸载后的 setState 在 React 18 是无害空操作;
  // 并发 reload 在界面上到不了——重试按钮只在「非加载中」的错误分支里,而这里第一步就置 loading。
  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const raw = await call<unknown>('get_settings')
      // §8 边界校验:后端响应进入即用 Zod 校验
      const parsed = SettingsSchema.parse(raw)
      setSettings(parsed)
      setLoading(false)
    } catch (e) {
      // 留痕:带 InvokeError 的 code 与堆栈,方便排查(口径同 useStorageStats.refresh)
      console.error('[settings] 读取设置失败:', e)
      setError(toErrorMessage(e))
      setLoading(false)
    }
  }, [])

  // 初次加载
  useEffect(() => {
    void reload()
  }, [reload])

  const update = useCallback(async (newSettings: Settings) => {
    try {
      const raw = await call<unknown>('update_settings', { newSettings })
      const parsed = SettingsSchema.parse(raw)
      setSettings(parsed)
    } catch (e) {
      // 「设置已保存,但按新上限清理失败」:后端已经存上了新设置,这里也要跟上——
      // 否则界面留着旧值,下次保存别的设置项时会把刚改的上限悄悄改回去。错误照常抛给调用方显示
      if (e instanceof InvokeError && e.code === InvokeErrorCode.SETTINGS_CLEANUP_FAILED) {
        setSettings(newSettings)
      }
      throw e
    }
  }, [])

  return { settings, loading, error, reload, update }
}
