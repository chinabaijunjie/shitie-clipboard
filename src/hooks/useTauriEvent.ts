/**
 * useTauriEvent — Tauri 事件订阅的公共入口(注册失败自动重试)
 *
 * 面板的「面板已显示」、列表的「有新内容」、应用级的「监听线程已停止」三处订阅原来各写一份 listen,
 * 其中两处注册失败只在控制台记一行、本次会话不再重试——用户看不到任何提示,新复制的内容却不会实时出现。
 * 现在统一走这里:注册失败按 LISTEN_RETRY_DELAYS_MS 重试,全部失败才向上报,由调用方决定要不要提示用户。
 */
import { useEffect, useRef } from 'react'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/** 注册失败后的重试间隔(毫秒):1 秒后一次、3 秒后再一次 */
export const LISTEN_RETRY_DELAYS_MS: readonly number[] = [1000, 3000]

export type TauriPayloadHandler<T> = (payload: T) => void

export interface SubscribeOptions {
  /** 重试间隔;不传用 LISTEN_RETRY_DELAYS_MS。空数组 = 不重试 */
  readonly delaysMs?: readonly number[]
  /** 返回 true 表示调用方已放弃(如组件已卸载):等待中的重试就此停手 */
  readonly isCancelled?: () => boolean
}

const NOOP_UNLISTEN: UnlistenFn = () => {}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/**
 * 订阅一个 Tauri 事件,拿到注销函数。注册失败会按 delaysMs 重试,全部失败才 reject。
 * 只管注册与重试,不管生命周期——随组件卸载注销的用下面的 useTauriEvent。
 * 等待重试期间调用方放弃 → 返回一个空操作(订阅已无意义),不算失败。
 */
export async function subscribeTauriEvent<T>(
  name: string,
  handler: TauriPayloadHandler<T>,
  options: SubscribeOptions = {},
): Promise<UnlistenFn> {
  const delays = options.delaysMs ?? LISTEN_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await listen<T>(name, (event) => handler(event.payload))
    } catch (error) {
      if (attempt >= delays.length) throw error
      await sleep(delays[attempt] ?? 0)
      if (options.isCancelled?.()) return NOOP_UNLISTEN
    }
  }
}

/**
 * 随组件挂载订阅、卸载注销。注册失败自动重试;重试耗尽仍失败 → console.error,并调 onFailed
 * (由调用方决定要不要提示用户)。handler / onFailed 每次渲染取最新的,不会因为换了函数引用而重新订阅。
 */
export function useTauriEvent<T>(
  name: string,
  handler: TauriPayloadHandler<T>,
  onFailed?: (error: unknown) => void,
): void {
  const handlerRef = useRef(handler)
  const onFailedRef = useRef(onFailed)
  useEffect(() => {
    handlerRef.current = handler
    onFailedRef.current = onFailed
  })
  useEffect(() => {
    let disposed = false
    let unlisten: UnlistenFn | null = null
    void subscribeTauriEvent<T>(name, (payload) => handlerRef.current(payload), { isCancelled: () => disposed })
      .then((off) => {
        // 异步拿到注销函数时组件可能已卸载(StrictMode 双挂载也会先走一次清理):已卸载则立即注销,防泄漏
        if (disposed) {
          off()
          return
        }
        unlisten = off
      })
      .catch((error: unknown) => {
        console.error(`[useTauriEvent] 注册 ${name} 监听失败(已重试):`, error)
        if (!disposed) onFailedRef.current?.(error)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [name])
}
