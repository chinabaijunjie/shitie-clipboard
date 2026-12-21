/**
 * useActionError — 底栏操作错误提示 hook。
 *
 * 管什么:操作错误文案 + showActionError(设置提示并自动清除,新提示顶替旧提示重新计时)
 * 与卸载时清定时器。
 * 为什么单独放:定时器生命周期自成一块,回填 / 删除 / 置顶 / 隐藏面板共用同一个提示出口。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

/** 操作错误提示的自动清除时间(ms) */
const ACTION_ERROR_MS = 3000

export function useActionError(): { actionError: string | null; showActionError: (msg: string) => void } {
  const [actionError, setActionError] = useState<string | null>(null)
  const actionErrorTimerRef = useRef<number | null>(null)
  /** 设置操作错误(回填/删除/置顶失败时),ACTION_ERROR_MS 后自动清除。新提示顶替旧提示并重新计时——
   *  必须先清旧定时器,否则旧提示的定时器会把新提示提前清掉。 */
  const showActionError = useCallback((msg: string) => {
    setActionError(msg)
    if (actionErrorTimerRef.current !== null) window.clearTimeout(actionErrorTimerRef.current)
    actionErrorTimerRef.current = window.setTimeout(() => {
      actionErrorTimerRef.current = null
      setActionError(null)
    }, ACTION_ERROR_MS)
  }, [])
  // 卸载时清定时器,避免卸载后还 setState
  useEffect(() => () => {
    if (actionErrorTimerRef.current !== null) window.clearTimeout(actionErrorTimerRef.current)
  }, [])
  return { actionError, showActionError }
}
