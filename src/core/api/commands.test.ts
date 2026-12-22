/**
 * commands.ts 单测 — 命令清单两端对账 + 取快捷键注册状态
 *
 * 覆盖:
 * - 命令清单两端镜像锁:COMMANDS ↔ Rust lib.rs 的 generate_handler![](逐个相等、不多不少,
 *   Rust 独有 / TS 独有分别点名)
 * - invoke 参数名镜像锁:Rust 命令函数入参名 ↔ 前端调用点实参键(Tauri 约定 snake_case ↔
 *   camelCase,转换后比对;签名 / 调用点解析落空必须让用例红)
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
// invoke 参数名镜像锁(Rust 命令函数入参 ↔ 前端调用点实参键)
//
// 命令清单有镜像锁、错误码有对账,唯独「参数名」没有:Rust 侧改个入参名,
// Rust 编译 / 测试与前端 mock 全都照绿,只有真机上该参数静默失效。
// Tauri 的参数名约定:Rust 的 snake_case 入参对应前端 invoke 实参的 camelCase 键
// (多词参数才需要转换),比对时把 Rust 名转成 camelCase 再比。
// ============================================================

/** i 指向引号时返回越过整个字符串字面量之后的下标(引号里的转义不提前终止);不是引号原样返回;字符串未闭合返回 -1 */
function skipStringLiteral(source: string, i: number): number {
  const quote = source[i]
  if (quote !== "'" && quote !== '"' && quote !== '`') return i
  let j = i + 1
  while (j < source.length) {
    if (source[j] === '\\') {
      j += 2
      continue
    }
    if (source[j] === quote) return j + 1
    j += 1
  }
  return -1
}

