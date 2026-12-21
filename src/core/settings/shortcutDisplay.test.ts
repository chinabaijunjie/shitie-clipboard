/**
 * shortcutDisplay 单测 — 存储写法 → 显示写法的转换规则
 *
 * 覆盖:预期输出表逐行(两个平台都断言)、平台判定、运行时平台来源、
 * 空白修剪、标点全集、后端认的其余非媒体键、字母/数字/F 键全范围。
 */
import { describe, expect, it } from 'vitest'

import {
  detectShortcutDisplayPlatform,
  formatShortcutForDisplay,
  getShortcutDisplayPlatform,
} from '@core/settings/shortcutDisplay'

describe('formatShortcutForDisplay — 预期输出表逐行', () => {
  // 每行输入与两个平台的输出都必须逐字一致
  it.each([
    { shortcut: 'CommandOrControl+Shift+V', mac: '⇧⌘V', other: 'Ctrl+Shift+V' },
    { shortcut: 'Alt+KeyV', mac: '⌥V', other: 'Alt+V' },
    { shortcut: 'Cmd+KeyV', mac: '⌘V', other: 'Win+V' },
    { shortcut: 'Super+KeyV', mac: '⌘V', other: 'Win+V' },
    { shortcut: 'Cmd+Alt+Shift+Control+KeyV', mac: '⌃⌥⇧⌘V', other: 'Ctrl+Shift+Alt+Win+V' },
    { shortcut: 'cmdorctrl+alt+keyv', mac: '⌥⌘V', other: 'Ctrl+Alt+V' },
    { shortcut: 'Option+KeyV', mac: '⌥V', other: 'Alt+V' },
    { shortcut: 'Ctrl+Shift+Digit1', mac: '⌃⇧1', other: 'Ctrl+Shift+1' },
    { shortcut: 'Cmd+Space', mac: '⌘Space', other: 'Win+Space' },
    { shortcut: 'Cmd+ArrowUp', mac: '⌘↑', other: 'Win+↑' },
    { shortcut: 'Cmd+Up', mac: '⌘↑', other: 'Win+↑' },
    { shortcut: 'Cmd+F5', mac: '⌘F5', other: 'Win+F5' },
    { shortcut: 'Cmd+Escape', mac: '⌘Esc', other: 'Win+Esc' },
    { shortcut: 'Cmd+a', mac: '⌘A', other: 'Win+A' },
    { shortcut: 'Cmd+Minus', mac: '⌘-', other: 'Win+-' },
    { shortcut: 'Cmd+Numpad0', mac: '⌘Num 0', other: 'Win+Num 0' },
    { shortcut: 'KeyV', mac: 'V', other: 'V' },
    { shortcut: 'Cmd+CommandOrControl+KeyV', mac: '⌘V', other: 'Ctrl+Win+V' },
    { shortcut: 'Cmd+Foo', mac: 'Cmd+Foo', other: 'Cmd+Foo' },
    { shortcut: 'Cmd++V', mac: 'Cmd++V', other: 'Cmd++V' },
    { shortcut: 'Cmd+', mac: 'Cmd+', other: 'Cmd+' },
    { shortcut: '', mac: '', other: '' },
  ])('"$shortcut" → mac "$mac" / other "$other"', ({ shortcut, mac, other }) => {
    expect(formatShortcutForDisplay(shortcut, 'mac')).toBe(mac)
    expect(formatShortcutForDisplay(shortcut, 'other')).toBe(other)
  })
})

