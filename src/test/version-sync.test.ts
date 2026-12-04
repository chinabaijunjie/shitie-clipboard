/**
 * scripts/check-version-sync.cjs 的行为锁(pre-commit 钩子的第 1 道检查)
 *
 * 该脚本按自身所在目录定位工程根(`__dirname/..`),所以每个用例在临时目录里搭一份最小工程夹具,
 * **并把脚本拷进夹具的 scripts/** 再跑那份副本——只造夹具不拷脚本,跑的其实是真仓库,
 * 该红的不红(2026-12-04 写这组测试时先踩了这一步)。
 * 夹具建在系统临时目录,afterAll 统一删除,仓库内外均无残留。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

function run(dir: string, args: string[] = [], env?: NodeJS.ProcessEnv): { code: number | null; out: string } {
  const result = spawnSync('node', [path.join(dir, SCRIPT_REL), ...args], {
    cwd: dir,
    encoding: 'utf8',
    ...(env ? { env } : {}),
  })
  // spawn 本身失败(找不到 node)时直接抛,别让它变成一句不知所云的 expect(null)
  if (result.error) {
    throw new Error(`spawn 失败: node ${result.error.message}`)
  }
  return { code: result.status, out: result.stdout + result.stderr }
}

/** 夹具内的 git 调用;失败直接抛,别让后面的用例在没铺好的夹具上跑出假绿 */
function git(dir: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${result.stderr || result.error?.message || '无输出'}`)
  }
}

/** 夹具变成 git 仓库并提交全部文件(--staged 用例需要「有暂存区」);user 内联配,不依赖本机全局 git 配置 */
function initGit(dir: string): void {
  const user = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com']
  git(dir, ['init'])
  git(dir, [...user, 'add', '-A'])
  git(dir, [...user, '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'])
}

/** 把原始字节直接塞进暂存区(plumbing:hash-object + update-index --cacheinfo),不动工作区文件 */
function stageBytes(dir: string, rel: string, bytes: Buffer): void {
  const hash = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: bytes })
  if (hash.error || hash.status !== 0) {
    throw new Error(`git hash-object 失败: ${hash.stderr?.toString() ?? hash.error?.message}`)
  }
  const sha = hash.stdout.toString().trim()
  const update = spawnSync('git', ['update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`], {
    cwd: dir,
    encoding: 'utf8',
  })
  if (update.error || update.status !== 0) {
    throw new Error(`git update-index 失败: ${update.stderr}`)
  }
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

  it('package.json 不是合法 JSON → 退出 1，报「取不到」，不报「不一致」', () => {
    const r = run(makeFixture({ pkg: '{ broken' }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('取不到')
    expect(r.out).not.toContain('版本号不一致')
  })

  it('package.json 的 version 是空串 → 取不到', () => {
    const r = run(makeFixture({ pkg: { name: 'fixture', version: '' } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('取不到')
  })

  it('package.json 的 version 不是字符串 → 取不到', () => {
    const r = run(makeFixture({ pkg: { name: 'fixture', version: 3 } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('取不到')
  })

  it('package.json 内容是 null → 取不到，不落进「没跑成」', () => {
    const r = run(makeFixture({ pkg: 'null\n' }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('取不到')
    expect(r.out).not.toContain('没跑成')
  })

  it('Cargo.toml 没有 [package] 段 → 取不到', () => {
    const r = run(makeFixture({ cargo: 'name = "fixture"\nversion = "2.1.0"\n' }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('取不到')
  })

  it('--staged：暂存区内容与工作区不同 → 验的是暂存区', () => {
    const dir = makeFixture()
    initGit(dir)
    // 暂存 2.1.1 后把工作区写回 2.1.0:钩子场景「暂存了改动又还原工作区」
    writeFile(dir, 'package.json', toText({ name: 'fixture', version: '2.1.1' }))
    git(dir, ['add', 'package.json'])
    writeFile(dir, 'package.json', toText({ name: 'fixture', version: '2.1.0' }))
    const stagedRun = run(dir, ['--staged'])
    expect(stagedRun.code).toBe(1)
    expect(stagedRun.out).toContain('版本号不一致')
    // 不带参数仍读工作区,四个文件都是 2.1.0 → 过
    const worktreeRun = run(dir)
    expect(worktreeRun.code).toBe(0)
  })

  it('--staged：文件不在暂存区 → 非零退出，点名文件', () => {
    const dir = makeFixture()
    initGit(dir)
    git(dir, ['rm', '--cached', 'src-tauri/tauri.conf.json'])
    const r = run(dir, ['--staged'])
    expect(r.code).not.toBe(0)
    expect(r.code).not.toBe(null)
    expect(r.out).toContain('src-tauri/tauri.conf.json')
    // 锁住病种:必须走「git show 没跑成 → 没跑成」出口,而不是退成「取不到」
    expect(r.out).toContain('暂存区版本')
    expect(r.out).toContain('没跑成')
  })

  it('--staged：不在 git 仓库里 → 非零退出', () => {
    const r = run(makeFixture(), ['--staged'])
    expect(r.code).not.toBe(0)
    expect(r.code).not.toBe(null)
    expect(r.out).toContain('没跑成')
  })

  it('不认识的参数 → 退出 1', () => {
    const r = run(makeFixture(), ['--bogus'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('不认识的参数')
  })

  it('没跑成时输出带堆栈（脚本自身的 bug 能定位到行号）', () => {
    const r = run(makeFixture({ omit: ['package.json'] }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('读不到 package.json')
    expect(r.out).toContain('    at ')
  })

  it.skipIf(process.platform === 'win32')('--staged：找不到 git 命令 → 非零退出，报错带原因', () => {
    // PATH 只放一个 node 符号链接:node 跑得起来、git 找不到;Windows 建符号链接要权限,故 skipIf
    const binDir = mkdtempSync(path.join(tmpdir(), 'shitie-version-sync-nodebin-'))
    created.push(binDir)
    symlinkSync(process.execPath, path.join(binDir, 'node'))
    const r = run(makeFixture(), ['--staged'], { ...process.env, PATH: binDir })
    expect(r.code).not.toBe(0)
    expect(r.code).not.toBe(null)
    expect(r.out).toContain('没跑成')
    expect(r.out).toContain('找不到 git')
  })

  it('package.json 带 BOM → 正常识别版本号，退出 0', () => {
    // Node 自己 require 带 BOM 的 JSON 完全正常,脚本没有理由更严:UTF-8 解码后去 BOM 再解析
    const dir = makeFixture()
    const bomPkg = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(toText({ name: 'fixture', version: '2.1.0' }), 'binary'),
    ])
    writeFileSync(path.join(dir, 'package.json'), bomPkg)
    const r = run(dir)
    expect(r.code).toBe(0)
    expect(r.out).toContain('版本号一致: 2.1.0')
  })

  it('package.json 含非 UTF-8 字节 → 退出 1，报「不是 UTF-8」，不报「取不到」也不报「一致」', () => {
    const dir = makeFixture()
    // 'binary'(latin1)让 \xff\xfe 以原始字节落盘;默认 utf8 写出的是合法 UTF-8,就造不出坏文件
    const bad = Buffer.from('{"name":"fix\xff\xfeture","version":"2.1.0"}\n', 'binary')
    writeFileSync(path.join(dir, 'package.json'), bad)
    const r = run(dir)
    expect(r.code).toBe(1)
    expect(r.out).toContain('不是 UTF-8')
    expect(r.out).not.toContain('取不到')
    expect(r.out).not.toContain('版本号一致')
  })

  it('--staged：暂存区的 package.json 含非 UTF-8 字节 → 退出 1，报「不是 UTF-8」', () => {
    const dir = makeFixture()
    initGit(dir)
    const bad = Buffer.from('{"name":"fix\xff\xfeture","version":"2.1.0"}\n', 'binary')
    stageBytes(dir, 'package.json', bad)
    const r = run(dir, ['--staged'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('不是 UTF-8')
  })

  it('--staged：暂存区的 Cargo.toml 带 BOM → 正常识别版本号，退出 0', () => {
    // BOM 在文件头会让 ^[package] 正则认不出来,去 BOM 要发生在取版本之前
    const dir = makeFixture()
    initGit(dir)
    const bomCargo = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('[package]\nname = "fixture"\nversion = "2.1.0"\n', 'binary'),
    ])
    stageBytes(dir, 'src-tauri/Cargo.toml', bomCargo)
    const r = run(dir, ['--staged'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('版本号一致: 2.1.0')
  })
})
