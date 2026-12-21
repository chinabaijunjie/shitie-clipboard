/**
 * useShortcutStatus — 快捷键注册状态 hook。
 *
 * 管什么:探活成功后向后端读一次快捷键注册状态(ok / failed / unknown)。
 * 为什么单独放:读取时机挂在探活时序上,是独立于列表数据的后端状态关注点。
 */
import { useEffect, useState } from 'react'

import { fetchShortcutStatus } from '@core/api'
import type { ProbeStatus, ShortcutRegistration } from './status'

export function useShortcutStatus(probe: ProbeStatus): ShortcutRegistration {
  // 快捷键注册状态:unknown = 还没读到 / ok = 已注册 / failed = 没注册成功(多半被其它应用占用)
  const [shortcutState, setShortcutState] = useState<ShortcutRegistration>('unknown')
  // 后端就绪后读一次快捷键注册状态(探活成功才读;读不到就当不知道,不打扰)
  useEffect(() => {
    if (probe !== 'ready') return
    let cancelled = false
    void fetchShortcutStatus()
      .then((s) => { if (!cancelled) setShortcutState(s.registered ? 'ok' : 'failed') })
      .catch((e: unknown) => {
        // 读不到状态时不提示:这只是附加信息,不该盖住真正的探活结果。留一条控制台记录方便排查
        console.warn('[shortcut_status] 读取失败:', e)
      })
    return () => { cancelled = true }
  }, [probe])
  return shortcutState
}
