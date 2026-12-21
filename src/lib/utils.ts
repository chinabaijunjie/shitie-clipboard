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
