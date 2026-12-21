/**
 * useProbeStatus — 后端探活 hook。
 *
 * 管什么:探活状态(checking / ready / timeout)与「ping 通即就绪、失败按节奏重试」的循环,
 * 以及超时 / 重试节奏的三个常量。
 * 为什么单独放:探活是独立的后端健康关注点,组件只读结果去呈现状态位。
 */
import { useEffect, useState } from 'react'

import { call } from '@core/api'
import type { ProbeStatus } from './status'

/** 探活超时(ms) */
const PROBE_TIMEOUT_MS = 5000

/** 探活失败后的重试间隔:超时前快速重试,超时后放慢(界面已显示「连接超时」,不必高频轰炸) */
const PROBE_RETRY_FAST_MS = 100
const PROBE_RETRY_SLOW_MS = 1000

export function useProbeStatus(): ProbeStatus {
  const [probe, setProbe] = useState<ProbeStatus>('checking')
  // 探活:列表加载成功即代表后端就绪
  useEffect(() => {
    let cancelled = false
    let warned = false
    const startedAt = Date.now()
    const deadline = window.setTimeout(() => {
      if (!cancelled) setProbe('timeout')
    }, PROBE_TIMEOUT_MS)

    const probeOnce = async () => {
      if (cancelled) return
      try {
        await call<string>('ping')
        if (!cancelled) {
          window.clearTimeout(deadline)
          setProbe('ready')
        }
      } catch (e) {
        if (cancelled) return
        // 首次失败留一条痕:失败会持续到后端起来,每次都记只会刷屏
        if (!warned) {
          warned = true
          console.warn('[probe] 探活失败,重试中:', e)
        }
        // 间隔按「开始时间 + 已过时长」算,不读探活 state:state 只服务 UI 呈现,读它会让节奏跟着渲染时序走
        const elapsed = Date.now() - startedAt
        const delay = elapsed >= PROBE_TIMEOUT_MS ? PROBE_RETRY_SLOW_MS : PROBE_RETRY_FAST_MS
        window.setTimeout(probeOnce, delay)
      }
    }
    void probeOnce()

    return () => {
      cancelled = true
      window.clearTimeout(deadline)
    }
  }, [])
  return probe
}
