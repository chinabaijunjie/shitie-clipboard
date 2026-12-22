/**
 * index.test.ts — Tauri 事件名两端镜像锁(Rust *_EVENT 常量 ↔ TAURI_EVENTS)
 *
 * 事件名跨语言:Rust 侧 emit 的名字与前端 listen 的名字必须逐字符一致,
 * 错一个字符前端就永远收不到事件且无任何报错(静默失联)。
 * 此锁抽 Rust 源码里所有 `pub const *_EVENT: &str = "...";` 的值
 * (读取范围:clipboard/handler.rs + clipboard/events.rs + clipboard/mod.rs +
 * window_control.rs),
 * 与 Object.values(TAURI_EVENTS) 比集合相等——任一端加/删/改事件名而另一端
 * 没跟上,这里必红。
 *
 * 写法参照 src/core/api/invoke.test.ts 与 src/core/types/models.test.ts:
 * readFileSync + process.cwd() 取工程根(不用 import.meta.url,happy-dom 下非 file: 协议)。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { describe, expect, it } from 'vitest'

import { TAURI_EVENTS } from './index'

// vitest 跑测试时的 cwd 是工程根(vitest.config.ts 所在处)
const PROJECT_ROOT = process.cwd()

/**
 * 从 Rust 源码抽取所有 `pub const *_EVENT` 的字符串值。
 * 正则锚定行首(^):不锚定会把注释掉的事件行(如 `// pub const X_EVENT: ...`)
 * 也匹配上,造成假绿。
 */
function extractRustEventNames(source: string): string[] {
  const re = /^pub const [A-Z0-9_]+_EVENT: &str = "([^"]+)";/gm
  return [...source.matchAll(re)].map((m) => m[1])
}

/** 比对两端事件名集合。返回 null = 相等;否则返回中文差异描述。 */
function diffEventNameSets(rust: string[], ts: string[]): string | null {
  const rustSorted = [...rust].sort()
  const tsSorted = [...ts].sort()
  const onlyRust = rustSorted.filter((v) => !tsSorted.includes(v))
  const onlyTs = tsSorted.filter((v) => !rustSorted.includes(v))
  if (onlyRust.length === 0 && onlyTs.length === 0) return null
  const parts: string[] = []
  if (onlyRust.length > 0) parts.push(`Rust 独有: ${onlyRust.join(', ')}`)
  if (onlyTs.length > 0) parts.push(`TS 独有: ${onlyTs.join(', ')}`)
  return parts.join('; ')
}

/** 读 Rust 侧定义事件常量的源码(handler.rs + events.rs + mod.rs + window_control.rs)拼出抽取源。 */
function readRustEventSource(): string {
  const handler = readFileSync(
    path.join(PROJECT_ROOT, 'src-tauri/src/clipboard/handler.rs'),
    'utf-8',
  )
  const events = readFileSync(
    path.join(PROJECT_ROOT, 'src-tauri/src/clipboard/events.rs'),
    'utf-8',
  )
  const mod = readFileSync(path.join(PROJECT_ROOT, 'src-tauri/src/clipboard/mod.rs'), 'utf-8')
  const windowControl = readFileSync(
    path.join(PROJECT_ROOT, 'src-tauri/src/window_control.rs'),
    'utf-8',
  )
  return `${handler}\n${events}\n${mod}\n${windowControl}`
}

describe('Tauri 事件名两端镜像锁(Rust *_EVENT ↔ TAURI_EVENTS)', () => {
  it('两端事件名集合相等(防空转:Rust 恰 4 个、TS 恰 4 个,必含 added / removed / watcher-stopped / shown)', () => {
    const rust = extractRustEventNames(readRustEventSource())
    const ts = Object.values(TAURI_EVENTS)

    // 防空转:任一端抽不到事件(空集合)直接 fail,不许「空 == 空」蒙混
    expect(rust.length).toBe(4)
    expect(rust).toContain('clipboard://added')
    expect(rust).toContain('clipboard://removed')
    expect(rust).toContain('clipboard://watcher-stopped')
    expect(rust).toContain('window://shown')
    expect(ts.length).toBe(4)
    expect(ts).toContain('clipboard://added')
    expect(ts).toContain('clipboard://removed')
    expect(ts).toContain('clipboard://watcher-stopped')
    expect(ts).toContain('window://shown')

    expect(diffEventNameSets(rust, ts)).toBeNull()
  })

  it('镜像正例自检(内存变异):一致→相等 / 少一个→不等 / 多一个→不等 / 注释行不参与', () => {
    const fixture = [
      'pub const ALPHA_EVENT: &str = "alpha://a";',
      'pub const BETA_EVENT: &str = "beta://b";',
    ].join('\n')
    const full = ['alpha://a', 'beta://b']

    // 完整一致 → 相等
    expect(diffEventNameSets(extractRustEventNames(fixture), full)).toBeNull()
    // Rust 少一个事件 → 不相等(缺的那个成了 TS 独有)
    const missing = fixture.replace('pub const BETA_EVENT: &str = "beta://b";', '')
    expect(diffEventNameSets(extractRustEventNames(missing), full)).toMatch(
      /TS 独有: beta:\/\/b/,
    )
    // Rust 多一个事件 → 不相等
    const extra = `${fixture}\npub const GAMMA_EVENT: &str = "gamma://c";`
    expect(diffEventNameSets(extractRustEventNames(extra), full)).toMatch(
      /Rust 独有: gamma:\/\/c/,
    )
    // 注释掉的事件行不参与比对(锚定行首的自检:不锚定会误匹配注释行,造成假绿)
    const commented = `// pub const GAMMA_EVENT: &str = "gamma://c";\n${fixture}`
    expect(extractRustEventNames(commented)).toEqual(full)
  })
})
