/**
 * 轻量事件总线 — 应用内 pub/sub
 *
 * 用于解耦模块之间的非直接调用通信(如:主题切换后通知 UI 刷新)。
 * 跨窗口/跨进程通信走 Tauri Events,不走这里。
 *
 * 使用方式:
 *   import { eventBus } from '@core/events'
 *   const off = eventBus.on('theme:changed', () => {})
 *   eventBus.emit('theme:changed')
 *   off() // 卸载时取消订阅
 */

type EventHandler<T = unknown> = (payload: T) => void

class EventBus {
  private readonly handlers = new Map<string, Set<EventHandler>>()

  on<T = unknown>(event: string, handler: EventHandler<T>): () => void {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set())
    }
    this.handlers.get(event)!.add(handler as EventHandler)
    return () => this.off(event, handler)
  }

  off<T = unknown>(event: string, handler: EventHandler<T>): void {
    this.handlers.get(event)?.delete(handler as EventHandler)
  }

  emit<T = unknown>(event: string, payload?: T): void {
    const set = this.handlers.get(event)
    if (!set || set.size === 0) return
    // 复制一份避免回调中增删订阅导致迭代异常
    for (const handler of [...set]) {
      try {
        handler(payload as T)
      } catch (error) {
        console.error(`[eventBus] 事件 ${event} 处理异常:`, error)
      }
    }
  }

  clear(event?: string): void {
    if (event) {
      this.handlers.delete(event)
    } else {
      this.handlers.clear()
    }
  }
}

export const eventBus = new EventBus()

// ============================================================
// 全局事件名常量(避免拼写错误)
// ============================================================
export const EVENTS = {
  THEME_CHANGED: 'theme:changed',
  /**
   * 剪贴板监听线程停止状态变化(应用内广播)。
   * 与 TAURI_EVENTS.WATCHER_STOPPED 是两样东西:后者是后端 emit 的 Tauri 事件
   * (后端 → 前端);这里是前端模块收到 Tauri 事件、置位闩锁后,向应用内广播
   * 「闩锁已变化」,订阅方读 isWatcherStopped() 取当前值。
   */
  WATCHER_STOPPED_CHANGED: 'clipboard:watcher-stopped-changed',
  /**
   * 剪贴板监听线程事件的「注册」失败状态变化(应用内广播)。
   * 与 WATCHER_STOPPED_CHANGED 是两样东西:那条广播的是「监听线程已停止」这个后端事实;
   * 这条广播的是「前端订阅这条通道的注册重试耗尽后仍失败」——通道本身失效,
   * stopped 警告将永远送不到,订阅方据此显示「事件监听失败」提示;之后任一次注册成功即回落。
   */
  WATCHER_LISTEN_FAILED_CHANGED: 'clipboard:watcher-listen-failed-changed',
} as const

// ============================================================
// Tauri 事件名(后端 emit → 前端 listen,与 Rust 侧重名)
// 与 Rust 侧 *_EVENT 常量对齐(clipboard/handler.rs、clipboard/mod.rs、
// window_control.rs;index.test.ts 有镜像锁)
// ============================================================
export const TAURI_EVENTS = {
  /** 新增或去重更新一条剪贴板记录(watcher 捕获后 emit) */
  CLIPBOARD_ADDED: 'clipboard://added',
  /**
   * 条目被清理/清空后推送被删 id 列表(payload 为 { ids: number[] };ids 为空不发)。
   * id 顺序不保证(清理路径按删除顺序、清空历史按库返回顺序),前端按 id 集合处理、
   * 不依赖顺序。后端只在三个入口发:捕获后自动清理、改上限后清理、清空历史
   * (单条删除不发,面板本地已移除)。
   * 镜像自 src-tauri/src/clipboard/events.rs::CLIPBOARD_REMOVED_EVENT——
   * 事件名跨语言,改任一端必须同一轮同步另一端(index.test.ts 有镜像锁)。
   */
  CLIPBOARD_REMOVED: 'clipboard://removed',
  /**
   * 监听线程意外停止(应用还活着但复制不再进历史,提示用户重启)。
   * 镜像自 src-tauri/src/clipboard/mod.rs::WATCHER_STOPPED_EVENT——
   * 事件名跨语言,改任一端必须同一轮同步另一端(index.test.ts 有镜像锁)。
   */
  WATCHER_STOPPED: 'clipboard://watcher-stopped',
  /**
   * 面板每次呼出(后端 show_main_window 发起显示时发出,payload 为空;
   * 前端收到后把选中复位到第 0 条)。
   * 镜像自 src-tauri/src/window_control.rs::WINDOW_SHOWN_EVENT——
   * 事件名跨语言,改任一端必须同一轮同步另一端(index.test.ts 有镜像锁)。
   */
  WINDOW_SHOWN: 'window://shown',
} as const
