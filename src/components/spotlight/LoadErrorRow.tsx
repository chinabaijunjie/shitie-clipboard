/**
 * 列表加载失败行 — 红字错误信息 + 行内「重试」按钮。
 *
 * 管什么:主列表第 0 页加载失败时的占位展示与重试入口;文案与重试回调经 props 注入。
 * 为什么单独放:纯展示无状态,错误行样式 / 文案改动不碰容器编排(照 PanelFooter 的拆分口径)。
 */
interface LoadErrorRowProps {
  /** 失败原因(toErrorMessage 的产出,原样展示) */
  message: string
  /** 点「重试」:由容器接到 hook 的 retry(重拉第 0 页) */
  onRetry: () => void
}

export function LoadErrorRow({ message, onRetry }: LoadErrorRowProps) {
  return (
    // 错误行是居中红字;样式是用户可见的契约,改动须同步 LoadErrorRow.test.tsx 的字面量断言
    // role="alert":读屏软件主动播报「加载失败」(与 StorageStatsPanel 的统计错误行同口径)
    <p role="alert" className="py-8 text-center text-xs text-destructive">
      <span>加载失败:{message}</span>
      {/* 重试与红字同一行、随行居中;颜色继承本行 <p> 的 text-destructive */}
      <button type="button" data-testid="list-retry" className="ml-2 underline underline-offset-2" onClick={onRetry}>
        重试
      </button>
    </p>
  )
}
