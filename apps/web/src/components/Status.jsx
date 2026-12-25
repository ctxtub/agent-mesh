import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { statusEmpty, statusOf } from '../lib/status.js'

// 状态胶囊：软底 + 实色圆点 + 深色字 + 同色极细内描边，五态色取自 --x/--x-bg/--x-dot/--x-ring 令牌。
// 空值只渲染次要色「—」，不画带圆点徽章（调用方给 label 时照显 label 文本，仍无徽章）；status 类保留给上下文选择器。
const DOT = { ok: 'bg-ok-dot', run: 'bg-run-dot', warn: 'bg-warn-dot', bad: 'bg-bad-dot', na: 'bg-na-dot' }
const RING = { ok: 'ring-ok-ring', run: 'ring-run-ring', warn: 'ring-warn-ring', bad: 'ring-bad-ring', na: 'ring-na-ring' }

// 状态通常由 domain 和 value 查 lib/status.js 得出；自带文案的状态（如「22:15 复查」）直接给 tone 和 label。
// title 缺省为原始值；外层另有悬停说明时传 '' 关掉原生提示
export default function Status({ domain, value, tone, label, title, size = 'sm' }) {
  if (!tone && statusEmpty(value)) return <span className="muted-note">{label ?? '—'}</span>
  const status = tone ? { tone, label, raw: '' } : statusOf(domain, value)
  return (
    <Badge
      variant={status.tone}
      size={size}
      className={cn('status gap-1.5 pr-2 pl-1.5 ring-1 ring-inset', RING[status.tone])}
      title={title ?? String(status.raw ?? '')}
    >
      <i aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', DOT[status.tone] ?? 'bg-current')} />
      {label ?? status.label}
    </Badge>
  )
}
