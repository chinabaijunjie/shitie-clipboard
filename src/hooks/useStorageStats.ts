/**
 * useStorageStats — 存储统计 hook
 *
 * 职责(单一):加载存储统计数据 + 清除后刷新。
 * - 初次加载:invoke('get_storage_stats')
 * - 清除历史:invoke('clear_history') → 成功后 refresh
 * - 加载失败:console.error 留档,同时把可展示的原因放进 error——
 *   stats 为 null 不代表历史是空的,只是这次没读出来
 *
 * 不关心 UI 怎么展示(那是 StorageStatsPanel 的事)。
 */
import { useCallback, useEffect, useState } from 'react'

import { call } from '@core/api'
import { StorageStatsSchema } from '@core/types/models'
import type { StorageStats } from '@core/types/models'
import { toErrorMessage } from '@core/utils'

export interface UseStorageStatsResult {
  stats: StorageStats | null
  loading: boolean
  /** 最近一次统计加载的失败原因;null 表示当前 stats 可用 */
  error: string | null
  /** 重新加载统计数据 */
  refresh: () => Promise<void>
  /** 加载失败后的重试入口:清 error、置 loading 后重拉(卡片回到「统计中…」);失败置 error、不向上抛 */
  retry: () => Promise<void>
  /** 清空所有历史(调后端 clear_history),成功后自动刷新 */
  clearAll: () => Promise<void>
}

export function useStorageStats(): UseStorageStatsResult {
  const [stats, setStats] = useState<StorageStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const raw = await call<unknown>('get_storage_stats')
      // §8 边界校验:后端响应进入即用 Zod 校验
      const parsed = StorageStatsSchema.parse(raw)
      setStats(parsed)
      setError(null)
    } catch (e) {
      console.error('[useStorageStats] 加载统计失败:', e)
      setError(toErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  // 加载失败后的重试入口:先清 error、置 loading(卡片回到「统计中…」)再重拉;
  // 失败照旧置 error、不向上抛。与 refresh 的分工:refresh 是「不置 loading 的
  // 静默刷新」(保存设置后用,卡片不闪),retry 才带加载态。
  const retry = useCallback(async () => {
    setError(null)
    setLoading(true)
    await refresh()
  }, [refresh])

  // 初次加载
  useEffect(() => {
    void refresh()
  }, [refresh])

  const clearAll = useCallback(async () => {
    await call<void>('clear_history')
    await refresh()
  }, [refresh])

  return { stats, loading, error, refresh, retry, clearAll }
}
