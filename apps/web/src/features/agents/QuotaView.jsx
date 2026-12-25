import { Fragment } from 'react'
import { cn } from '@/lib/utils'
import Pending from '../../components/Pending.jsx'
import { fmtCount } from '../../lib/format.js'
import { statusOf } from '../../lib/status.js'
import { quotaView } from '../../model/overview-model.js'

/** state 是额度这段数据到了没有，见 model/overview-model.js 的 sectionState。 */
export default function QuotaView({ row, now, state }) {
  const box = 'flex min-h-11 flex-col justify-center gap-2'
  if (state !== 'ready')
    return (
      <div className={box}>
        {state === 'pending' ? (
          <>
            <Pending className="h-3.5 w-36" />
            <Pending className="h-3 w-24" />
          </>
        ) : (
          <span className="text-ui-caption text-muted-foreground">—</span>
        )}
      </div>
    )
  const s = quotaView(row, now)
  // 结论行统一为一句话（与正文同字号），只有关键数值加粗并按色阶着色
  const line = 'text-ui leading-snug'
  if (s.kind === 'matrix') {
    const { bottleneck, columns, rows } = s
    const reset = bottleneck.resetText
    const tracks = `minmax(0, 1fr) repeat(${columns.length}, minmax(0, var(--quota-column-width)))`
    return (
      <div className="max-w-[420px] space-y-1.5">
        <div className={line}>
          {s.stale && '上次有效值 · '}
          {bottleneck.label}剩余{' '}
          <b className="quota-ink font-semibold tabular-nums" data-level={bottleneck.level}>
            {bottleneck.percent}%
          </b>
          {reset && reset !== '—' && (reset === '已过期' ? '，已过期' : `，${reset}重置`)}
        </div>
        <div className="overflow-x-auto">
          <div className="quota-matrix grid items-center gap-1 text-ui-caption" style={{ gridTemplateColumns: tracks }}>
            <span />
            {columns.map(({ window, label }) => (
              <span key={window} className="truncate text-center text-muted-foreground max-md:whitespace-normal max-md:[overflow-wrap:anywhere]" title={label}>
                {label}
              </span>
            ))}
            {rows.map(({ category, name, title, cells }) => (
              <Fragment key={category === null ? 'uncategorized' : `category:${category}`}>
                <span className="truncate text-muted-foreground max-md:whitespace-normal max-md:[overflow-wrap:anywhere]" title={title}>
                  {name}
                </span>
                {cells.map((cell, index) => (
                  <span
                    key={columns[index].window}
                    className="quota-cell quota-ink"
                    data-level={cell?.level}
                    data-bottleneck={cell?.bottleneck || undefined}
                    title={cell?.title}
                  >
                    {cell?.percent ?? '—'}
                  </span>
                ))}
              </Fragment>
            ))}
          </div>
        </div>
      </div>
    )
  }
  if (s.kind === 'credits') {
    return (
      <div className={box}>
        <div className={line}>
          {s.stale && '上次有效值 · '}积分余额 <b className="font-semibold tabular-nums">{fmtCount(s.balance)}</b>
          {s.plan ? `（${s.plan}）` : ''}
        </div>
        <div className="text-ui-caption text-muted-foreground tabular-nums">
          {s.packageCount} 个积分包{s.nearest ? ` · 最近到期 ${s.nearest.date}（${fmtCount(s.nearest.amount)}）` : ''}
        </div>
      </div>
    )
  }
  if (s.kind === 'status') {
    const status = statusOf('quota', s.value)
    const tones = { ok: 'text-ok', run: 'text-run', warn: 'text-warn', bad: 'text-bad', na: 'text-muted-foreground' }
    return (
      <div className={box}>
        <div className={cn(line, 'font-semibold', tones[status.tone])}>{status.label}</div>
      </div>
    )
  }
  return (
    <div className={box}>
      <div className={cn(line, 'text-muted-foreground')}>{s.kind === 'expired' ? '额度窗口已过期' : '无额度信息'}</div>
    </div>
  )
}
