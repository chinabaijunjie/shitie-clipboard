/**
 * useWatcherStopped — 剪贴板监听线程停止状态(应用级闩锁)
 *
 * WHY 模块级:「监听线程已停止」是应用级事实,不是某个面板的本地状态。
 * 主面板会被按视图条件卸载(如进设置页),状态若放在面板自己的 hook 里:
 * ① 卸载即丢失,返回面板后红字消失;② 面板不在场期间后端发出的 Tauri 事件
 * (即发即弃、无缓冲)永远收不到。闩锁与注册标记放模块级后,状态随本次运行
 * 存活、不随任何组件卸载丢失;本次运行内不复位,重启应用才能恢复监听
 * (与后端 watcher 的生命周期一致:停止意味着复制不再进历史,只有重启能恢复)。
 *
 * 契约:
 * - isWatcherStopped():读当前闩锁,可随时调用(含无组件挂载时)。
 * - watchWatcherStopped():幂等注册 Tauri 事件监听;注册失败自动重试,重试耗尽只记日志不上抛,
 *   下一次调用(如组件下一次挂载)再试。
 * - useWatcherStopped():React 视图;挂载时读当前闩锁初值(未挂载期间到达的事件
 *   直接可读)并补注册监听,订阅应用内广播保持刷新。
 * - isWatcherListenFailed() / useWatcherListenFailed():读「注册重试耗尽仍失败」标志。
 *   这条通道是「监听已停止」警告的传送带,它自己失效时用户必须被告知(提示重启应用);
 *   标志随本次运行存活,之后任一次注册成功即回落为 false。
 * - __resetWatcherStoppedForTest():仅测试用,生产代码不得调用。
 */
import { useEffect, useState } from 'react'

import { EVENTS, TAURI_EVENTS, eventBus } from '@core/events'

import { subscribeTauriEvent } from './useTauriEvent'

// 模块级闩锁:见文件头「WHY 模块级」。本次运行内不复位,重启应用才能恢复监听。
let watcherStopped = false

// 注册标记:进入 watchWatcherStopped 时同步置 true(防并发重复注册);
// 注册失败(自动重试耗尽)则置回 false,让下一次调用(如组件下一次挂载)再试。
let listening = false

// 注册失败标志:注册重试耗尽置 true;之后任一次注册成功置回 false。
// 与闩锁同为应用级事实:这条通道失效意味着「监听已停止」警告送不到用户面前,
// 界面要据此显示「事件监听失败」;变化经应用内广播通知订阅方。
let registrationFailed = false

/** 读闩锁(组件未挂载期间到达的事件也先落在这里,重新挂载时能直接读到)。 */
export function isWatcherStopped(): boolean {
  return watcherStopped
}

/** 读注册失败标志(组件未挂载期间的标志变化也先落在这里,重新挂载时能直接读到)。 */
export function isWatcherListenFailed(): boolean {
  return registrationFailed
}

/**
 * 幂等注册后端 watcher-stopped 事件监听;已注册(或在注册中)则直接返回。
 * payload(停止原因字符串)本模块不消费,只关心事件本身。
 */
export async function watchWatcherStopped(): Promise<void> {
  if (listening) return
  listening = true
  try {
    await subscribeTauriEvent<unknown>(TAURI_EVENTS.WATCHER_STOPPED, () => {
      watcherStopped = true
      eventBus.emit(EVENTS.WATCHER_STOPPED_CHANGED)
    })
    // 注册成功:若此前失败过,标志回落并广播(界面据此撤掉「事件监听失败」提示)
    if (registrationFailed) {
      registrationFailed = false
      eventBus.emit(EVENTS.WATCHER_LISTEN_FAILED_CHANGED)
    }
  } catch (error) {
    // 重试耗尽仍失败:置回 false,下一次调用(如组件下一次挂载)会再试
    listening = false
    if (!registrationFailed) {
      registrationFailed = true
      eventBus.emit(EVENTS.WATCHER_LISTEN_FAILED_CHANGED)
    }
    console.error('[useWatcherStopped] 注册监听线程停止事件失败(已重试):', error)
  }
}

/** React hook:挂载时读当前闩锁初值 + 补注册监听,订阅应用内广播保持刷新。 */
export function useWatcherStopped(): boolean {
  // 初值用函数引用延迟求值:每次挂载都读当前闩锁,未挂载期间置位的状态直接可读
  const [stopped, setStopped] = useState(isWatcherStopped)
  useEffect(() => {
    void watchWatcherStopped()
    return eventBus.on(EVENTS.WATCHER_STOPPED_CHANGED, () => setStopped(isWatcherStopped()))
  }, [])
  return stopped
}

/**
 * React hook:读注册失败标志(只读,不驱动注册——注册由 useWatcherStopped /
 * 任何 watchWatcherStopped 调用方负责;面板里两个 hook 同挂,照契约组合使用)。
 * 订阅应用内广播保持刷新:重试耗尽显 true,之后任一次注册成功回 false。
 */
export function useWatcherListenFailed(): boolean {
  const [failed, setFailed] = useState(isWatcherListenFailed)
  useEffect(
    () => eventBus.on(EVENTS.WATCHER_LISTEN_FAILED_CHANGED, () => setFailed(isWatcherListenFailed())),
    [],
  )
  return failed
}

/**
 * 仅测试用:复位闩锁、注册标记与注册失败标志。
 * 三者是模块级状态,测试用例之间必须复位,否则前一个用例的置位会污染后一个;
 * 生产代码不得调用(复位意味着忘记「监听已停止」这一事实)。
 */
export function __resetWatcherStoppedForTest(): void {
  watcherStopped = false
  listening = false
  registrationFailed = false
}
