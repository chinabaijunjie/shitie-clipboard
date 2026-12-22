/**
 * 状态位纯逻辑 — 右上角状态位的类型、共用文案与呈现计算。
 *
 * 管什么:探活状态类型、六种呈现种类、四句界面与测试共用的提示文案、statusIndicator 纯函数。
 * 为什么单独放:呈现优先级规则与文案要被组件、hook、测试三方共用,且可脱离 React 单测。
 */

/** 探活状态:checking 探活中 / ready 就绪 / timeout 超时 */
export type ProbeStatus = 'checking' | 'ready' | 'timeout'

/** 右上角状态位的呈现种类。stopped = 监听线程已停止(优先于一切探活状态);events = 事件监听注册失败(仅次于 stopped);shortcut = 快捷键没注册成功(排在 stopped、events 之后) */
export type StatusKind = 'ready' | 'checking' | 'timeout' | 'stopped' | 'shortcut' | 'events'

/** 状态位的呈现(纯函数 statusIndicator 的返回):kind 决定长相,label 决定文案 */
export interface StatusIndicator {
  readonly kind: StatusKind
  readonly label: string
}

/** 监听已停止的提示文案(界面与测试共用这一份文案) */
export const WATCHER_STOPPED_LABEL = '监听已停止，请重启应用'

/** 快捷键没注册成功时的提示文案(界面与测试共用这一份文案) */
export const SHORTCUT_FAILED_LABEL = '快捷键未生效，可能被其它应用占用；请到设置里更换'

/** 事件监听注册失败(自动重试后仍失败)时的提示文案(界面与测试共用这一份文案) */
export const EVENTS_FAILED_LABEL = '事件监听失败，请重启应用'

/** 快捷键注册状态读不到(自动重试一次仍读不到)时的提示文案(界面与测试共用这一份文案) */
export const SHORTCUT_UNREADABLE_LABEL = '快捷键状态未知，请到设置里确认'

/** 快捷键注册状态:ok 已注册 / failed 没注册成功 / unknown 还没读到 / unreadable 重试一次仍读不到 */
export type ShortcutRegistration = 'ok' | 'failed' | 'unknown' | 'unreadable'

/**
 * 计算右上角状态位的呈现(纯函数,可单测)。
 *
 * - watcherStopped 为真 → stopped(监听已停止),优先于一切探活状态:
 *   应用还活着但复制不再进历史,这比探活结果更需要被看到
 * - eventsBroken 为真 → events:四条事件通道(shown / added / watcher-stopped / removed)
 *   任一订阅注册失败(自动重试耗尽)——新复制的内容可能不会实时出现、已清理的条目可能
 *   留在列表里(搜索 / 筛选 / 重启后恢复)、面板呼出复位可能收不到,用户必须知道
 * - shortcut 为 'failed'(后端报告快捷键没注册成功)→ shortcut,优先于探活结果、仅次于监听已停止与事件监听失败:
 *   用户按快捷键面板不出来,这比「后端就绪」更需要被看到
 * - shortcut 为 'unreadable'(重试一次仍读不到注册状态)→ 与 'failed' 同一个优先级位置:
 *   用户看不出快捷键到底生效没有,不该被绿点「后端就绪」盖住
 * - 否则按探活结果:ready「后端就绪」/ checking「连接中…」/ timeout「连接超时」(文案沿用现状)
 */
export function statusIndicator(
  probe: ProbeStatus,
  watcherStopped: boolean,
  shortcut: ShortcutRegistration = 'unknown',
  eventsBroken = false,
): StatusIndicator {
  if (watcherStopped) {
    return { kind: 'stopped', label: WATCHER_STOPPED_LABEL }
  }
  if (eventsBroken) return { kind: 'events', label: EVENTS_FAILED_LABEL }
  if (shortcut === 'failed') return { kind: 'shortcut', label: SHORTCUT_FAILED_LABEL }
  if (shortcut === 'unreadable') return { kind: 'shortcut', label: SHORTCUT_UNREADABLE_LABEL }
  if (probe === 'ready') return { kind: 'ready', label: '后端就绪' }
  if (probe === 'checking') return { kind: 'checking', label: '连接中…' }
  return { kind: 'timeout', label: '连接超时' }
}
