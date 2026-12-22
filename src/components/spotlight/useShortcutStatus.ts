/**
 * useShortcutStatus — 快捷键注册状态 hook。
 *
 * 管什么:探活成功后向后端读一次快捷键注册状态(ok / failed / unknown),
 * 第一次读取失败立即重试一次,两次都失败置 unreadable(状态未知)。
 * 为什么单独放:读取时机挂在探活时序上,是独立于列表数据的后端状态关注点。
 */
import { useEffect, useState } from 'react'

import { fetchShortcutStatus } from '@core/api'
import type { ProbeStatus, ShortcutRegistration } from './status'

export function useShortcutStatus(probe: ProbeStatus): ShortcutRegistration {
  // 快捷键注册状态:unknown = 还没读到 / ok = 已注册 / failed = 没注册成功(多半被其它应用占用) /
  // unreadable = 重试一次仍读不到(右上角提示「快捷键状态未知」，见 statusIndicator)
  const [shortcutState, setShortcutState] = useState<ShortcutRegistration>('unknown')
  // 后端就绪后读一次快捷键注册状态(探活成功才读);读失败立即重试一次,
  // 两次都失败置 'unreadable'——右上角换琥珀点提示,不再被绿点「后端就绪」盖住。
  // 每次失败各留一条控制台记录方便排查;cleanup 之后(卸载或 probe 变了)不再写 state;
  // 失败触发的那一次重试请求本身不拦(只读请求,结果作废)。
  useEffect(() => {
    if (probe !== 'ready') return
    let cancelled = false
    /** 读一次状态;rejected 时走 onFail(记 warn 并决定重试),成功则按 registered 落 state */
    const attempt = (onFail: (e: unknown) => void): Promise<void> =>
      fetchShortcutStatus()
        .then((s) => { if (!cancelled) setShortcutState(s.registered ? 'ok' : 'failed') })
        .catch((e: unknown) => {
          console.warn('[shortcut_status] 读取失败:', e)
          onFail(e)
        })
    void attempt(() => {
      // 第一次失败:立即重试一次;重试也失败(cancelled 后不写)才置「未知」
      void attempt(() => { if (!cancelled) setShortcutState('unreadable') })
    })
    return () => { cancelled = true }
  }, [probe])
  return shortcutState
}
