/**
 * models.test.ts — StorageStats 两端镜像锁(Rust models.rs ↔ TS StorageStatsSchema)
 *
 * 后端 StorageStats 序列化(rename_all = "camelCase")给前端,前端用 Zod schema
 * 必填校验:任一端加/删字段而另一端没跟上,解析或序列化就会失配。
 * 此锁保证两端第一层字段集合始终一致(加字段必须同一轮两端同步)。
 *
 * 写法参照 src/core/api/invoke.test.ts 的错误码镜像锁:readFileSync + process.cwd()
 * 取工程根(不用 import.meta.url,happy-dom 环境下它不是 file: 协议)。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { describe, expect, it } from 'vitest'
import { ClipboardRemovedEventSchema, StorageStatsSchema } from './models'

// vitest 跑测试时的 cwd 是工程根(vitest.config.ts 所在处)
const PROJECT_ROOT = process.cwd()

/** snake_case → camelCase(StorageStats struct 上声明了 rename_all = "camelCase")。 */
function toCamelCase(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

/**
 * 从 Rust models.rs 源码抽取 pub struct StorageStats 的字段名,转成 camelCase。
 * 抽不到 struct 或抽不到任何字段直接抛错(防空转:不许「空 == 空」蒙混)。
 */
function extractRustStorageStatsFields(source: string): string[] {
  const structMatch = source.match(/pub struct StorageStats \{([^}]*)\}/)
  if (!structMatch) {
    throw new Error('models.rs 里抽不到 pub struct StorageStats,镜像锁失效')
  }
  const fields: string[] = []
  for (const m of structMatch[1].matchAll(/pub ([a-z0-9_]+)\s*:/g)) {
    fields.push(toCamelCase(m[1]))
  }
  if (fields.length === 0) {
    throw new Error('pub struct StorageStats 里抽不到任何字段,镜像锁失效')
  }
  return fields
}

/** 比对两端字段集合(只比第一层)。返回 null = 相等;否则返回中文差异描述。 */
function diffFieldSets(rust: string[], ts: string[]): string | null {
  const rustSorted = [...rust].sort()
  const tsSorted = [...ts].sort()
  const onlyRust = rustSorted.filter((k) => !tsSorted.includes(k))
  const onlyTs = tsSorted.filter((k) => !rustSorted.includes(k))
  if (onlyRust.length === 0 && onlyTs.length === 0) return null
  const parts: string[] = []
  if (onlyRust.length > 0) parts.push(`Rust 独有: ${onlyRust.join(', ')}`)
  if (onlyTs.length > 0) parts.push(`TS 独有: ${onlyTs.join(', ')}`)
  return parts.join('; ')
}

describe('StorageStats 两端镜像锁(models.rs ↔ StorageStatsSchema)', () => {
  it('两端第一层字段集合相等(防空转:两端各 4 个,必含 pinned)', () => {
    const rustSource = readFileSync(path.join(PROJECT_ROOT, 'src-tauri/src/models.rs'), 'utf-8')
    const rustKeys = extractRustStorageStatsFields(rustSource)
    // schema 是运行时对象,直接取 shape 的键,不用正则解析 TS 源码
    const tsKeys = Object.keys(StorageStatsSchema.shape)

    // 防空转:两端集合大小用带数字的字面量断言(total/byKind/storageBytes/pinned)
    expect(rustKeys.length).toBe(4)
    expect(tsKeys.length).toBe(4)
    expect(rustKeys).toContain('pinned')
    expect(tsKeys).toContain('pinned')

    expect(diffFieldSets(rustKeys, tsKeys)).toBeNull()
  })

  it('正例自检:伪造 Rust struct 少/多一个字段必须报不相等,完整一致报相等', () => {
    // 内存变异,不动文件:完整 4 字段的伪造 struct(by_kind 验证 snake→camel 转换)
    const full =
      'pub struct StorageStats {\n    pub total: i64,\n    pub by_kind: StorageByKind,\n    pub storage_bytes: i64,\n    pub pinned: i64,\n}'
    const rustKeys = extractRustStorageStatsFields(full)
    expect(rustKeys).toEqual(['total', 'byKind', 'storageBytes', 'pinned'])
    const tsKeys = ['total', 'byKind', 'storageBytes', 'pinned']

    // 完整一致 → 相等
    expect(diffFieldSets(rustKeys, tsKeys)).toBeNull()

    // 少一个字段(Rust 缺 pinned)→ 必须报不相等
    const missing = full.replace('    pub pinned: i64,\n', '')
    expect(diffFieldSets(extractRustStorageStatsFields(missing), tsKeys)).toContain('TS 独有')

    // 多一个字段(Rust 多出 extra_field)→ 必须报不相等
    const extra = full.replace('}', '    pub extra_field: i64,\n}')
    expect(diffFieldSets(extractRustStorageStatsFields(extra), tsKeys)).toContain('Rust 独有')
  })

  it('pinned 必填:缺它的对象解析必须失败,完整对象解析必须成功', () => {
    // byKind 七个字段全 0 的合法样本(防空转:先证明样本本身合法)
    const byKindAllZero = {
      text: 0,
      rich: 0,
      image: 0,
      file: 0,
      mixed: 0,
      link: 0,
      markdown: 0,
    }

    // 完整对象(四字段齐全)→ 解析成功
    const valid = { total: 0, byKind: byKindAllZero, storageBytes: 0, pinned: 0 }
    expect(StorageStatsSchema.safeParse(valid).success).toBe(true)

    // 同一对象去掉 pinned → 解析必须失败(后端漏发字段时前端必须报错,不许 optional 放行)
    const withoutPinned = { total: 0, byKind: byKindAllZero, storageBytes: 0 }
    expect(StorageStatsSchema.safeParse(withoutPinned).success).toBe(false)
  })

  it('Rust struct 上的 rename_all = "camelCase" 在场(紧贴 StorageStats)', () => {
    const rustSource = readFileSync(path.join(PROJECT_ROOT, 'src-tauri/src/models.rs'), 'utf-8')
    // 本锁的 snake→camel 转换依赖这个属性;它被删掉时字段镜像锁会假绿,所以在场本身也要锁住。
    // ^ 锚定行首(带 m 标志):被注释掉时子串仍在源码里,不锚行首会漏抓。
    // 只许两者之间有空白(不许隔注释/其他属性)。
    const re = /^#\[serde\(rename_all = "camelCase"\)\]\s*pub struct StorageStats \{/m
    expect(
      rustSource.match(re),
      'StorageStats 上方必须紧跟 #[serde(rename_all = "camelCase")]',
    ).not.toBeNull()
  })
})

describe('ClipboardRemovedEventSchema(clipboard://removed 事件 payload)', () => {
  it('合法 payload:{ ids: [整数] } 解析成功;空数组也合法(空不发是发送侧契约,校验不拦)', () => {
    expect(ClipboardRemovedEventSchema.safeParse({ ids: [7, 3, 9] }).success).toBe(true)
    expect(ClipboardRemovedEventSchema.safeParse({ ids: [] }).success).toBe(true)
  })

  it('畸形 payload 必须失败:缺 ids / 非数组 / 元素非数字 / 元素非整数', () => {
    expect(ClipboardRemovedEventSchema.safeParse({}).success).toBe(false)
    expect(ClipboardRemovedEventSchema.safeParse({ ids: '1,2' }).success).toBe(false)
    expect(ClipboardRemovedEventSchema.safeParse({ ids: [1, 'x'] }).success).toBe(false)
    expect(ClipboardRemovedEventSchema.safeParse({ ids: [1.5] }).success).toBe(false)
  })
})
