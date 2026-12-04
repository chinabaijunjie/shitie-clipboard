#!/usr/bin/env node
/**
 * 版本号一致性检查 — 确保版本号单一真相源生效
 *
 * 检查:
 *   package.json              → version(唯一真相源)
 *   src-tauri/Cargo.toml      → version(打包时跟随)
 *   src-tauri/tauri.conf.json → version(打包时跟随)
 *   src/core/constants.ts     → APP_VERSION 派生自 package.json(现行写法);
 *                               写死字面量时当第 4 处版本号一起比对(旧写法,兼容)
 *
 * 前三处必须相等。constants.ts 自 commit 2a70be0 起不再自带版本号——旧检查按字面量取值恒为
 * null,钩子一旦在位就恒红(钩子此前从未装进 .git/hooks/,所以没暴露)。
 *
 * 用法: node scripts/check-version-sync.cjs
 * 返回: 0=一致, 1=不一致(阻塞 commit)
 */
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')

const CONSTANTS_FILE = 'src/core/constants.ts'

// 从文件里按正则取第一个捕获组(取不到返回 null)
function getVersion(file, pattern) {
  const content = fs.readFileSync(path.join(root, file), 'utf8')
  const match = content.match(pattern)
  return match ? match[1] : null
}

// constants.ts 的 APP_VERSION 从哪来:派生自 package.json / 字面量 / 看不出来
function readConstantsVersion() {
  const content = fs.readFileSync(path.join(root, CONSTANTS_FILE), 'utf8')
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

const sources = [
  { file: 'package.json', version: getVersion('package.json', /"version":\s*"([^"]+)"/) },
  { file: 'src-tauri/Cargo.toml', version: getVersion('src-tauri/Cargo.toml', /^version\s*=\s*"([^"]+)"/m) },
  { file: 'src-tauri/tauri.conf.json', version: getVersion('src-tauri/tauri.conf.json', /"version":\s*"([^"]+)"/) },
]
const constants = readConstantsVersion()

const unique = [...new Set(sources.map((s) => s.version))]
const consistent =
  unique.length === 1 && unique[0] !== null && (constants.derived || constants.version === unique[0])

if (consistent) {
  console.log(`✓ 版本号一致: ${unique[0]}(${CONSTANTS_FILE} ${constants.note})`)
  process.exit(0)
}

console.error('❌ 版本号不一致!')
console.error('')
sources.forEach((s) => {
  console.error(`  ${s.file}: ${s.version}`)
})
console.error(`  ${CONSTANTS_FILE}: ${constants.derived ? constants.note : constants.version ?? constants.note}`)
console.error('')
console.error('请统一版本号后再提交(真相源 package.json,Cargo.toml / tauri.conf.json 跟随)。')
process.exit(1)
