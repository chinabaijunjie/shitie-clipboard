/**
 * StorageStatsPanel — 存储统计 + 清除历史(设置面板底部模块)
 *
 * 展示按内容类型分类的卡片统计 + 总条数 + 磁盘占用,
 * 提供「清除所有历史」按钮(二次确认)。
 *
 * 统计加载失败时(error 非空)不渲染任何数字——stats 为 null 不代表
 * 历史是空的,只是这次没读出来——统计区改显示「统计加载失败:<原因>」红字,
 * 「清除所有历史」按钮同时禁用(不知道还剩多少条,不让盲删)。
 *
 * 清除失败时面板内显示错误红字(不静默吞错),确认状态下按 Esc 取消;
 * 确认按钮写明置顶条数也会一起清除(含 N 条置顶)。
 *
 * 纯展示 + 事件转发:数据来自 useStorageStats,清除后自动刷新。
 */
import { useEffect, useState } from 'react'
import { FileText, Image as ImageIcon, Link2, FileCode, Layers, Type, Trash2, type LucideIcon } from 'lucide-react'

import { cn } from '@lib/utils'
import type { StorageByKind } from '@core/types/models'
import { toErrorMessage } from '@core/utils'

interface StorageStatsPanelProps {
  total: number
  byKind: StorageByKind
  storageBytes: number
  loading: boolean
  /** 统计加载失败原因;非空时 stats 不可信,不渲染数字、禁用清除按钮 */
  error: string | null
  /** 点「重试」:由容器接到 useStorageStats 的 retry(卡片回到「统计中…」后重拉) */
  onRetry: () => void
  /** 置顶条数(确认文字写明「含 N 条置顶」——置顶的也会一起清除) */
  pinned: number
  onClear: () => Promise<void>
}

/** 单个统计卡片 */
function StatCard({
  icon: Icon,
  label,
  count,
  reserved = false,
}: {
  icon: LucideIcon
  label: string
  count: number
  /** 预留位:半透明表示待实现 */
  reserved?: boolean
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center gap-0.5 rounded-card-small border border-divider px-1 py-1.5',
        reserved && 'opacity-40',
      )}
    >
      <Icon className="h-3.5 w-3.5 text-text-secondary" aria-hidden />
      <span className="text-sm font-semibold text-foreground">{count}</span>
      <span className="text-[9px] text-text-tertiary">{label}</span>
    </div>
  )
}

/** 格式化字节数为可读字符串 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function StorageStatsPanel({
  total,
  byKind,
  storageBytes,
  loading,
  error,
  onRetry,
  pinned,
  onClear,
}: StorageStatsPanelProps) {
  const [confirming, setConfirming] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState<string | null>(null)

  const handleClear = async () => {
    setClearing(true)
    try {
      await onClear()
      setClearError(null)
    } catch (e) {
      console.error('[StorageStatsPanel] 清除历史失败:', e)
      setClearError(`清除失败:${toErrorMessage(e)}`)
    } finally {
      setClearing(false)
      setConfirming(false)
    }
  }

  // 确认状态下按 Esc 取消;清除进行中不响应(与「取消」按钮清除中禁用一致)。
  // 退出确认或组件卸载时移除监听。
  useEffect(() => {
    if (!confirming || clearing) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirming(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming, clearing])

  return (
    <div className="px-3.5 pb-2">
      {/* 分组标题 + 右侧总数 */}
      <div className="flex items-center justify-between pt-3 pb-1.5">
        <span className="pl-0.5 text-[10px] font-semibold uppercase tracking-[0.05em] text-text-tertiary">
          已存储数据
        </span>
        {!loading && !error && (
          <span className="text-[10px] text-text-tertiary">
            共 {total} 条 · {formatBytes(storageBytes)}
          </span>
        )}
      </div>

      {/* 分类卡片网格;统计加载失败时数字不可信,整块换成错误说明 */}
      {loading ? (
        <div className="py-4 text-center text-[10px] text-text-tertiary">统计中…</div>
      ) : error ? (
        // <p> 与 className 同原错误分支,一个字不改;「重试」在 <p> 里面、紧跟文案,
        // 同一行居中、颜色继承本行 text-destructive(照 spotlight/LoadErrorRow 的写法)
        <p role="alert" className="py-2 text-center text-[10px] text-destructive">
          <span>统计加载失败:{error}</span>
          <button type="button" data-testid="stats-retry" className="ml-2 underline underline-offset-2" onClick={onRetry}>
            重试
          </button>
        </p>
      ) : (
        <div className="grid grid-cols-4 gap-1.5">
          <StatCard icon={Type} label="文字" count={byKind.text + byKind.rich} />
          <StatCard icon={ImageIcon} label="图片" count={byKind.image} />
          <StatCard icon={FileText} label="文件" count={byKind.file} />
          <StatCard icon={Layers} label="混合" count={byKind.mixed} />
          {/* 链接 + Markdown(写入时智能识别) */}
          <StatCard icon={Link2} label="链接" count={byKind.link} />
          <StatCard icon={FileCode} label="Markdown" count={byKind.markdown} />
        </div>
      )}

      {/* 清除历史按钮 */}
      <div className="mt-3">
        {/* 清除失败提示:面板内一行红字(底栏归 SettingsPanel 的保存提示) */}
        {clearError && (
          <p role="alert" className="mb-1.5 text-[10px] text-destructive">
            {clearError}
          </p>
        )}
        {!confirming ? (
          // 统计加载失败时也禁用:不知道还剩多少条,不让盲删
          <button
            onClick={() => {
              setClearError(null)
              setConfirming(true)
            }}
            disabled={loading || error !== null || total === 0}
            className="flex w-full items-center justify-center gap-1 rounded-card-small border border-divider py-1.5 text-[11px] text-destructive transition-colors duration-fast hover:bg-destructive/10 disabled:opacity-40"
          >
            <Trash2 className="h-3 w-3" aria-hidden />
            清除所有历史
          </button>
        ) : (
          <div className="flex gap-1.5">
            <button
              onClick={handleClear}
              disabled={clearing}
              className="flex-1 rounded-card-small bg-destructive py-1.5 text-[11px] text-destructive-foreground transition-opacity duration-fast disabled:opacity-50"
            >
              {clearing
                ? '清除中…'
                : pinned > 0
                  ? `确定清除?不可撤销(含 ${pinned} 条置顶)`
                  : '确定清除?不可撤销'}
            </button>
            <button
              onClick={() => setConfirming(false)}
              disabled={clearing}
              className="rounded-card-small border border-divider px-3 py-1.5 text-[11px] text-text-secondary transition-colors duration-fast hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
