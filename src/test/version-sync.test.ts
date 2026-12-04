/**
 * scripts/check-version-sync.cjs 的行为锁(pre-commit 钩子的第 1 道检查)
 *
 * 该脚本按自身所在目录定位工程根(`__dirname/..`),所以每个用例在临时目录里搭一份最小工程夹具,
 * **并把脚本拷进夹具的 scripts/** 再跑那份副本——只造夹具不拷脚本,跑的其实是真仓库,
 * 该红的不红(2026-12-04 写这组测试时先踩了这一步)。
 * 夹具建在系统临时目录,afterAll 统一删除,仓库内外均无残留。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, describe, expect, it } from 'vitest'

// vitest 跑测试时的 cwd 是工程根(vitest.config.ts 所在处)。
// 不用 import.meta.url 定位:本工程 vitest(happy-dom 环境)实测它不是 file: 协议,
// fileURLToPath 报「TypeError: The URL must be of scheme file」(2026-12-04 实跑)
const SCRIPT_REL = 'scripts/check-version-sync.cjs'
const SCRIPT_SOURCE = path.resolve(process.cwd(), SCRIPT_REL)

type SourceFile = 'package.json' | 'src-tauri/Cargo.toml' | 'src-tauri/tauri.conf.json' | 'src/core/constants.ts'

interface Fixture {
  /** 对象按 JSON 写入;字符串原样写入(造坏文件用) */
  pkg: object | string
  cargo: string
  tauri: object | string
  /** constants.ts 内容 */
  constants: string
  /** 建完后删掉的文件(模拟缺文件) */
  omit: SourceFile[]
}

/** constants.ts 现行写法:版本号派生自 package.json */
const DERIVED_CONSTANTS = `import pkg from '../../package.json'
export const APP_VERSION = pkg.version
`

const created: string[] = []

function writeFile(root: string, rel: string, content: string): void {
  const target = path.join(root, rel)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
}

