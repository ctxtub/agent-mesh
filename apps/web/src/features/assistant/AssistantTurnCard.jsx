// 后台轮次的折叠卡：一行图标、来源、首条标题和时间；展开列条目标题和摘要、没有开口的原因，以及这一轮的处理过程。
import { CircleHelp, Clock, ListChecks, Phone, Radar } from 'lucide-react'
import { useState } from 'react'
import FoldRow from '../../components/session/FoldRow.jsx'
import { fmtShort } from '../../lib/format.js'
import AssistantProcess from './AssistantProcess.jsx'

const ICONS = { 巡查: Radar, 定时任务: Clock, 任务进展: ListChecks, 通话记录: Phone, 等你决定: CircleHelp }

export default function AssistantTurnCard({ id, card, at, steps }) {
  const [open, setOpen] = useState(false)
  if (!card) return null
  const Icon = ICONS[card.title] ?? ListChecks
  const timeText = fmtShort(at, at)
  const titles = card.items.map((item) => item.title || item.text).filter(Boolean)
  return (
    <FoldRow
      icon={<Icon aria-hidden="true" className="size-icon-sm" />}
      title={card.title}
      summary={titles.length > 1 ? `${titles[0]} 等 ${titles.length} 项` : (titles[0] ?? card.reason)}
      aside={timeText ? <time className="shrink-0 text-ui-caption text-subtle tabular-nums">{timeText}</time> : null}
      open={open}
      onToggle={card.items.length > 0 || card.reason || steps ? () => setOpen((v) => !v) : undefined}
    >
      <div className="flex flex-col gap-2">
        {card.items.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-2 p-0 text-ui leading-relaxed">
            {card.items.map((item, idx) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 历史卡片的条目不会变动，同一任务可能出现多次
              <li key={`${item.workId ?? ''}-${idx}`} className="flex flex-col gap-0.5">
                {item.title ? <div className="break-words font-medium text-foreground">{item.title}</div> : null}
                {item.text && item.text !== item.title ? <div className="whitespace-pre-wrap break-words text-muted-foreground">{item.text}</div> : null}
              </li>
            ))}
          </ul>
        ) : null}
        {card.reason ? <div className="break-words text-ui leading-relaxed text-muted-foreground">{card.reason}</div> : null}
        {steps ? <AssistantProcess id={id} steps={steps} /> : null}
      </div>
    </FoldRow>
  )
}
