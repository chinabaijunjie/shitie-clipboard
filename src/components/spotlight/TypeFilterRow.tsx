/**
 * 类型筛选 tag 行 — 六个类型 / 子类型的筛选按钮。
 *
 * 管什么:tag 配置与按钮长相、选中态样式;点按只上报 filter 值,切换决策在容器(handleToggleKind)。
 * 为什么单独放:纯展示无状态,配置与按钮结构自成一块。
 */
import { Type, FileText, Image as ImageIcon, Layers, Link2, FileCode } from 'lucide-react'

import { cn } from '@lib/utils'

/** 类型筛选 tag 配置
 *  filter 值:content_kind 直接用名称;子类型用 'subtype:link' / 'subtype:markdown' */
const TYPE_TAGS = [
  { filter: 'text', label: '文字', icon: Type },
  { filter: 'image', label: '图片', icon: ImageIcon },
  { filter: 'file', label: '文件', icon: FileText },
  { filter: 'mixed', label: '混合', icon: Layers },
  { filter: 'subtype:link', label: '链接', icon: Link2 },
  { filter: 'subtype:markdown', label: 'Markdown', icon: FileCode },
] as const

export function TypeFilterRow({ kindFilter, onToggleKind }: { kindFilter: string[]; onToggleKind: (filter: string) => void }) {
  return (
    <div className="mt-1.5 flex items-center gap-1 overflow-x-auto scrollbar-thin">
      {/* 类型筛选 tag 行(全部未选中 = 不过滤;选中 = 只显示对应类型) */}
      {TYPE_TAGS.map((tag) => {
        const active = kindFilter.includes(tag.filter)
        return (
          <button
            key={tag.filter}
            onClick={() => onToggleKind(tag.filter)}
            className={cn(
              'flex shrink-0 items-center gap-1 rounded-card-small px-2 py-0.5 text-[10px] font-medium',
              'transition-colors duration-fast ease-out-strong',
              active
                ? 'bg-primary text-primary-foreground'
                : 'text-text-tertiary hover:bg-hover hover:text-foreground',
            )}
          >
            <tag.icon className="h-2.5 w-2.5" aria-hidden />
            {tag.label}
          </button>
        )
      })}
    </div>
  )
}