/** 内容是对象就按 JSON 写,是字符串就原样写 */
function toText(content: object | string): string {
  return typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`
}

function makeFixture(overrides: Partial<Fixture> = {}): string {
  const fixture: Fixture = {
    pkg: { name: 'fixture', version: '2.1.0' },
    cargo: '[package]\nname = "fixture"\nversion = "2.1.0"\n',
    tauri: { productName: 'fixture', version: '2.1.0' },
    constants: DERIVED_CONSTANTS,
    omit: [],
    ...overrides,
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'shitie-version-sync-'))
  created.push(dir)
  writeFile(dir, 'package.json', toText(fixture.pkg))
  writeFile(dir, 'src-tauri/Cargo.toml', fixture.cargo)
  writeFile(dir, 'src-tauri/tauri.conf.json', toText(fixture.tauri))
  writeFile(dir, 'src/core/constants.ts', fixture.constants)
  writeFile(dir, SCRIPT_REL, readFileSync(SCRIPT_SOURCE, 'utf8'))
  fixture.omit.forEach((rel) => rmSync(path.join(dir, rel)))
  return dir
}

function run(dir: string): { code: number | null; out: string } {
  const result = spawnSync('node', [path.join(dir, SCRIPT_REL)], { cwd: dir, encoding: 'utf8' })
  // spawn 本身失败(找不到 node)时直接抛,别让它变成一句不知所云的 expect(null)
  if (result.error) {
    throw new Error(`spawn 失败: node ${result.error.message}`)
  }
  return { code: result.status, out: result.stdout + result.stderr }
}

afterAll(() => {
  created.forEach((dir) => rmSync(dir, { recursive: true, force: true }))
})

describe('check-version-sync.cjs', () => {
  it('三处相等且 constants.ts 派生自 package.json → 退出 0', () => {
    const r = run(makeFixture())
    expect(r.code).toBe(0)
    expect(r.out).toContain('版本号一致: 2.1.0')
    expect(r.out).toContain('派生自 package.json')
  })

  it('tauri.conf.json 版本不同 → 退出 1 且列出该文件的版本', () => {
    const r = run(makeFixture({ tauri: { productName: 'fixture', version: '2.1.1' } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('版本号不一致')
    expect(r.out).toContain('src-tauri/tauri.conf.json: 2.1.1')
    expect(r.out).toContain('package.json: 2.1.0')
  })

  it('Cargo.toml 版本不同 → 退出 1 且列出该文件的版本', () => {
    const r = run(makeFixture({ cargo: '[package]\nname = "fixture"\nversion = "2.1.1"\n' }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('版本号不一致')
    expect(r.out).toContain('src-tauri/Cargo.toml: 2.1.1')
  })

  it('constants.ts 写死的字面量与三处不等 → 退出 1(旧写法仍当第 4 处比对)', () => {
    const r = run(makeFixture({ constants: `export const APP_VERSION = '2.0.0'\n` }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('src/core/constants.ts: 2.0.0')
  })

  it('constants.ts 写死的字面量与三处相等 → 退出 0', () => {
    const r = run(makeFixture({ constants: `export const APP_VERSION = '2.1.0'\n` }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('字面量')
  })

  it('constants.ts 的 APP_VERSION 来源看不出 → 退出 1,不静默放行', () => {
    const r = run(makeFixture({ constants: `export const APP_VERSION = process.env.APP_VERSION ?? ''\n` }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('看不出 APP_VERSION 的来源')
  })

  it('只 import 了 pkg 却没用 pkg.version → 退出 1(半个派生写法不算派生)', () => {
    const r = run(makeFixture({ constants: `import pkg from '../../package.json'\nexport const APP_VERSION = pkg.name\n` }))
    expect(r.code).toBe(1)
  })

  it('三处都取不到版本号 → 退出 1 并报「取不到」,不报「一致」', () => {
    const r = run(
      makeFixture({
        pkg: { name: 'fixture' },
        cargo: '[package]\nname = "fixture"\n',
        tauri: { productName: 'fixture' },
      }),
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('取不到')
    expect(r.out).not.toContain('版本号一致')
  })

  it('「取不到」与「不一致」分开报:一处取不到时点名该文件,不说成版本号不一致', () => {
    const r = run(makeFixture({ pkg: { name: 'fixture' } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('package.json')
    expect(r.out).toContain('取不到')
    expect(r.out).not.toContain('版本号不一致')
  })

  it('Cargo.toml 只认 [package] 段的 version,依赖段的不算', () => {
    const withDependencyVersion =
      '[package]\nname = "fixture"\nversion = "2.1.0"\n\n[dependencies]\nserde = { version = "1.0" }\n\n[dependencies.other]\nversion = "0.1"\n'
    expect(run(makeFixture({ cargo: withDependencyVersion })).code).toBe(0)
    const onlyDependencyVersion = '[package]\nname = "fixture"\n\n[dependencies.other]\nversion = "0.1"\n'
    const r = run(makeFixture({ cargo: onlyDependencyVersion }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('src-tauri/Cargo.toml')
    expect(r.out).toContain('取不到')
  })

  it('tauri.conf.json 只认顶层 version,嵌套的不算', () => {
    const r = run(makeFixture({ tauri: { productName: 'fixture', updater: { version: '9.9.9' } } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('src-tauri/tauri.conf.json')
    expect(r.out).toContain('取不到')
    expect(r.out).not.toContain('9.9.9')
  })

  it('缺 package.json / 缺 constants.ts → 非零退出(失败关闭),报错点名文件', () => {
    for (const missing of ['package.json', 'src/core/constants.ts'] as const) {
      const r = run(makeFixture({ omit: [missing] }))
      expect(r.code).not.toBe(0)
      expect(r.code).not.toBe(null)
      expect(r.out).toContain(missing)
      expect(r.out).toContain('读不到')
    }
  })
})
