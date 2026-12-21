/**
 * src/core/utils 单测 — toErrorMessage(unknown → 可展示的错误文案)
 *
 * 覆盖(随写随测 §1.22):
 * - Error 实例 → 取 message(后端 invoke 抛错的主要形态)
 * - 字符串 → 原样返回
 * - 普通对象 → String() 兜底([object Object],至少不崩、有产出)
 * - null → String(null) = "null"(catch (e) 里 e 可为任意值,包括 null)
 * - undefined → "undefined"(JSON.stringify 对 undefined 返回 undefined,
 *   实现只走 String(),任何输入都拿到字符串)
 * - Symbol → String(Symbol('x')) = "Symbol(x)"(Symbol 无法字符串拼接,只能 String())
 * - 数字 → 对应字符串
 */
import { describe, expect, it } from 'vitest'

import { toErrorMessage } from './index'

describe('toErrorMessage', () => {
  it('Error 实例 → 取 message', () => {
    expect(toErrorMessage(new Error('磁盘写入失败'))).toBe('磁盘写入失败')
  })

  it('Error 子类 → 仍取 message', () => {
    class Boom extends Error {}
    expect(toErrorMessage(new Boom('索引坏了'))).toBe('索引坏了')
  })

  it('字符串 → 原样返回', () => {
    expect(toErrorMessage('连接超时')).toBe('连接超时')
  })

  it('普通对象 → String() 兜底', () => {
    expect(toErrorMessage({ code: 500 })).toBe('[object Object]')
  })

  it('null → "null"', () => {
    expect(toErrorMessage(null)).toBe('null')
  })

  it('undefined → "undefined"', () => {
    expect(toErrorMessage(undefined)).toBe('undefined')
  })

  it('Symbol → 内容含 Symbol(x)', () => {
    expect(toErrorMessage(Symbol('x'))).toContain('Symbol(x)')
  })

  it('数字 → 对应字符串', () => {
    expect(toErrorMessage(42)).toBe('42')
  })
})
