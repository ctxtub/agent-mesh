// 会话里的一行折叠条：图标、标题、摘要和右侧小字，展开后显示内容。处理过程和后台轮次共用。
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import RowButton from '../RowButton.jsx'

const HEAD = 'flex min-h-9 w-full min-w-0 items-center gap-2 px-3 text-left text-ui text-muted-foreground'

export default function FoldRow({ icon, title, summary, aside, open = false, onToggle, children }) {
  const head = (
    <>
      <span className="flex shrink-0 text-subtle">{icon}</span>
      <span className="shrink-0 font-medium tabular-nums">{title}</span>
      <span className="min-w-0 flex-1 truncate text-subtle">{open ? '' : summary}</span>
      {aside}
    </>
  )
  return (
    <section className="w-full rounded-lg border border-line bg-inset">
      {onToggle ? (
        <RowButton aria-expanded={open} onClick={onToggle} className={cn('session-fold rounded-lg', HEAD)}>
          {head}
          <ChevronDown aria-hidden="true" className={cn('size-icon-sm shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180')} />
        </RowButton>
      ) : (
        <div className={HEAD}>{head}</div>
      )}
      {open && children ? <div className="border-t border-row-line px-3 py-2">{children}</div> : null}
    </section>
  )
}
