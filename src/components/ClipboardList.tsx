/**
 * ClipboardList — 剪贴板历史列表(纯渲染组件)
 *
 * 职责(单一):给定 items + selectedIndex,渲染列表。
 * 不关心数据怎么来(那是 useClipboardItems),不关心键盘交互(那是 SpotlightPanel)。
 *
 * 苹果审美改造(深色 ①):
 * - 胶囊选中态(rounded-card + bg-selected)替代方块 bg-accent
 * - hover 过渡(duration-fast ease-out-strong)+ 按压反馈(active:scale-[0.985])
 * - 类型图标预留位(16px 固定宽,纯文字占位保持对齐)—— 为未来智能渲染铺路
 * - 字距分级(时间戳 tracking-caption 正字距)
 *
 * 纯展示组件,便于用 testing-library 测试渲染输出。
 */
import { useEffect } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { Pin, Clipboard as ClipboardIcon } from 'lucide-react'

import { cn } from '@lib/utils'
import type { ClipboardItem } from '@core/types'
import { getTypeMeta, isFileItem, isImageItem } from '@core/type-meta'

interface ClipboardListProps {
  items: ClipboardItem[]
  /** 当前选中索引(-1 表示无选中) */
  selectedIndex: number
  /** 选中条目被点击时触发(鼠标单击) */
  onSelect?: (index: number) => void
  /** 选中条目被双击时触发(回填到剪贴板并关闭窗口) */
  onCopyBack?: (index: number) => void
  /** 点某一行的图钉时触发(切换置顶;没传就不渲染可点的图钉) */
  onTogglePin?: (index: number) => void
}

/** 列表项预览的最大字符数(单行截断;完整内容在右侧预览面板展示) */
const PREVIEW_MAX_CHARS = 60

/** 单行截断预览文本(纯函数,可单测)。选中态与非选中态共用,保证行高一致。 */
export function previewText(title: string): string {
  return (title.slice(0, PREVIEW_MAX_CHARS) || '<空>') + (title.length > PREVIEW_MAX_CHARS ? '…' : '')
}

/** 格式化时间为 HH:MM */
function formatTime(epochMs: number): string {
  const d = new Date(epochMs)
  const h = String(d.getHours()).padStart(2, '0')
  const m = String(d.getMinutes()).padStart(2, '0')
  return `${h}:${m}`
}

export function ClipboardList({ items, selectedIndex, onSelect, onCopyBack, onTogglePin }: ClipboardListProps) {
  // 选中索引变化时,自动把选中项滚动到可视区(block:nearest 只在不可见时滚,避免抖动)
  useEffect(() => {
    if (selectedIndex < 0) return
    const el = document.querySelector<HTMLElement>(`li[data-index="${selectedIndex}"]`)
    // nearest:选中项已在可视区则不滚动;否则最小幅度滚动让它可见
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
        <ClipboardIcon
          className="h-9 w-9 text-text-tertiary"
          strokeWidth={1.5}
          aria-hidden
        />
        <p className="text-xs text-text-secondary">还没有复制记录</p>
        <p className="text-[11px] text-text-tertiary">
          复制点东西试试,它会自动出现在这里
        </p>
      </div>
    )
  }

  return (
    <ul className="flex flex-col overflow-hidden">
      {items.map((item, index) => {
        const isSelected = index === selectedIndex
        const isImage = isImageItem(item)
        const isFile = isFileItem(item)

        return (
          <li
            key={item.id}
            data-index={index}
            onClick={() => onSelect?.(index)}
            onDoubleClick={() => onCopyBack?.(index)}
            style={{
              ...(isSelected
                ? {
                    backgroundColor: 'var(--bg-selected)',
                    boxShadow: 'inset 0 0.5px 0 var(--selected-highlight)',
                  }
                : {}),
              display: 'grid',
              // 列1 auto(图标/缩略图) 列2 1fr(内容) 列3 auto(时间)
              gridTemplateColumns: 'auto 1fr auto',
              // 所有行恒居中对齐 —— 行高统一(选中不展开,预览在右侧面板)
              alignItems: 'center',
              columnGap: '8px',
            }}
            className={cn(
              'group mx-2 my-1 cursor-default overflow-hidden rounded-card px-3.5 py-2.5',
              'list-item transition-[background,transform] duration-fast ease-out-strong',
              'active:scale-[0.985]',
              isSelected ? 'text-primary' : 'text-foreground/90',
            )}
          >
            {/* 列1:图标/缩略图 —— 缩略图恒 20px(行高统一,选中不放大) */}
            {isImage && item.thumbPath ? (
              <img
                src={convertFileSrc(item.thumbPath)}
                alt=""
                className="h-5 w-5 rounded-thumb object-cover"
                draggable={false}
              />
            ) : (() => {
              // 图片走缩略图分支,这里渲染类型图标(元数据与预览面板共用 @core/type-meta)
              const Icon = getTypeMeta(item).icon
              const color = getTypeMeta(item).color
              return <Icon className="h-4 w-4 shrink-0" style={{ color }} aria-hidden />
            })()}

            {/* 列2:主内容 —— 统一单行截断(选中不展开,完整内容在右侧预览面板)
                图片:两行 — 第一行尺寸(title),第二行原图路径 */}
            {isImage ? (
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-xs" title={item.title}>
                  {item.title}
                </span>
                {item.imagePath && (
                  <span
                    className={cn(
                      'truncate text-[10px]',
                      isSelected ? 'text-text-secondary' : 'text-text-tertiary',
                    )}
                    title={item.imagePath}
                  >
                    {item.imagePath}
                  </span>
                )}
              </div>
            ) : isFile ? (
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-xs" title={item.title}>
                  {item.title}
                </span>
                {item.fileUrl && (
                  <span
                    className={cn(
                      'truncate text-[10px]',
                      isSelected ? 'text-text-secondary' : 'text-text-tertiary',
                    )}
                    title={item.fileUrl}
                  >
                    {item.fileUrl}
                  </span>
                )}
              </div>
            ) : (
              <span
                className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs"
                title={item.title}
              >
                {previewText(item.title)}
              </span>
            )}

            {/* 列3:时间戳 + 置顶图钉(同一行,图钉在后,中线对齐) */}
            <div className="flex items-center gap-1">
              <span className={cn(
                'whitespace-nowrap text-[10px] tracking-caption',
                isSelected ? 'text-text-secondary' : 'text-text-tertiary',
              )}>
                {formatTime(item.lastCopiedAt)}
              </span>
              {onTogglePin ? (
                <button
                  type="button"
                  aria-label={item.pinned ? '取消置顶' : '置顶'}
                  aria-pressed={item.pinned}
                  onClick={(e) => {
                    e.stopPropagation() // 别触发行的单击选中(选中由面板在 onTogglePin 里做)
                    onTogglePin(index)
                  }}
                  onDoubleClick={(e) => e.stopPropagation()} // 别触发行的双击回填
                  data-selected={isSelected || undefined}
                  className={cn(
                    'shrink-0 rounded-full p-0.5 transition-opacity duration-fast ease-out-strong',
                    item.pinned
                      ? 'opacity-100'
                      : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[selected=true]:opacity-100',
                  )}
                  style={{ color: '#e8c87a', fill: item.pinned ? '#e8c87a' : 'none' }}
                >
                  <Pin className="h-3.5 w-3.5" aria-hidden />
                </button>
              ) : (
                item.pinned && (
                  <Pin
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: '#e8c87a', fill: '#e8c87a' }}
                    aria-label="已置顶"
                  />
                )
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )
}
