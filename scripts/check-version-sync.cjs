#!/usr/bin/env node
/**
 * 版本号一致性检查 — 确保版本号单一真相源生效
 *
 * 检查:
 *   package.json              → 顶层 version(唯一真相源)
 *   src-tauri/Cargo.toml      → [package] 段的 version(打包时跟随;依赖段的不算)
 *   src-tauri/tauri.conf.json → 顶层 version(打包时跟随;嵌套的不算)
 *   src/core/constants.ts     → APP_VERSION 派生自 package.json(现行写法);
 *                               写死字面量时当第 4 处版本号一起比对(旧写法,兼容)
 *
 * 前三处必须相等。constants.ts 自 commit 2a70be0 起不再自带版本号——2026-12-04 之前的检查按字面量
 * 正则取值恒得 null,钩子一旦在位就恒红(当时钩子从未装进 .git/hooks/,问题没暴露;
 * 见 scripts/README.md「历史教训」)。
 *
 * 失败关闭:文件读不到、版本号取不到、APP_VERSION 来源看不出,一律退出 1,
 * 并说清是哪个文件、怎么了。「取不到」(文件格式变了)和「不一致」(版本号没对齐)是两种病,分开报。
 *
 * 用法: node scripts/check-version-sync.cjs [--staged];--staged 从 git 暂存区读四个文件,给「要验将
 *   提交的内容」的调用方用(pre-commit 钩子暂存了改动又还原工作区时,读工作区验的是旧内容);不带参数读工作区
 * 返回: 0=一致, 1=不一致 / 取不到 / 没跑成(阻塞 commit)。内容按 UTF-8 严格解码、忽略开头的 BOM
 */
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const root = path.resolve(__dirname, '..')

const CONSTANTS_FILE = 'src/core/constants.ts'

// 认不得的参数直接退出,别让调用方误以为验过了
const args = process.argv.slice(2)
args.forEach((arg) => {
  if (arg !== '--staged') {
    console.error(`❌ 不认识的参数: ${arg}（本脚本只接受 --staged）`)
    process.exit(1)
  }
})
const staged = args.includes('--staged')

// 严格 UTF-8 解码并去掉开头 BOM:坏字节要炸出来而不是悄悄变 U+FFFD(否则坏文件可能被当正常内容放行);
// BOM 不去掉,Cargo.toml 的 ^[package] 正则和 JSON.parse 都认不出带 BOM 的文件
function decodeText(buffer, file) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch (err) {
    throw new Error(`读不到 ${file}：内容不是 UTF-8 文本（请另存为 UTF-8）`)
  }
  return text.replace(/^\uFEFF/, '')
}

// 读文本文件;--staged 走 git 暂存区,否则读工作区
function readText(file) {
  if (staged) return readStaged(file)
  let buffer
  try {
    buffer = fs.readFileSync(path.join(root, file))
  } catch (err) {
    throw new Error(`读不到 ${file}(${err.message})——文件被删了还是没权限?`)
  }
  return decodeText(buffer, file)
}

// git show :<相对路径> 读暂存区内容(:路径相对仓库根,在子目录里跑也读得到,但仍显式传 cwd);不传 encoding 拿原始字节
function readStaged(file) {
  const result = spawnSync('git', ['show', `:${file}`], { cwd: root })
  if (result.error) {
    // spawn 都没成(git 不在 PATH / 不可执行):给人话,原始 message 带上,别丢真实原因
    throw new Error(`读不到 ${file} 的暂存区版本（找不到 git 命令:${result.error.message}）——文件不在暂存区，或当前不在 git 仓库里?`)
  }
  if (result.status !== 0) {
    const reason = (result.stderr ? result.stderr.toString('utf8') : '').split('\n')[0].trim() || 'git 没有输出原因'
    throw new Error(`读不到 ${file} 的暂存区版本（${reason}）——文件不在暂存区，或当前不在 git 仓库里?`)
  }
  return decodeText(result.stdout, file)
}

