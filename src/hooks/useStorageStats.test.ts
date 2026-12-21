/**
 * useStorageStats 单测 — 统计加载失败的原因要暴露成 error
 *
 * 背景:get_storage_stats 失败时只 console.error、stats 停在 null,
 * 面板会把 null 当 0 渲染,用户看到假的「0 条」。hook 需要把可展示的
 * 失败原因放进 error,成功加载后清回 null,面板据此停掉数字显示。
 *
 * 覆盖:
 * - mount 加载成功:stats 经 schema 校验就位,error 为 null
 * - mount 加载失败:error 是失败原因,stats 停在 null,loading 收尾
 * - 失败后 refresh 成功:error 清回 null,stats 就位
 * - 成功后再失败:error 换成最新失败原因(stats 留旧值,面板按 error 停显)
 * - 清除成功:clearAll 后自动 refresh,stats 换成新快照
 * - 清除失败:clearAll 原样向上抛(不吞),统计的 error 不受牵连
 *
 * mock 写法照 useSettings.test.ts:保留 @core/api 的真实导出,只替换 call。
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useStorageStats } from './useStorageStats'
import type { StorageStats } from '@core/types/models'

// ============================================================
// Mock @core/api(保留真实导出,只替换 call;按命令名配置行为)
// ============================================================

const apiMock = vi.hoisted(() => ({
  /** 按命令名配置 call 行为:handler() 的返回值即 resolve 值,抛错即 reject。未配置的命令快速失败 */
  handlers: {} as Record<string, () => unknown>,
}))

vi.mock('@core/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/api')>()),
  call: vi.fn(async (cmd: string, _args?: Record<string, unknown>) => {
    const handler = apiMock.handlers[cmd]
    if (!handler) throw new Error(`apiMock: 命令 ${cmd} 未配置 handler(测试夹具缺项)`)
    return handler()
  }),
}))

// ============================================================
// 测试辅助
// ============================================================

/** 一份能通过 StorageStatsSchema 校验的合法统计(可逐字段覆盖) */
function makeStats(overrides: Partial<StorageStats> = {}): StorageStats {
  return {
    total: 42,
    byKind: { text: 10, rich: 2, image: 3, file: 4, mixed: 5, link: 6, markdown: 7 },
    storageBytes: 2048,
    pinned: 1,
    ...overrides,
  }
}

/** flush 异步:等待 hook 内 async 调用完成 + React 状态更新生效(照 useSettings.test.ts) */
async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

// ============================================================
// 用例
// ============================================================

describe('useStorageStats', () => {
  beforeEach(() => {
    apiMock.handlers = {}
  })

  it('加载成功:stats 经 schema 校验就位,error 为 null', async () => {
    apiMock.handlers['get_storage_stats'] = () => makeStats()
    const { result } = renderHook(() => useStorageStats())
    expect(result.current.loading).toBe(true)
    await flushAsync()
    expect(result.current.loading).toBe(false)
    expect(result.current.stats).toEqual(makeStats())
    expect(result.current.error).toBeNull()
  })

  it('加载失败:error 是失败原因,stats 停在 null,loading 收尾', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    apiMock.handlers['get_storage_stats'] = () => {
      throw new Error('数据库打不开')
    }
    const { result } = renderHook(() => useStorageStats())
    await flushAsync()
    expect(result.current.loading).toBe(false)
    expect(result.current.stats).toBeNull()
    expect(result.current.error).toBe('数据库打不开')
    // console.error 照旧保留,供调试
    expect(errorSpy).toHaveBeenCalled()
  })

  it('失败后 refresh 成功:error 清回 null,stats 就位', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let fail = true
    apiMock.handlers['get_storage_stats'] = () => {
      if (fail) throw new Error('数据库打不开')
      return makeStats()
    }
    const { result } = renderHook(() => useStorageStats())
    await flushAsync()
    expect(result.current.error).toBe('数据库打不开')
    fail = false
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBeNull()
    expect(result.current.stats).toEqual(makeStats())
  })

  it('成功后再失败:error 换成最新失败原因,旧 stats 留着(面板按 error 停显,不拿旧数字渲染)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let fail = false
    apiMock.handlers['get_storage_stats'] = () => {
      if (fail) throw new Error('第二次加载挂了')
      return makeStats({ total: 42 })
    }
    const { result } = renderHook(() => useStorageStats())
    await flushAsync()
    expect(result.current.stats).toEqual(makeStats({ total: 42 }))
    fail = true
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBe('第二次加载挂了')
    expect(result.current.stats).toEqual(makeStats({ total: 42 }))
  })

  it('清除成功:clearAll 后自动 refresh,stats 换成新快照', async () => {
    apiMock.handlers['clear_history'] = () => undefined
    apiMock.handlers['get_storage_stats'] = () => makeStats({ total: 42 })
    const { result } = renderHook(() => useStorageStats())
    await flushAsync()
    apiMock.handlers['get_storage_stats'] = () => makeStats({ total: 0 })
    await act(async () => {
      await result.current.clearAll()
    })
    expect(result.current.stats).toEqual(makeStats({ total: 0 }))
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('清除失败:clearAll 原样向上抛(不吞),统计的 error 不受牵连', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    apiMock.handlers['get_storage_stats'] = () => makeStats()
    apiMock.handlers['clear_history'] = () => {
      throw new Error('清除被拒绝')
    }
    const { result } = renderHook(() => useStorageStats())
    await flushAsync()
    expect(result.current.error).toBeNull()
    await act(async () => {
      await expect(result.current.clearAll()).rejects.toThrow('清除被拒绝')
    })
    // 清除失败不属于「统计加载失败」,error 保持 null,面板自己的「清除失败」行负责显示
    expect(result.current.error).toBeNull()
    expect(result.current.stats).toEqual(makeStats())
    expect(errorSpy).not.toHaveBeenCalled()
  })
})
