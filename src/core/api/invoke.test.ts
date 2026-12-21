/**
 * invoke.ts 单测 — Tauri invoke 通信层封装
 *
 * 测试覆盖:
 * - call 成功:返回 Rust 侧数据
 * - call 失败(Rust Err):catch 成 InvokeError,保留 code/message
 * - call 失败(非预期格式):归为 UNKNOWN
 *
 * mock 策略:vi.mock '@tauri-apps/api/core' 的 invoke 函数。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { call, InvokeError, InvokeErrorCode } from './invoke'

// mock @tauri-apps/api/core 的 invoke
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

const { invoke } = await import('@tauri-apps/api/core')

describe('call (invoke 封装)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('Rust 返回数据 → 原样返回', async () => {
    vi.mocked(invoke).mockResolvedValueOnce('ok')

    const result = await call<string>('ping')

    expect(result).toBe('ok')
    expect(invoke).toHaveBeenCalledWith('ping', undefined)
  })

  it('带 args 调用 → 透传给 invoke', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ id: 1, name: 'test' })

    const result = await call<{ id: number; name: string }>('get_item', {
      id: 1,
    })

    expect(result).toEqual({ id: 1, name: 'test' })
    expect(invoke).toHaveBeenCalledWith('get_item', { id: 1 })
  })

  it('Rust 返回 Err({code,message}) → 抛 InvokeError 保留 code', async () => {
    vi.mocked(invoke).mockRejectedValueOnce({
      code: 'INTERNAL_ERROR',
      message: 'DB 连接失败',
    })

    await expect(call('get_item')).rejects.toMatchObject({
      name: 'InvokeError',
      code: 'INTERNAL_ERROR',
      message: 'DB 连接失败',
    })
  })

  it('reject 非预期格式(无 code/message)→ 归为 UNKNOWN', async () => {
    vi.mocked(invoke).mockRejectedValueOnce('some string error')

    await expect(call('get_item')).rejects.toMatchObject({
      name: 'InvokeError',
      code: InvokeErrorCode.UNKNOWN,
    })
  })

  it('reject 是 Error 实例 → message 用 Error.message', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('serialization failed'))

    await expect(call('get_item')).rejects.toMatchObject({
      code: InvokeErrorCode.UNKNOWN,
      message: 'serialization failed',
    })
  })
})

describe('InvokeError', () => {
  it('已知 code → 保留原 code', () => {
    const err = new InvokeError('INTERNAL_ERROR', 'boom')
    expect(err.code).toBe('INTERNAL_ERROR')
    expect(err.message).toBe('boom')
    expect(err.name).toBe('InvokeError')
  })

  it('未知 code(两端失同步)→ 归为 UNKNOWN', () => {
    const err = new InvokeError('SOME_NEW_CODE_NOT_IN_ENUM', 'boom')
    expect(err.code).toBe(InvokeErrorCode.UNKNOWN)
  })

  it('ITEM_PINNED → 保留原 code(不被归成 UNKNOWN)', () => {
    expect(new InvokeError('ITEM_PINNED', 'x').code).toBe('ITEM_PINNED')
  })
})

// ============================================================
// 错误码两端镜像锁(Rust error.rs codes ↔ InvokeErrorCode)
// ============================================================

// vitest 跑测试时的 cwd 是工程根(vitest.config.ts 所在处)。不用 import.meta.url,
// 理由同 src/test/dual-tool-sync.test.ts:23-25(happy-dom 环境下它不是 file: 协议)
const PROJECT_ROOT = process.cwd()

/** 从 Rust error.rs 源码抽取 codes 模块的错误码(name → value)。名字与值不一致直接抛错。 */
function extractRustErrorCodes(source: string): Record<string, string> {
  const codes: Record<string, string> = {}
  const re = /pub const ([A-Z0-9_]+): &str = "([^"]+)";/g
  for (const m of source.matchAll(re)) {
    const name = m[1]
    const value = m[2]
    if (name !== value) {
      throw new Error(`Rust 错误码名字与值不一致: ${name} != ${value}`)
    }
    codes[name] = value
  }
  return codes
}

/** 从 invoke.ts 源码抽取 InvokeErrorCode 对象的错误码(name → value)。 */
function extractTsErrorCodes(source: string): Record<string, string> {
  const codes: Record<string, string> = {}
  const re = /^ {2}([A-Z0-9_]+): '([^']+)',$/gm
  for (const m of source.matchAll(re)) {
    codes[m[1]] = m[2]
  }
  return codes
}