describe('formatShortcutForDisplay — 补充规则', () => {
  it('段首尾空白先修剪再查表(与后端 parse_hotkey 的 trim 一致)', () => {
    expect(formatShortcutForDisplay('Cmd + KeyV', 'mac')).toBe('⌘V')
    expect(formatShortcutForDisplay('Cmd + KeyV', 'other')).toBe('Win+V')
  })

  it.each([
    { shortcut: 'Cmd+Backquote', key: '`' },
    { shortcut: 'Cmd+`', key: '`' },
    { shortcut: 'Cmd+Minus', key: '-' },
    { shortcut: 'Cmd+Equal', key: '=' },
    { shortcut: 'Cmd+BracketLeft', key: '[' },
    { shortcut: 'Cmd+BracketRight', key: ']' },
    { shortcut: 'Cmd+Backslash', key: '\\' },
    { shortcut: 'Cmd+\\', key: '\\' },
    { shortcut: 'Cmd+Semicolon', key: ';' },
    { shortcut: 'Cmd+Quote', key: "'" },
    { shortcut: "Cmd+'", key: "'" },
    { shortcut: 'Cmd+Comma', key: ',' },
    { shortcut: 'Cmd+Period', key: '.' },
    { shortcut: 'Cmd+Slash', key: '/' },
  ])('标点 "$shortcut" → "$key"', ({ shortcut, key }) => {
    expect(formatShortcutForDisplay(shortcut, 'mac')).toBe(`⌘${key}`)
  })

  it('后端 parse_key 认的其余非媒体键全部能转', () => {
    const cases: [string, string][] = [
      ['Pause', 'Pause'],
      ['PauseBreak', 'Pause'],
      ['CapsLock', 'CapsLock'],
      ['PrintScreen', 'PrintScreen'],
      ['ScrollLock', 'ScrollLock'],
      ['NumLock', 'NumLock'],
      ['NumpadAdd', 'Num +'],
      ['NumAdd', 'Num +'],
      ['NumpadPlus', 'Num +'],
      ['NumPlus', 'Num +'],
      ['NumpadDecimal', 'Num .'],
      ['NumDecimal', 'Num .'],
      ['NumpadDivide', 'Num /'],
      ['NumDivide', 'Num /'],
      ['NumpadEqual', 'Num ='],
      ['NumEqual', 'Num ='],
      ['NumpadMultiply', 'Num *'],
      ['NumMultiply', 'Num *'],
      ['NumpadSubtract', 'Num -'],
      ['NumSubtract', 'Num -'],
      ['NumpadEnter', 'Num Enter'],
      ['NumEnter', 'Num Enter'],
    ]
    for (const [storage, display] of cases) {
      expect(formatShortcutForDisplay(`Cmd+${storage}`, 'mac')).toBe(`⌘${display}`)
      expect(formatShortcutForDisplay(`Cmd+${storage}`, 'other')).toBe(`Win+${display}`)
    }
  })

  it('媒体键不做转换(查不到原样返回)', () => {
    expect(formatShortcutForDisplay('Cmd+MediaPlayPause', 'mac')).toBe('Cmd+MediaPlayPause')
    expect(formatShortcutForDisplay('VolumeDown', 'other')).toBe('VolumeDown')
  })

  it.each([...Array(26).keys()].map((i) => String.fromCharCode(65 + i)))(
    '字母 %s:Key%s 与裸字母都转成大写字母',
    (letter) => {
      expect(formatShortcutForDisplay(`Key${letter}`, 'mac')).toBe(letter)
      expect(formatShortcutForDisplay(letter, 'mac')).toBe(letter)
      expect(formatShortcutForDisplay(`Cmd+Key${letter}`, 'other')).toBe(`Win+${letter}`)
    },
  )

  it.each([...Array(10).keys()].map(String))('数字 %s:Digit%s 与裸数字都转成数字', (digit) => {
    expect(formatShortcutForDisplay(`Digit${digit}`, 'other')).toBe(digit)
    expect(formatShortcutForDisplay(digit, 'other')).toBe(digit)
  })

  it.each([...Array(24).keys()].map((i) => i + 1))('F%s 原样显示', (f) => {
    expect(formatShortcutForDisplay(`Cmd+F${f}`, 'mac')).toBe(`⌘F${f}`)
    expect(formatShortcutForDisplay(`Cmd+F${f}`, 'other')).toBe(`Win+F${f}`)
  })

  it('乱序串原样返回:按键必须是末段、其余段必须全是修饰键(后端对这类顺序报 InvalidFormat)', () => {
    expect(formatShortcutForDisplay('Cmd+KeyV+Shift', 'mac')).toBe('Cmd+KeyV+Shift')
    expect(formatShortcutForDisplay('KeyV+Cmd', 'mac')).toBe('KeyV+Cmd')
    expect(formatShortcutForDisplay('Cmd+Shift', 'other')).toBe('Cmd+Shift')
    expect(formatShortcutForDisplay('Cmd+KeyV+Space', 'other')).toBe('Cmd+KeyV+Space')
  })
})

describe('detectShortcutDisplayPlatform', () => {
  it('platform 含 mac(不分大小写)→ mac', () => {
    expect(detectShortcutDisplayPlatform({ platform: 'MacIntel', userAgent: '' })).toBe('mac')
    expect(detectShortcutDisplayPlatform({ platform: 'macintel' })).toBe('mac')
  })

  it('platform 是 Windows → other', () => {
    expect(
      detectShortcutDisplayPlatform({
        platform: 'Win32',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0) ...',
      }),
    ).toBe('other')
  })

  it('platform 缺失时看 userAgent 的 mac os / macintosh', () => {
    expect(
      detectShortcutDisplayPlatform({
        platform: '',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ...',
      }),
    ).toBe('mac')
    expect(
      detectShortcutDisplayPlatform({ userAgent: 'Mozilla/5.0 (Mac OS X 10_15) ...' }),
    ).toBe('mac')
  })

  it('两个字段都没有 → other', () => {
    expect(detectShortcutDisplayPlatform({})).toBe('other')
    expect(detectShortcutDisplayPlatform({ platform: '', userAgent: '' })).toBe('other')
  })
})

describe('getShortcutDisplayPlatform', () => {
  it('返回值是两套平台之一(测试环境的 navigator 平台不在本包控制范围)', () => {
    const platform = getShortcutDisplayPlatform()
    expect(platform === 'mac' || platform === 'other').toBe(true)
  })
})
