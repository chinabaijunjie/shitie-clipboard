/**
 * commands.ts 单测 — 命令清单两端对账 + 取快捷键注册状态
 *
 * 覆盖:
 * - 命令清单两端镜像锁:COMMANDS ↔ Rust lib.rs 的 generate_handler![](逐个相等、不多不少,
 *   Rust 独有 / TS 独有分别点名)
 * - 防空转:两端各 ≥10 个命令,必含 ping / get_shortcut_status
 * - fetchShortcutStatus:合法返回原样吐出(经 Zod 校验),缺字段 / 字段类型不对抛 ZodError
 *
 * mock 策略:vi.mock './invoke' 只替换 call(仅 fetchShortcutStatus 用例用;
 * 对账用例读的是源码文本,不走 mock)。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'

import { COMMANDS } from './commands'

vi.mock('./invoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./invoke')>()),
  call: vi.fn(),
}))

const { call } = await import('./invoke')
const { fetchShortcutStatus } = await import('./commands')

// ============================================================
// 命令清单两端镜像锁(Rust lib.rs generate_handler! ↔ COMMANDS)
// ============================================================

// vitest 跑测试时的 cwd 是工程根(vitest.config.ts 所在处)。不用 import.meta.url,
// 理由同 invoke.test.ts(happy-dom 环境下它不是 file: 协议)
const PROJECT_ROOT = process.cwd()

/** 从 Rust lib.rs 源码抽出 generate_handler![…] 里的命令名(按逗号拆、去空白)。 */
function extractRustCommands(source: string): string[] {
  const marker = 'tauri::generate_handler!['
  const start = source.indexOf(marker)
  if (start === -1) throw new Error('Rust 源码里没找到 tauri::generate_handler![')
  // 找配对的 ]:从标记的 [ 起做括号计数,宏里将来嵌套 [..] 也不会截错
  let depth = 0
  let end = -1
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end === -1) throw new Error('没找到与 tauri::generate_handler![ 配对的 ]')
  const names = source
    .slice(start + marker.length, end)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (names.length === 0) throw new Error('generate_handler![] 里抽不到任何命令名')
  return names
}

/** 比对两端命令清单。返回 null = 逐个相等(顺序一致、不多不少);否则返回中文差异描述。 */
function diffCommands(rust: string[], ts: readonly string[]): string | null {
  const onlyRust = rust.filter((c) => !ts.includes(c))
  const onlyTs = ts.filter((c) => !rust.includes(c))
  const parts: string[] = []
  if (onlyRust.length > 0) parts.push(`Rust 独有: ${onlyRust.join(', ')}`)
  if (onlyTs.length > 0) parts.push(`TS 独有: ${onlyTs.join(', ')}`)
  if (parts.length === 0) {
    // 集合相同,再比顺序(逐个相等)
    for (let i = 0; i < rust.length; i++) {
      if (rust[i] !== ts[i]) {
        parts.push(`顺序不一致: 第 ${i + 1} 个 Rust 为 ${rust[i]},TS 为 ${ts[i]}`)
        break
      }
    }
  }
  return parts.length === 0 ? null : parts.join('; ')
}

describe('命令清单两端镜像锁(lib.rs generate_handler! ↔ COMMANDS)', () => {
  const rustSource = readFileSync(path.join(PROJECT_ROOT, 'src-tauri/src/lib.rs'), 'utf-8')

  it('两端命令清单逐个相等、不多不少(差异点名 Rust 独有 / TS 独有)', () => {
    const rust = extractRustCommands(rustSource)

    expect(diffCommands(rust, COMMANDS)).toBeNull()
  })

  it('防空转:两端各 ≥10 个命令,且必含 ping / get_shortcut_status', () => {
    const rust = extractRustCommands(rustSource)

    // 任一端抽不到命令(空清单)时这里直接 fail,不许「空 == 空」蒙混
    expect(rust.length).toBeGreaterThanOrEqual(10)
    expect(rust).toContain('ping')
    expect(rust).toContain('get_shortcut_status')
    expect(COMMANDS.length).toBeGreaterThanOrEqual(10)
    expect(COMMANDS).toContain('ping')
    expect(COMMANDS).toContain('get_shortcut_status')
  })
})

// ============================================================
// fetchShortcutStatus(返回值经 Zod 校验)
// ============================================================

describe('fetchShortcutStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('后端返回 {registered:false, error:"x"} → 原样返回,且调的是 get_shortcut_status', async () => {
    vi.mocked(call).mockResolvedValueOnce({ registered: false, error: 'x' })

    await expect(fetchShortcutStatus()).resolves.toEqual({ registered: false, error: 'x' })
    expect(call).toHaveBeenCalledWith('get_shortcut_status')
  })

  it('后端返回 {registered:true, error:null} → 原样返回', async () => {
    vi.mocked(call).mockResolvedValueOnce({ registered: true, error: null })

    await expect(fetchShortcutStatus()).resolves.toEqual({ registered: true, error: null })
  })

  it('后端返回缺字段的对象(无 error)→ 抛 ZodError', async () => {
    vi.mocked(call).mockResolvedValueOnce({ registered: false })

    await expect(fetchShortcutStatus()).rejects.toBeInstanceOf(ZodError)
  })

  it('后端返回字段类型不对(registered 非布尔)→ 抛 ZodError', async () => {
    vi.mocked(call).mockResolvedValueOnce({ registered: 'yes', error: null })

    await expect(fetchShortcutStatus()).rejects.toBeInstanceOf(ZodError)
  })
})
