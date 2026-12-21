/**
 * 快捷键显示写法(纯函数,可单测)
 *
 * 存储写法(后端 global-hotkey 认的字符串,如 "CommandOrControl+Shift+V")
 * 转成给人看的写法:macOS 用符号并按苹果习惯排序(⌃ ⌥ ⇧ ⌘),
 * 其它平台用 "Ctrl+Shift+V"。只改显示,存储与后端解析不动。
 */

export type ShortcutDisplayPlatform = 'mac' | 'other'

/** 修饰键别名 → 各平台显示写法(键为大写存储写法,与后端 parse_hotkey 认的别名一致) */
const MODIFIER_DISPLAY_TABLE: Record<string, { mac: string; other: string }> = {
  ALT: { mac: '⌥', other: 'Alt' },
  OPTION: { mac: '⌥', other: 'Alt' },
  CONTROL: { mac: '⌃', other: 'Ctrl' },
  CTRL: { mac: '⌃', other: 'Ctrl' },
  SHIFT: { mac: '⇧', other: 'Shift' },
  COMMAND: { mac: '⌘', other: 'Win' },
  CMD: { mac: '⌘', other: 'Win' },
  SUPER: { mac: '⌘', other: 'Win' },
  COMMANDORCONTROL: { mac: '⌘', other: 'Ctrl' },
  COMMANDORCTRL: { mac: '⌘', other: 'Ctrl' },
  CMDORCTRL: { mac: '⌘', other: 'Ctrl' },
  CMDORCONTROL: { mac: '⌘', other: 'Ctrl' },
}

/** 各平台修饰键显示顺序;数组无重复,按它过滤即同时完成排序与同符号去重 */
const MAC_MODIFIER_ORDER = ['⌃', '⌥', '⇧', '⌘']
const OTHER_MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt', 'Win']

/** 字母 / 数字 / F 键 / 小键盘数字按规律生成,其余逐条列出 */
function buildPatternKeyDisplay(): Record<string, string> {
  const table: Record<string, string> = {}
  for (let i = 0; i < 26; i += 1) {
    const letter = String.fromCharCode(65 + i)
    table[`KEY${letter}`] = letter
    table[letter] = letter
  }
  for (let digit = 0; digit <= 9; digit += 1) {
    const d = String(digit)
    table[`DIGIT${d}`] = d
    table[d] = d
  }
  for (let f = 1; f <= 24; f += 1) {
    table[`F${f}`] = `F${f}`
  }
  for (let n = 0; n <= 9; n += 1) {
    const num = `Num ${n}`
    table[`NUMPAD${n}`] = num
    table[`NUM${n}`] = num
  }
  return table
}

/** 逐条键名 → 显示(键为大写存储写法,与后端 parse_key 认的写法一致)。
 *  媒体 / 音量键不收录——表里查不到时整条快捷键原样返回。 */
const NAMED_KEY_DISPLAY: Record<string, string> = {
  SPACE: 'Space',
  ENTER: 'Enter',
  TAB: 'Tab',
  ESCAPE: 'Esc',
  ESC: 'Esc',
  BACKSPACE: 'Backspace',
  DELETE: 'Delete',
  INSERT: 'Insert',
  HOME: 'Home',
  END: 'End',
  PAGEUP: 'PageUp',
  PAGEDOWN: 'PageDown',
  ARROWUP: '↑',
  UP: '↑',
  ARROWDOWN: '↓',
  DOWN: '↓',
  ARROWLEFT: '←',
  LEFT: '←',
  ARROWRIGHT: '→',
  RIGHT: '→',
  BACKQUOTE: '`',
  '`': '`',
  MINUS: '-',
  '-': '-',
  EQUAL: '=',
  '=': '=',
  BRACKETLEFT: '[',
  '[': '[',
  BRACKETRIGHT: ']',
  ']': ']',
  BACKSLASH: '\\',
  '\\': '\\',
  SEMICOLON: ';',
  ';': ';',
  QUOTE: "'",
  "'": "'",
  COMMA: ',',
  ',': ',',
  PERIOD: '.',
  '.': '.',
  SLASH: '/',
  '/': '/',
  NUMPADENTER: 'Num Enter',
  NUMENTER: 'Num Enter',
  PAUSE: 'Pause',
  PAUSEBREAK: 'Pause',
  CAPSLOCK: 'CapsLock',
  PRINTSCREEN: 'PrintScreen',
  SCROLLLOCK: 'ScrollLock',
  NUMLOCK: 'NumLock',
  NUMPADADD: 'Num +',
  NUMADD: 'Num +',
  NUMPADPLUS: 'Num +',
  NUMPLUS: 'Num +',
  NUMPADDECIMAL: 'Num .',
  NUMDECIMAL: 'Num .',
  NUMPADDIVIDE: 'Num /',
  NUMDIVIDE: 'Num /',
  NUMPADEQUAL: 'Num =',
  NUMEQUAL: 'Num =',
  NUMPADMULTIPLY: 'Num *',
  NUMMULTIPLY: 'Num *',
  NUMPADSUBTRACT: 'Num -',
  NUMSUBTRACT: 'Num -',
}

