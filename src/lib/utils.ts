/**
 * 通用小工具
 */

/**
 * className 合并工具:clsx(条件 className) + tailwind-merge(解决 Tailwind 类冲突)。
 * 被 App.tsx 与 components/ 下的 ClipboardList、SpotlightPanel、ItemPreviewPanel、
 * SettingsPanel、StorageStatsPanel、ThemeSwitcher 用于处理 className。
 *
 * 用法:
 *   import { cn } from '@lib/utils'
 *   <div className={cn('px-2 py-1', isActive && 'bg-primary', className)} />
 */
import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/**
 * 把 catch 到的任意值(unknown)转成可展示的错误文案:
 * Error 实例取 message,其余(字符串 / 对象 / null / undefined)走 String() 兜底。
 * 各调用方的 catch 分支统一从这里取文案,保证同一来源同一写法。
 */
export function toErrorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
