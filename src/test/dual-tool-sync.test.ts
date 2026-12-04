/**
 * scripts/hooks/pre-commit 的行为锁(pre-commit 钩子第 2 道检查:CLAUDE.md ↔ AGENTS.md 双工具同步)
 *
 * 钩子是 Python 脚本,本工程没有 Python 测试运行器——照 version-sync.test.ts 的办法从 vitest 用 python3
 * 驱动它,分两层:
 *   ① normalize() 纯函数层:`python3 -B` 加载钩子模块,比两份给定内容的归一化结果。含「真仓库 golden」一条,
 *      锁住「归一化规则 ↔ 两份文件的现行文案」——规则跟不上文案时钩子恒红,2026-12-04 装上钩子前就这么坏过
 *   ② 整钩子层:临时目录建夹具、把钩子与版本检查脚本拷进去跑副本,看退出码与输出
 * 钩子按相对路径调 `scripts/check-version-sync.cjs`、按 cwd 跑 git,所以夹具里脚本和它要读的文件都要齐。
 *
 * `-B` + `sys.dont_write_bytecode` 双保险:import 式加载会在 scripts/hooks/ 下写 __pycache__,
 * 没有它 verify 第 4 件「工作区干净断言」会红(2026-12-04 审查员实测踩到)。
 * 夹具建在系统临时目录,afterAll 统一删除,仓库内外均无残留。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, describe, expect, it } from 'vitest'

// vitest 跑测试时的 cwd 是工程根(vitest.config.ts 所在处)。不用 import.meta.url:本工程 vitest 实测
// (happy-dom 环境)它不是 file: 协议,fileURLToPath 报「The URL must be of scheme file」
const ROOT = process.cwd()
const HOOK_REL = 'scripts/hooks/pre-commit'
const VERSION_CHECK_REL = 'scripts/check-version-sync.cjs'
/** 版本检查脚本要读的文件(三处版本号 + constants.ts),夹具里原样带上 */
const VERSION_SOURCES = ['package.json', 'src-tauri/Cargo.toml', 'src-tauri/tauri.conf.json', 'src/core/constants.ts']

const NORMALIZE_DRIVER = [
  'import importlib.machinery, importlib.util, sys',
  'sys.dont_write_bytecode = True',
  "loader = importlib.machinery.SourceFileLoader('hook_under_test', sys.argv[1])",
  "spec = importlib.util.spec_from_loader('hook_under_test', loader)",
  'mod = importlib.util.module_from_spec(spec)',
  'loader.exec_module(mod)',
  "agents = mod.normalize(open(sys.argv[2], encoding='utf-8').read(), True)",
  "claude = mod.normalize(open(sys.argv[3], encoding='utf-8').read(), False)",
  "print('EQUAL' if agents == claude else 'DIFFER')",
].join('\n')

const created: string[] = []

interface RunResult {
  code: number | null
  out: string
}

/** 跑一个子进程;spawn 本身失败(找不到 python3 / git)时直接抛,别让它变成一句不知所云的 expect(null) */
function run(command: string, args: string[], cwd: string): RunResult {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  if (result.error) {
    throw new Error(`spawn 失败: ${command} ${result.error.message}`)
  }
  return { code: result.status, out: result.stdout + result.stderr }
}

function git(dir: string, args: string[]): RunResult {
  return run('git', args, dir)
}

function newDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

function writeText(root: string, rel: string, content: string): string {
  const target = path.join(root, rel)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
  return target
}

function appendLine(root: string, rel: string, line: string): void {
  const target = path.join(root, rel)
  writeFileSync(target, readFileSync(target, 'utf8') + line)
}

function readRepoFile(rel: string): string {
  return readFileSync(path.resolve(ROOT, rel), 'utf8')
}

/** 用钩子的 normalize() 比两份内容(驱动 ①) */
function normalizeCompare(agentsText: string, claudeText: string): RunResult {
  const dir = newDir('shitie-dual-tool-norm-')
  const agentsFile = writeText(dir, 'AGENTS.md', agentsText)
  const claudeFile = writeText(dir, 'CLAUDE.md', claudeText)
  const args = ['-B', '-c', NORMALIZE_DRIVER, path.resolve(ROOT, HOOK_REL), agentsFile, claudeFile]
  return run('python3', args, dir)
}

/** 夹具(驱动 ②):钩子 + 版本检查脚本 + 它要读的文件 + 两份规则文档,原样拷自真仓库 */
function makeFixture(): string {
  const dir = newDir('shitie-dual-tool-fixture-')
  writeText(dir, HOOK_REL, readRepoFile(HOOK_REL))
  writeText(dir, VERSION_CHECK_REL, readRepoFile(VERSION_CHECK_REL))
  ;[...VERSION_SOURCES, 'AGENTS.md', 'CLAUDE.md'].forEach((rel) => {
    const target = path.join(dir, rel)
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(path.resolve(ROOT, rel), target)
  })
  return dir
}

/** 把夹具变成 git 仓库并做首次提交 */
function initRepo(dir: string): void {
  const init = git(dir, ['init', '-q'])
  if (init.code !== 0) {
    throw new Error(`夹具 git init 失败:\n${init.out}`)
  }
  git(dir, ['config', 'user.email', 'fixture@example.com'])
  git(dir, ['config', 'user.name', 'fixture'])
  git(dir, ['add', '-A'])
  const commit = git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'])
  if (commit.code !== 0) {
    throw new Error(`夹具首次提交失败:\n${commit.out}`)
  }
}

function runHook(dir: string): RunResult {
  return run('python3', ['-B', path.join(dir, HOOK_REL)], dir)
}