const KEY_DISPLAY_TABLE: Record<string, string> = {
  ...buildPatternKeyDisplay(),
  ...NAMED_KEY_DISPLAY,
}

/** 按浏览器报告的平台信息判断显示写法用哪一套 */
export function detectShortcutDisplayPlatform(nav: {
  platform?: string
  userAgent?: string
}): ShortcutDisplayPlatform {
  if ((nav.platform ?? '').toLowerCase().includes('mac')) return 'mac'
  const ua = (nav.userAgent ?? '').toLowerCase()
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'mac'
  return 'other'
}

/** 运行时取当前平台(读 navigator);组件默认用它 */
export function getShortcutDisplayPlatform(): ShortcutDisplayPlatform {
  return detectShortcutDisplayPlatform({
    platform: navigator.platform,
    userAgent: navigator.userAgent,
  })
}

interface ShortcutParts {
  /** 修饰键的显示写法(按段出现顺序,未排序) */
  modifiers: string[]
  key: string
}

/**
 * 逐段查两张表:末段必须是按键、其余段必须全是修饰键。
 * 有一段两表都查不到、或顺序不合(如 Cmd+KeyV+Shift、KeyV+Cmd——后端对这类顺序
 * 本就报 InvalidFormat,展示层不替它改写)→ 返回 null,调用方原样返回存储串。
 * 只有按键没有修饰键(如 KeyV)是合法输入。
 */
function parseStoredSegments(
  segments: string[],
  platform: ShortcutDisplayPlatform,
): ShortcutParts | null {
  const key = KEY_DISPLAY_TABLE[segments[segments.length - 1].toUpperCase()]
  if (key === undefined) return null
  const modifiers: string[] = []
  for (const segment of segments.slice(0, -1)) {
    const modifier = MODIFIER_DISPLAY_TABLE[segment.toUpperCase()]
    if (modifier === undefined) return null
    modifiers.push(modifier[platform])
  }
  return { modifiers, key }
}

function joinMacDisplay({ modifiers, key }: ShortcutParts): string {
  // 符号直接相连,不加分隔符
  return MAC_MODIFIER_ORDER.filter((symbol) => modifiers.includes(symbol)).join('') + key
}

function joinOtherDisplay({ modifiers, key }: ShortcutParts): string {
  const ordered = OTHER_MODIFIER_ORDER.filter((symbol) => modifiers.includes(symbol))
  return [...ordered, key].join('+')
}

/** 存储写法 → 显示写法;认不出就原样返回 */
export function formatShortcutForDisplay(
  shortcut: string,
  platform: ShortcutDisplayPlatform,
): string {
  if (shortcut === '') return ''
  const segments = shortcut.split('+').map((segment) => segment.trim())
  // 空段(如 "Cmd++V"、"Cmd+")与后端 EmptyToken 对应,不猜
  if (segments.some((segment) => segment === '')) return shortcut
  const parts = parseStoredSegments(segments, platform)
  if (!parts) return shortcut
  return platform === 'mac' ? joinMacDisplay(parts) : joinOtherDisplay(parts)
}