/** 从 open 下标(指向 { ( 或 [ )找到字符串感知的配对闭括号下标;找不到返回 -1 */
function matchOpeningBracket(source: string, open: number): number {
  const closeCh = { '{': '}', '(': ')', '[': ']' }[source[open]]
  if (closeCh === undefined) throw new Error(`下标 ${open} 处不是 { ( 或 [,无法做括号配对`)
  let depth = 0
  let i = open
  while (i < source.length) {
    const ch = source[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringLiteral(source, i)
      if (i === -1) return -1
      continue
    }
    if (ch === source[open]) depth += 1
    else if (ch === closeCh) {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return -1
}

/** 从 Rust 源码抽出指定命令函数的入参名集合(state 是 Tauri 注入的 State 参数,前端不传,剔除)。
 *  函数被删 / 签名改名 → 找不到签名抛错;同名签名出现两次 → 抛错;
 *  参数段没有「名字:类型」形状 → 抛错。解析落空必须让用例红,不许静默通过。 */
function extractRustParamNames(source: string, fnName: string): string[] {
  const marker = `pub fn ${fnName}(`
  const opens: number[] = []
  let at = source.indexOf(marker)
  while (at !== -1) {
    opens.push(at)
    at = source.indexOf(marker, at + 1)
  }
  if (opens.length === 0) throw new Error(`Rust 源码里找不到 ${marker},函数签名解析落空`)
  if (opens.length > 1) throw new Error(`Rust 源码里 ${marker} 出现 ${opens.length} 次,无法确定锁定哪个签名`)
  const open = opens[0] + marker.length - 1
  // 参数列表里有泛型(State<'_, …> / Option<Vec<String>>),把 < > 也计入括号深度
  let depth = 0
  let close = -1
  for (let i = open; i < source.length; i++) {
    const ch = source[i]
    if (ch === '(' || ch === '<' || ch === '[') depth += 1
    else if (ch === ')' || ch === '>' || ch === ']') {
      depth -= 1
      if (depth === 0) {
        close = i
        break
      }
    }
  }
  if (close === -1) throw new Error(`${fnName} 的参数列表括号不配对`)
  const body = source.slice(open + 1, close)
  const names: string[] = []
  let seg = ''
  let segDepth = 0
  const pushSeg = () => {
    const part = seg.trim()
    seg = ''
    if (part.length === 0) return
    const colon = part.indexOf(':')
    if (colon <= 0) throw new Error(`参数段「${part}」不是「名字:类型」形状,解析不出参数名`)
    names.push(part.slice(0, colon).trim())
  }
  for (const ch of body) {
    if (ch === '(' || ch === '<' || ch === '[') segDepth += 1
    else if (ch === ')' || ch === '>' || ch === ']') segDepth -= 1
    if (ch === ',' && segDepth === 0) pushSeg()
    else seg += ch
  }
  pushSeg()
  if (names.length === 0) throw new Error(`${fnName} 的参数列表解析不出任何参数名`)
  return names.filter((name) => name !== 'state')
}

/** Tauri 参数名约定:Rust 的 snake_case 入参 ↔ 前端 invoke 实参的 camelCase 键(多词参数才需要转换) */
function rustNameToTsKey(name: string): string {
  return name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
}

/** 从前端源码抽出命令的每个调用点 call(…)('<cmd>', { 实参 }) 的实参键列表(每个调用点一组)。
 *  引号命令名后没有逗号、或逗号后紧跟引号(命令名并列数组如 ['list_items', 'search_items'])
 *  的不算调用点,跳过;逗号后是别的形状(如实参是变量)解析不出实参键,抛错不许静默跳过;
 *  一个调用点都没解析到时返回空数组——由用例里的调用点个数守卫把它打红。 */
function extractInvokeArgKeys(source: string, cmd: string): string[][] {
  const literal = `'${cmd}'`
  const sites: string[][] = []
  let at = source.indexOf(literal)
  while (at !== -1) {
    let cursor = at + literal.length
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1
    if (source[cursor] === ',') {
      cursor += 1
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1
      if (source[cursor] === '{') {
        const close = matchOpeningBracket(source, cursor)
        if (close === -1) throw new Error(`${cmd} 调用点的实参对象括号不配对`)
        sites.push(extractObjectTopLevelKeys(source.slice(cursor + 1, close), cmd))
      } else if (source[cursor] !== "'" && source[cursor] !== '"' && source[cursor] !== '`') {
        throw new Error(`${cmd} 调用点的实参不是对象字面量,解析不出实参键(锁不住该调用点)`)
      }
    }
    at = source.indexOf(literal, at + 1)
  }
  return sites
}

/** 抽对象字面量文本的顶层键(字符串感知:引号里的逗号 / 括号不参与拆分,嵌套括号不切开)。
 *  `key: expr` 段取冒号前的名字;`{ id }` 这类简写取段本身;展开语法解析不出键,抛错。 */
function extractObjectTopLevelKeys(body: string, cmd: string): string[] {
  const keys: string[] = []
  let seg = ''
  let depth = 0
  let i = 0
  const pushSeg = () => {
    const part = seg.trim()
    seg = ''
    if (part.length === 0) return
    if (part.startsWith('...')) throw new Error(`${cmd} 调用点用了展开语法,解析不出实参键`)
    const colon = part.indexOf(':')
    const key = (colon === -1 ? part : part.slice(0, colon)).trim()
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) throw new Error(`${cmd} 调用点实参段「${part}」解析不出合法键名`)
    keys.push(key)
  }
  while (i < body.length) {
    const ch = body[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStringLiteral(body, i)
      if (end === -1) throw new Error(`${cmd} 调用点的实参里有未闭合的字符串`)
      seg += body.slice(i, end)
      i = end
      continue
    }
    if (ch === '{' || ch === '(' || ch === '[') depth += 1
    else if (ch === '}' || ch === ')' || ch === ']') depth -= 1
    if (ch === ',' && depth === 0) pushSeg()
    else seg += ch
    i += 1
  }
  pushSeg()
  return keys
}

describe('invoke 参数名镜像锁(Rust 命令函数入参 ↔ 前端调用点实参键)', () => {
  // vitest 跑测试时的 cwd 是工程根(理由同上面的命令清单镜像锁)
  const clipboardRustSource = readFileSync(path.join(PROJECT_ROOT, 'src-tauri/src/commands/clipboard.rs'), 'utf-8')
  const hookSource = readFileSync(path.join(PROJECT_ROOT, 'src/hooks/useClipboardItems.ts'), 'utf-8')

  it('Rust 侧:list_items 入参含 limit / offset / kinds,search_items 入参含 query / limit / offset / kinds(snake_case 转 camelCase 后比对)', () => {
    const listKeys = extractRustParamNames(clipboardRustSource, 'list_items').map(rustNameToTsKey)
    expect(listKeys.length, 'list_items 入参个数').toBeGreaterThanOrEqual(3)
    expect(listKeys).toEqual(expect.arrayContaining(['limit', 'offset', 'kinds']))

    const searchKeys = extractRustParamNames(clipboardRustSource, 'search_items').map(rustNameToTsKey)
    expect(searchKeys.length, 'search_items 入参个数').toBeGreaterThanOrEqual(4)
    expect(searchKeys).toEqual(expect.arrayContaining(['query', 'limit', 'offset', 'kinds']))
  })

  it('前端侧:每个 search_items 调用点都带 query / limit / offset / kinds;每个 list_items 调用点都带 limit / offset,且至少一处带 kinds', () => {
    // 2026-12-22 起:三处调用(reload / loadMore / 初次加载)合并进模块级 fetchListPage,
    // search_items / list_items 各只剩 1 个调用点;共用点恒带 kinds 键,
    // 空筛选时 kinds 是 undefined,序列化后不带这个键 = 后端 None 不过滤(「至少一处带 kinds」仍成立)
    // 调用点个数断言写成 exact:多出 / 少掉调用点都算口径变化,必须有人为改动来过这里
    const searchSites = extractInvokeArgKeys(hookSource, 'search_items')
    expect(searchSites.length, 'search_items 调用点个数(fetchListPage 一处,reload / loadMore 共用)').toBe(1)
    for (const [i, keys] of searchSites.entries()) {
      expect(keys, `search_items 第 ${i + 1} 处调用点实参`).toEqual(
        expect.arrayContaining(['query', 'limit', 'offset', 'kinds']),
      )
    }

    const listSites = extractInvokeArgKeys(hookSource, 'list_items')
    expect(listSites.length, 'list_items 调用点个数(fetchListPage 一处,reload / loadMore / 初次加载共用)').toBe(1)
    for (const [i, keys] of listSites.entries()) {
      expect(keys, `list_items 第 ${i + 1} 处调用点实参`).toEqual(expect.arrayContaining(['limit', 'offset']))
    }
    expect(listSites.some((keys) => keys.includes('kinds')), 'list_items 至少一处调用点带 kinds').toBe(true)
  })

  it('防空转:Rust 签名解析落空必须抛错(函数被删 / 同名签名出现两次 / 参数段没有名字)', () => {
    // 函数被删或签名改名 → 解析落空 → 主断言用例直接红,不许静默通过
    expect(() => extractRustParamNames('pub fn other(state: State) {}', 'list_items')).toThrow(
      'pub fn list_items(',
    )
    expect(() =>
      extractRustParamNames(
        'pub fn list_items(state: State) {}\npub fn list_items(state: State) {}',
        'list_items',
      ),
    ).toThrow('2 次')
    expect(() => extractRustParamNames('pub fn list_items(state: State, offset)', 'list_items')).toThrow(
      'offset',
    )
  })

  it('防空转:前端调用点解析不到时返回空表,由个数守卫打红;解析不出键的形状抛错;参数名约定转换在合成源码上验证', () => {
    // 没有任何 call('<cmd>', {…}) 形状的源码 → 空表 → 前端侧用例的个数守卫必然红
    expect(extractInvokeArgKeys("const note = '注释里提到 list_items 不算调用点'", 'list_items')).toHaveLength(0)
    // 实参对象缺右边括号 → 抛错,不许静默
    expect(() => extractInvokeArgKeys("call('list_items', { limit: 1 ", 'list_items')).toThrow('括号不配对')
    // 逗号后实参是变量(不是对象字面量)→ 抛错,不许静默吞掉这个调用点
    expect(() => extractInvokeArgKeys("call('list_items', args)", 'list_items')).toThrow('不是对象字面量')
    // 命令名并列数组(逗号后紧跟引号)不算调用点
    expect(extractInvokeArgKeys("const cmds = ['list_items', 'search_items']", 'list_items')).toHaveLength(0)

    // Tauri 参数名约定:多词的 Rust 入参 ↔ camelCase 键,转换路径用合成源码端到端验证
    const rust = 'pub fn demo(state: State, kind_filter: Option<Vec<String>>, page_size: i64)'
    expect(extractRustParamNames(rust, 'demo').map(rustNameToTsKey)).toEqual(['kindFilter', 'pageSize'])
    expect(extractInvokeArgKeys("call('demo', { kindFilter: k, pageSize: n })", 'demo')).toEqual([
      ['kindFilter', 'pageSize'],
    ])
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