// JSON 文件取顶层 version;不是 JSON、顶层不是对象(null 也算)、键没了或不是非空字符串 → null(由调用方按「取不到」报)
function getJsonVersion(file) {
  const text = readText(file)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  return typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : null
}

// Cargo.toml 取 [package] 段的 version;依赖段里的 version 不算
function getCargoVersion() {
  const text = readText('src-tauri/Cargo.toml')
  const section = text.match(/(?:^|\n)\[package\][^\n]*\n([\s\S]*?)(?=\n\[|$)/)
  if (!section) return null
  const match = section[1].match(/^version\s*=\s*"([^"]+)"/m)
  return match ? match[1] : null
}

// constants.ts 的 APP_VERSION 从哪来:派生自 package.json / 字面量 / 看不出来
function readConstantsVersion() {
  const content = readText(CONSTANTS_FILE)
  const importsPkg = /import\s+pkg\s+from\s+['"]\.\.\/\.\.\/package\.json['"]/.test(content)
  const usesPkgVersion = /export\s+const\s+APP_VERSION\s*=\s*pkg\.version\b/.test(content)
  if (importsPkg && usesPkgVersion) {
    return { derived: true, version: null, note: '派生自 package.json' }
  }
  const literal = content.match(/export\s+const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/)
  if (literal) {
    return { derived: false, version: literal[1], note: '字面量' }
  }
  return {
    derived: false,
    version: null,
    note: '看不出 APP_VERSION 的来源(既没派生自 package.json,也不是字面量)',
  }
}

function reportUnparsed(sources, constants) {
  console.error('❌ 版本号取不到:')
  console.error('')
  sources.forEach((s) => {
    console.error(`  ${s.file}: 取不到版本号(文件格式变了?请更新 scripts/check-version-sync.cjs)`)
  })
  if (!constants.derived && constants.version === null) {
    console.error(`  ${CONSTANTS_FILE}: ${constants.note}`)
  }
  console.error('')
  console.error('取不到不等于一致——修好取值方式再提交。')
}

function reportMismatch(sources, constants) {
  console.error('❌ 版本号不一致!')
  console.error('')
  sources.forEach((s) => {
    console.error(`  ${s.file}: ${s.version}`)
  })
  if (!constants.derived) {
    console.error(`  ${CONSTANTS_FILE}: ${constants.version}(${constants.note})`)
  }
  console.error('')
  console.error('请统一版本号后再提交(真相源 package.json,Cargo.toml / tauri.conf.json 跟随)。')
}

function main() {
  const sources = [
    { file: 'package.json', version: getJsonVersion('package.json') },
    { file: 'src-tauri/Cargo.toml', version: getCargoVersion() },
    { file: 'src-tauri/tauri.conf.json', version: getJsonVersion('src-tauri/tauri.conf.json') },
  ]
  const constants = readConstantsVersion()

  const unparsed = sources.filter((s) => s.version === null)
  const constantsUnparsed = !constants.derived && constants.version === null
  if (unparsed.length > 0 || constantsUnparsed) {
    reportUnparsed(unparsed, constants)
    process.exit(1)
  }

  // 派生写法不重复计入(constants.ts 不自带版本号);字面量写法当第 4 处一起比
  const versions = [...sources.map((s) => s.version), ...(constants.derived ? [] : [constants.version])]
  const unique = [...new Set(versions)]
  if (unique.length === 1) {
    console.log(`✓ 版本号一致: ${unique[0]}(${CONSTANTS_FILE} ${constants.note})`)
    process.exit(0)
  }

  reportMismatch(sources, constants)
  process.exit(1)
}

try {
  main()
} catch (err) {
  // 兜底:文件读不到之类的意外——失败关闭,留一句带文件名的人话;堆栈一并打出,脚本自身的 bug 才能定位到行号
  console.error(`❌ 版本号检查没跑成:${err.stack || err.message}`)
  process.exit(1)
}
