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
 * `-B` + `sys.dont_write_bytecode` 双保险:import 式加载会在 scripts/hooks/ 下写字节码,
 * 仓库不想留这种产物(.gitignore 的 __pycache__/ 只兜住 git 视角,所以用例断言的是真的一个都不新增)。
 * 夹具建在系统临时目录,afterAll 统一删除,仓库内外均无残留。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

/** head_rule_docs() 纯函数驱动:cwd 必须是夹具(钩子的 git 按 cwd 跑),抛 HookError 时打印出来 */
const HEAD_PROBE_DRIVER = [
  'import importlib.machinery, importlib.util, sys',
  'sys.dont_write_bytecode = True',
  "loader = importlib.machinery.SourceFileLoader('hook_under_test', sys.argv[1])",
  "spec = importlib.util.spec_from_loader('hook_under_test', loader)",
  'mod = importlib.util.module_from_spec(spec)',
  'loader.exec_module(mod)',
  'try:',
  '    mod.head_rule_docs()',
  "    print('NO_ERROR')",
  'except mod.HookError as err:',
  "    print('HOOKERROR', err)",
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

/** git 失败直接抛(带命令与 stderr);返回 stdout(restoreFromHead 要拿 HEAD 内容) */
function git(dir: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${result.stderr || result.error?.message || '无输出'}`)
  }
  return result.stdout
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

/** 在给定 cwd 下调钩子的 head_rule_docs()(驱动 ③,HEAD 引用损坏用例用) */
function runHeadProbe(cwd: string): RunResult {
  const args = ['-B', '-c', HEAD_PROBE_DRIVER, path.resolve(ROOT, HOOK_REL)]
  return run('python3', args, cwd)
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
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'fixture@example.com'])
  git(dir, ['config', 'user.name', 'fixture'])
  git(dir, ['add', '-A'])
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'])
}

/** 跑钩子;env 传入时整体替换子进程环境(改写 PATH / locale 的用例用) */
function runHook(dir: string, env?: NodeJS.ProcessEnv): RunResult {
  const result = spawnSync(PYTHON3, ['-B', path.join(dir, HOOK_REL)], {
    cwd: dir,
    encoding: 'utf8',
    ...(env ? { env } : {}),
  })
  if (result.error) {
    throw new Error(`spawn 失败: python3 ${result.error.message}`)
  }
  return { code: result.status, out: result.stdout + result.stderr }
}

/** python3 绝对路径:「找不到 node / git」的用例要把 PATH 指到不含它们的目录,不能靠 PATH 找解释器 */
const PYTHON3 = (() => {
  const probe = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' })
  if (probe.error || probe.status !== 0) {
    throw new Error(`取 python3 绝对路径失败: ${probe.error?.message ?? probe.stderr}`)
  }
  return probe.stdout.trim()
})()

/** 把工作区文件还原成 HEAD 版本(模拟「暂存了改动又把工作区还原」的钩子场景) */
function restoreFromHead(repo: string, rel: string): void {
  writeFileSync(path.join(repo, rel), git(repo, ['show', `HEAD:${rel}`]))
}

/**
 * 版本号漂移用例的替换对:从夹具拷来的 tauri.conf.json 内容里解析当前版本号,算出下一个 patch 号。
 * 版本号不能写死在断言里——仓库一 bump(如 2.1.0 → 2.1.1)用例就跟着红;夹具原样拷真仓库,所以从
 * `before` 动态取当前值,漂移永远是「当前 → 下一个 patch」。
 */
function versionDriftPair(before: string): { from: string; to: string } {
  const match = before.match(/"version": "(\d+)\.(\d+)\.(\d+)"/)
  if (!match) {
    throw new Error(`夹具 tauri.conf.json 里解析不出 semver 版本号,开头是: ${before.slice(0, 120)}`)
  }
  return {
    from: match[0],
    to: `"version": "${Number(match[1])}.${Number(match[2])}.${Number(match[3]) + 1}"`,
  }
}

/** 把原始字节直接塞进暂存区(plumbing:hash-object + update-index --cacheinfo),不动工作区文件 */
function stageBytes(repo: string, rel: string, bytes: Buffer): void {
  const hash = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: bytes })
  if (hash.error || hash.status !== 0) {
    throw new Error(`git hash-object 失败: ${hash.stderr?.toString() ?? hash.error?.message}`)
  }
  const sha = hash.stdout.toString().trim()
  const update = spawnSync('git', ['update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`], {
    cwd: repo,
    encoding: 'utf8',
  })
  if (update.error || update.status !== 0) {
    throw new Error(`git update-index 失败: ${update.stderr}`)
  }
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

  it('AGENTS.md 的「（ZCode 还需额外…）」括号提示被剔除 → EQUAL', () => {
    const agents = '# T\n\n- 规则正文（ZCode 还需额外装全局 rules 才有这条）\n'
    const claude = '# T\n\n- 规则正文\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
  })

  it('AGENTS.md 的「+「§8 通用工程纪律」」带书名号变体被剔除 → EQUAL', () => {
    const agents = '3. **读「核心原则+「§8 通用工程纪律」」** — 基线\n'
    const claude = '3. **读「核心原则」** — 基线\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
  })

  it('「最后更新」行被跳过（两边时间戳不同也算同步）→ EQUAL', () => {
    const agents = '# T\n\n正文\n\n_最后更新：2026-01-01（A 工具同步）\n'
    const claude = '# T\n\n正文\n\n_最后更新：2026-02-02（B 工具同步）\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
  })

  it('视角词替换：Claude Code ↔ ZCode → EQUAL', () => {
    const agents = '# T\n\n本条只对 ZCode 用户生效\n'
    const claude = '# T\n\n本条只对 Claude Code 用户生效\n'
    expect(normalizeCompare(agents, claude).out.trim()).toBe('EQUAL')
  })

  it('文件名替换：AGENTS.md ↔ CLAUDE.md → EQUAL', () => {
    const agents = '# T\n\n详见 AGENTS.md 同名小节\n'
    const claude = '# T\n\n详见 CLAUDE.md 同名小节\n'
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

  it('版本号漂移已暂存、工作区又还原 → 钩子退出 1（第 1 道验的也是暂存区）', () => {
    const repo = makeFixture()
    initRepo(repo)
    const conf = path.join(repo, 'src-tauri/tauri.conf.json')
    const before = readFileSync(conf, 'utf8')
    const { from, to } = versionDriftPair(before) // 当前版本号从夹具读,写死会让仓库一 bump 用例就红
    expect(before.split(from)).toHaveLength(2) // 恰好出现一次，替换才不打空
    writeFileSync(conf, before.replace(from, to))
    git(repo, ['add', 'src-tauri/tauri.conf.json'])
    restoreFromHead(repo, 'src-tauri/tauri.conf.json')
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
    git(repo, ['rm', '-q', 'CLAUDE.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('只剩一份')
  })

  it('不是 git 仓库 → 第 1 道先失败关闭，退出 1，转述 git 原话，不是裸 traceback', () => {
    const r = runHook(makeFixture())
    expect(r.code).toBe(1)
    expect(r.out).toContain('没跑成')
    expect(r.out).toContain('not a git repository')
    // 不转述整屏用法说明:非 git 目录下 git 会喷 usage,对用户没用
    expect(r.out).not.toContain('usage: git')
    expect(r.out).not.toContain('Traceback')
  })

  it('跑完夹具后真仓库没新增 __pycache__（断言的是「跑完不新增」，不依赖 .gitignore 兜底）', () => {
    const pycache = path.resolve(ROOT, 'scripts/hooks/__pycache__')
    const before = existsSync(pycache)
    runHook(makeFixture())
    expect(existsSync(pycache)).toBe(before)
  })

  it('两份都 git rm 后提交 → 退出 1，提示本次提交后两份规则文档都不在了，并给出 --no-verify 路径', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['rm', '-q', 'CLAUDE.md', 'AGENTS.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('本次提交后两份规则文档都不在了')
    expect(r.out).toContain('--no-verify')
    expect(r.out).not.toContain('Traceback')
  })

  it('git rm --cached 单侧（工作区文件还在）→ 退出 1，提示只剩一份', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['rm', '--cached', '-q', 'CLAUDE.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('只剩一份')
    expect(r.out).toContain('CLAUDE.md')
  })

  it('git mv CLAUDE.md 改名 → 退出 1，提示只剩一份', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['mv', 'CLAUDE.md', 'FOO.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('只剩一份')
  })

  it('漂移已暂存、工作区又还原 → 退出 1（验的是暂存区内容）', () => {
    const repo = makeFixture()
    initRepo(repo)
    // 漂移行里别带文件名:归一化会把 CLAUDE.md / AGENTS.md 换成占位符,断言就对不上了
    appendLine(repo, 'CLAUDE.md', '- **只加在暂存区的漂移行**\n')
    git(repo, ['add', 'CLAUDE.md'])
    restoreFromHead(repo, 'CLAUDE.md')
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('不同步')
    expect(r.out).toContain('只加在暂存区的漂移行')
  })

  it('HEAD 与暂存区都只有一份规则文档 → ℹ️ 跳过，退出 0', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['rm', '-q', 'CLAUDE.md'])
    git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-qm', '单工具化:删掉 CLAUDE.md'])
    appendLine(repo, 'AGENTS.md', '- **单工具仓库的漂移行**\n')
    git(repo, ['add', 'AGENTS.md'])
    const r = runHook(repo)
    expect(r.code).toBe(0)
    expect(r.out).toContain('跳过')
  })

  it('首次提交只加一份规则文档（HEAD 未出生）→ ℹ️ 跳过，退出 0', () => {
    const repo = makeFixture()
    git(repo, ['init', '-q'])
    git(repo, ['config', 'user.email', 'fixture@example.com'])
    git(repo, ['config', 'user.name', 'fixture'])
    rmSync(path.join(repo, 'CLAUDE.md'))
    // 四个版本号文件也要进暂存区,否则第 1 道 --staged 读不到
    git(repo, ['add', '-A'])
    const r = runHook(repo)
    expect(r.code).toBe(0)
    expect(r.out).toContain('跳过')
  })

  it('找不到 node → 退出 1，人话提示「找不到 node」，不含 Traceback', () => {
    const emptyPath = newDir('shitie-dual-tool-emptybin-')
    const repo = makeFixture()
    initRepo(repo)
    const r = runHook(repo, { ...process.env, PATH: emptyPath })
    expect(r.code).toBe(1)
    expect(r.out).toContain('找不到 node')
    expect(r.out).not.toContain('Traceback')
  })

  it.skipIf(process.platform === 'win32')('找不到 git → 退出 1，人话提示「找不到 git」，不含 Traceback', () => {
    // PATH 里没有 git 时,先红在第 1 道的 cjs(spawn git 失败);钩子自己的 run_git 分支在真实流程里
    // 到不了、属防御代码——这条锁的是整钩子的行为
    const binDir = newDir('shitie-dual-tool-nodebin-')
    symlinkSync(process.execPath, path.join(binDir, 'node'))
    const repo = makeFixture()
    initRepo(repo)
    const r = runHook(repo, { ...process.env, PATH: binDir })
    expect(r.code).toBe(1)
    expect(r.out).toContain('找不到 git')
    expect(r.out).not.toContain('Traceback')
  })

  it('红路径打印的「已知允许的差异」清单十项俱全（编号 1–10 + 关键词）', () => {
    const repo = makeFixture()
    initRepo(repo)
    appendLine(repo, 'CLAUDE.md', '- **只加在一侧的漂移行**\n')
    git(repo, ['add', 'CLAUDE.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    // 只在「已知允许的差异」清单段里取编号,避免差异正文里「 3. **读…」这类上下文行混进来
    const listSection = r.out.split('已知允许的差异')[1] ?? ''
    const body = listSection.split('未同步差异')[0] ?? ''
    const numbers = body
      .split('\n')
      .map((line) => line.match(/^\s+(\d+)\. /))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => Number(m[1]))
    expect([...new Set(numbers)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    ;[
      '整段（🔒 受保护）',
      '专属补充整段',
      '括号提示',
      '」」短语',
      '短语变体',
      '说明块',
      '连续空行折叠',
      '视角词替换',
      '文件名替换',
      '「最后更新」行',
    ].forEach((keyword) => expect(r.out).toContain(keyword))
  })

  it('HEAD 已出生但从未有规则文档、本次只加一份 → ℹ️ 跳过，退出 0', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['rm', '-q', 'CLAUDE.md', 'AGENTS.md'])
    git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-qm', '单工具化:两份都删'])
    copyFileSync(path.resolve(ROOT, 'AGENTS.md'), path.join(repo, 'AGENTS.md'))
    git(repo, ['add', 'AGENTS.md'])
    const r = runHook(repo)
    expect(r.code).toBe(0)
    expect(r.out).toContain('首次加入')
  })

  it('HEAD 只有一份、本次提交把它删了 → 退出 1，提示删掉规则文档', () => {
    const repo = makeFixture()
    initRepo(repo)
    git(repo, ['rm', '-q', 'CLAUDE.md'])
    git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-qm', '单工具化:删掉 CLAUDE.md'])
    git(repo, ['rm', '-q', 'AGENTS.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('都不在了')
    expect(r.out).toContain('本次提交后')
    expect(r.out).toContain('--no-verify')
  })

  it('暂存区里的 CLAUDE.md 不是 UTF-8 → 退出 1，人话提示，不含 Traceback', () => {
    const repo = makeFixture()
    initRepo(repo)
    // 'binary'(latin1)让 \xff\xfe 以原始字节进暂存区;默认 utf8 会把它们替换成 U+FFFD,就不是坏字节了
    stageBytes(repo, 'CLAUDE.md', Buffer.from('# C\n\xff\xfe bad bytes\n', 'binary'))
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('不是 UTF-8')
    expect(r.out).toContain('没跑成')
    expect(r.out).not.toContain('Traceback')
  })

  it('暂存区里的 CLAUDE.md 是 CRLF 换行 → 与 LF 的另一份视为同步，退出 0', () => {
    const repo = makeFixture()
    initRepo(repo)
    // 经 latin1 串往返保字节:HEAD 内容按字节取出,每个 \n 处插入 \r,不受本机 core.autocrlf 影响
    const head = spawnSync('git', ['show', 'HEAD:CLAUDE.md'], { cwd: repo })
    if (head.error || head.status !== 0) {
      throw new Error(`git show HEAD:CLAUDE.md 失败: ${head.stderr?.toString()}`)
    }
    const crlf = Buffer.from(head.stdout.toString('binary').replace(/\n/g, '\r\n'), 'binary')
    stageBytes(repo, 'CLAUDE.md', crlf)
    const r = runHook(repo)
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('不同步')
  })

  it('HEAD 引用损坏 → head_rule_docs() 抛 HookError，不吞成「从未有过」', () => {
    const repo = makeFixture()
    initRepo(repo)
    // .git/HEAD 内容损坏实测 rev-parse 退出 128:按 H2 口径要转 HookError,不能吞成「HEAD 未出生」
    writeFileSync(path.join(repo, '.git/HEAD'), 'garbage\n')
    const r = runHeadProbe(repo)
    expect(r.out).toContain('HOOKERROR')
    expect(r.out).toContain('探测 HEAD')
    expect(r.out).not.toContain('Traceback')
  })

  it.skipIf(process.platform === 'win32')('非 UTF-8 locale（子进程输出含中文）→ 钩子不因解码崩溃，仍报人话、不含 Traceback', () => {
    // 场景同「版本号漂移已暂存、工作区又还原」:让第 1 道的 cjs 输出含中文;版本号同样从夹具动态取
    const repo = makeFixture()
    initRepo(repo)
    const conf = path.join(repo, 'src-tauri/tauri.conf.json')
    const before = readFileSync(conf, 'utf8')
    const { from, to } = versionDriftPair(before)
    expect(before.split(from)).toHaveLength(2) // 恰好出现一次，替换才不打空
    writeFileSync(conf, before.replace(from, to))
    git(repo, ['add', 'src-tauri/tauri.conf.json'])
    restoreFromHead(repo, 'src-tauri/tauri.conf.json')
    // LC_ALL=C 时 text=True 按 ascii 解码子进程输出会炸;PYTHONIOENCODING 保钩子自己打印中文不炸
    const r = runHook(repo, {
      ...process.env,
      LC_ALL: 'C',
      PYTHONCOERCECLOCALE: '0',
      PYTHONUTF8: '0',
      PYTHONIOENCODING: 'utf-8',
    })
    expect(r.code).toBe(1)
    expect(r.out).toContain('版本号不一致')
    expect(r.out).not.toContain('Traceback')
  })

  it('desync 报告超过 150 行时截断并标出剩余行数', () => {
    const repo = makeFixture()
    initRepo(repo)
    appendLine(repo, 'CLAUDE.md', `${Array.from({ length: 200 }, (_, i) => `- **漂移行 ${i + 1}**`).join('\n')}\n`)
    git(repo, ['add', 'CLAUDE.md'])
    const r = runHook(repo)
    expect(r.code).toBe(1)
    expect(r.out).toContain('(more ')
    // 截断上限:diff 本体 ≤150 行,加表头 / 分隔 / more 行 / 空行后,「未同步差异」到「处理方式」之间 ≤155 行
    const section = r.out.split('未同步差异')[1] ?? ''
    const body = section.split('处理方式')[0] ?? ''
    // 首段是「未同步差异」标题行的剩余部分,不计;空行不计
    expect(body.split('\n').slice(1).filter((line) => line !== '').length).toBeLessThanOrEqual(155)
  })
})