/** 比对两端错误码集合。返回 null = 相等;否则返回中文差异描述。 */
function diffErrorCodes(rust: Record<string, string>, ts: Record<string, string>): string | null {
  const rustKeys = Object.keys(rust).sort()
  const tsKeys = Object.keys(ts).sort()
  const onlyRust = rustKeys.filter((k) => !(k in ts))
  const onlyTs = tsKeys.filter((k) => !(k in rust))
  const valueDiff = rustKeys.filter((k) => k in ts && rust[k] !== ts[k])
  if (onlyRust.length === 0 && onlyTs.length === 0 && valueDiff.length === 0) return null
  const parts: string[] = []
  if (onlyRust.length > 0) parts.push(`Rust 独有: ${onlyRust.join(', ')}`)
  if (onlyTs.length > 0) parts.push(`TS 独有: ${onlyTs.join(', ')}`)
  if (valueDiff.length > 0) parts.push(`值不一致: ${valueDiff.join(', ')}`)
  return parts.join('; ')
}

describe('错误码两端镜像锁(error.rs codes ↔ InvokeErrorCode)', () => {
  it('两端错误码集合相等(防空转:两端各 ≥10 个,必含 NOT_FOUND / ITEM_PINNED / ITEM_CONTENT_UNAVAILABLE)', () => {
    const rustSource = readFileSync(path.join(PROJECT_ROOT, 'src-tauri/src/error.rs'), 'utf-8')
    const tsSource = readFileSync(path.join(PROJECT_ROOT, 'src/core/api/invoke.ts'), 'utf-8')
    const rust = extractRustErrorCodes(rustSource)
    const ts = extractTsErrorCodes(tsSource)

    // 防空转:任一端抽不到码(空集合)时这里直接 fail,不许「空 == 空」蒙混
    expect(Object.keys(rust).length).toBeGreaterThanOrEqual(10)
    expect(rust['NOT_FOUND']).toBe('NOT_FOUND')
    expect(rust['ITEM_PINNED']).toBe('ITEM_PINNED')
    expect(rust['ITEM_CONTENT_UNAVAILABLE']).toBe('ITEM_CONTENT_UNAVAILABLE')
    expect(Object.keys(ts).length).toBeGreaterThanOrEqual(10)
    expect(ts['NOT_FOUND']).toBe('NOT_FOUND')
    expect(ts['ITEM_PINNED']).toBe('ITEM_PINNED')
    expect(ts['ITEM_CONTENT_UNAVAILABLE']).toBe('ITEM_CONTENT_UNAVAILABLE')

    expect(diffErrorCodes(rust, ts)).toBeNull()
  })

  it('镜像正例自检(内存变异):一致→相等 / 少码多码→不相等 / Rust 名值不符→抽取报错', () => {
    const rustFixture = [
      'pub mod codes {',
      '    /// doc',
      '    pub const ALPHA: &str = "ALPHA";',
      '    pub const BETA: &str = "BETA";',
      '    pub const GAMMA: &str = "GAMMA";',
      '}',
    ].join('\n')
    const tsFixture = [
      'export const InvokeErrorCode = {',
      "  ALPHA: 'ALPHA',",
      "  BETA: 'BETA',",
      "  GAMMA: 'GAMMA',",
      '} as const',
    ].join('\n')

    // 完整一致 → 相等
    expect(diffErrorCodes(extractRustErrorCodes(rustFixture), extractTsErrorCodes(tsFixture))).toBeNull()
    // TS 少一个码 → 不相等
    const missing = tsFixture.replace("  BETA: 'BETA',\n", '')
    expect(diffErrorCodes(extractRustErrorCodes(rustFixture), extractTsErrorCodes(missing))).toMatch(
      /Rust 独有: BETA/,
    )
    // TS 多一个码 → 不相等
    const extra = tsFixture.replace("  GAMMA: 'GAMMA',", "  GAMMA: 'GAMMA',\n  DELTA: 'DELTA',")
    expect(diffErrorCodes(extractRustErrorCodes(rustFixture), extractTsErrorCodes(extra))).toMatch(
      /TS 独有: DELTA/,
    )
    // Rust 名字与值不一致 → 抽取直接报错
    const bad = rustFixture.replace('pub const BETA: &str = "BETA";', 'pub const BETA: &str = "WRONG";')
    expect(() => extractRustErrorCodes(bad)).toThrow(/名字与值不一致/)
  })
})