afterAll(() => {
  created.forEach((dir) => rmSync(dir, { recursive: true, force: true }))
})

describe('pre-commit normalize()（纯函数层）', () => {
  it('真仓库 golden：AGENTS.md 与 CLAUDE.md 归一化后相等（规则跟得上现行文案）', () => {
    const args = ['-B', '-c', NORMALIZE_DRIVER, path.resolve(ROOT, HOOK_REL), path.resolve(ROOT, 'AGENTS.md'), path.resolve(ROOT, 'CLAUDE.md')]
    const r = run('python3', args, ROOT)
    expect(r.code).toBe(0)
    expect(r.out.trim()).toBe('EQUAL')
  })

  it('非受保护行真漂移 → DIFFER', () => {
    const base = '# 标题\n\n工作规则\n\n- 规则一\n'
    const r = normalizeCompare(base, base.replace('- 规则一', '- 规则二'))
    expect(r.out.trim()).toBe('DIFFER')
  })

  it('AGENTS.md §8 受保护段内的改动 → EQUAL（放行）', () => {
    const claude = '# T\n\n---\n\n## 下一节\n'
    const agents = `# T\n\n### 8. 通用工程纪律\n\n- [ ] 函数 < 50 行\n\n---\n\n## 下一节\n`
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
    expect(normalizeCompare(agents.replace('函数 < 50 行', '函数 < 60 行'), claude).out.trim()).toBe('EQUAL')
  })

  it('CLAUDE.md「§8 由全局 rules 覆盖」说明块被跳过，多余空行被折叠', () => {
    const agents = '# T\n\n正文第一行\n\n正文第二行\n'
    const claude =
      '# T\n\n> §8 通用工程纪律（x）由 Claude Code\n> 覆盖。ZCode 用户的等价内容在 AGENTS.md §8。\n\n\n\n正文第一行\n\n正文第二行\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
  })

  it('说明块之后的正文行仍参与比对（防状态机吞行后假绿）', () => {
    const agents = '# T\n\n正文第一行\n\n正文第二行\n'
    const claude = '# T\n\n> §8 通用工程纪律（x）由 Claude Code\n> 覆盖。\n\n正文第二行\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('DIFFER')
  })

  it('AGENTS.md「 + §8 通用工程纪律」短语变体（无书名号）被吸收', () => {
    const agents = '3. **读「核心原则 + 知识查询决策树 + §8 通用工程纪律」** — 基线\n'
    const claude = '3. **读「核心原则 + 知识查询决策树」** — 基线\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
  })
})

describe('pre-commit 整钩子（临时夹具）', () => {
  it('两份文档同步且都已暂存 → 退出 0', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['add', 'AGENTS.md', 'CLAUDE.md'])
    const r = runHook(repo)
    expect(r.code).toBe(0)
  })

  it('版本号不一致 → 钩子退出 1（第 0 道总是跑，与暂存了什么无关）', () => {
    const repo = makeFixture()
    initRepo(repo)
    const conf = path.join(repo, 'src-tauri/tauri.conf.json')
    const before = readFileSync(conf, 'utf8')
    expect(before.split('"version": "2.1.0"')).toHaveLength(2) // 恰好出现一次，替换才不打空
    writeFileSync(conf, before.replace('"version": "2.1.0"', '"version": "2.1.1"'))
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('版本号不一致')
  })

  it('单侧漂移且已暂存 → 退出 1，点名「不同步」与漂移行，「已知允许的差异」清单跟得上规则', () => {
    const repo = makeFixture()
    initRepo(repo)
    // 漂移行里别带文件名:归一化会把 CLAUDE.md / AGENTS.md 换成占位符,断言就对不上了
    appendLine(repo, 'CLAUDE.md', '- **只加在一侧的漂移行**\n')
    git(repo, ['add', 'CLAUDE.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('不同步')
    expect(r.out).toContain('只加在一侧的漂移行')
    // 红路径打印的清单必须覆盖 normalize() 实际排除的差异,否则读者会把允许差异当成未同步错误
    expect(r.out).toContain('说明块')
    expect(r.out).toContain('短语变体')
    expect(r.out).toContain('空行')
  })

  it('两份文档都不在暂存区 → 双工具检查不触发，退出 0', () => {
    const repo = makeFixture()
    initRepo(repo)
    appendLine(repo, 'CLAUDE.md', '- **没暂存的漂移**\n')
    expect(runHook(repo).code).toBe(0)
  })

  it('只剩一份规则文档（git rm 单侧）→ 退出 1 并出声，不静默放行', () => {
    const repo = makeFixture()
    initRepo(repo)
    const rm = git(repo, ['rm', '-q', 'CLAUDE.md'])
    expect(rm.code).toBe(0)
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('只剩一份')
  })

  it('不是 git 仓库（git diff 失败）→ 退出 1，不把「git 失败」当成「无暂存文件」放行', () => {
    const r = runHook(makeFixture())
    expect(r.code).toBe(1)
    expect(r.out).toContain('git diff --cached 失败')
    // 只转述 git 报错的首行:非 git 目录下 git diff 落进 --no-index 模式,会喷一整屏用法说明
    expect(r.out).not.toContain('usage: git diff')
  })

  it('跑完夹具后真仓库没新增 __pycache__（否则 verify 的工作区干净断言会红）', () => {
    const pycache = path.resolve(ROOT, 'scripts/hooks/__pycache__')
    const before = existsSync(pycache)
    runHook(makeFixture())
    expect(existsSync(pycache)).toBe(before)
  })
})
