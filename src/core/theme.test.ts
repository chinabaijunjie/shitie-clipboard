/**
 * theme.ts 纯函数测试
 *
 * localStorage 不在 happy-dom 的 globalThis 上(与 EventSource/matchMedia 同类,
 * 见 src/test/setup.ts 注释),按项目约定在测试内 vi.stubGlobal 注入内存版;
 * document.documentElement 由 happy-dom 自带,无需 mock。
 * beforeEach 每测新建 Storage 实例 = 天然隔离,无需 clear。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { STORAGE_KEYS } from '@core/constants'
import { applyTheme, getInitialTheme, isThemeName } from '@core/theme'

/** 内存版 Storage —— happy-dom 不把 localStorage 暴露到 globalThis,经 stubGlobal 注入 */
class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>()

  get length(): number {
    return this.store.size
  }

  clear(): void {
    this.store.clear()
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.store.delete(key)
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value))
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.className = ''
})

describe('isThemeName', () => {
  it('合法主题名返回 true', () => {
    expect(isThemeName('dark')).toBe(true)
    expect(isThemeName('light')).toBe(true)
    expect(isThemeName('mid')).toBe(true)
  })

  it('非法值返回 false', () => {
    expect(isThemeName('blue')).toBe(false)
    expect(isThemeName('')).toBe(false)
    expect(isThemeName(null)).toBe(false)
    expect(isThemeName(undefined)).toBe(false)
    expect(isThemeName(42)).toBe(false)
  })
})

describe('applyTheme', () => {
  it('设置 <html> class 为 theme-{name} dark', () => {
    applyTheme('dark')
    expect(document.documentElement.className).toBe('theme-dark dark')

    applyTheme('light')
    expect(document.documentElement.className).toBe('theme-light dark')

    applyTheme('mid')
    expect(document.documentElement.className).toBe('theme-mid dark')
  })

  it('写入 localStorage 缓存', () => {
    applyTheme('light')
    expect(localStorage.getItem(STORAGE_KEYS.THEME)).toBe('light')
  })

  it('切换主题时替换而非追加 class', () => {
    applyTheme('dark')
    applyTheme('light')
    // 不应有两个 theme- class
    expect(document.documentElement.className).toBe('theme-light dark')
    expect(document.documentElement.classList.contains('theme-dark')).toBe(false)
  })
})

describe('getInitialTheme', () => {
  it('localStorage 有缓存时返回缓存值', () => {
    localStorage.setItem(STORAGE_KEYS.THEME, 'light')
    expect(getInitialTheme()).toBe('light')
  })

  it('localStorage 无缓存时返回 dark 默认值', () => {
    expect(getInitialTheme()).toBe('dark')
  })

  it('localStorage 有非法值时返回 dark 默认值', () => {
    localStorage.setItem(STORAGE_KEYS.THEME, 'invalid-theme')
    expect(getInitialTheme()).toBe('dark')
  })
})
