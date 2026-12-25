import { cn } from '@/lib/utils'
import NodeRef from '../components/NodeRef.jsx'
import Pending from '../components/Pending.jsx'
import { useHealth } from '../lib/health.js'
import BrandMark from './BrandMark.jsx'
import LiveStatus from './LiveStatus.jsx'
import { navGroups } from './page-registry.js'

// 计数徽标：小号圆角数字；running 绿色软底，warn 橙色软底
function Count({ n, running, warn }) {
  return (
    <span
      className={cn(
        'ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-2xs font-medium tabular-nums',
        running
          ? 'bg-ok-bg text-ok ring-1 ring-ok-ring ring-inset'
          : warn
            ? 'bg-warn-bg text-warn ring-1 ring-warn-ring ring-inset'
            : 'bg-fill-strong text-muted-foreground',
      )}
    >
      {n}
    </span>
  )
}

// 任务：运行中的优先，否则写今天的任务数，都为 0 不显示；助理是等着决定的件数；MCP 有要处理的变橙色
function badgeOf(k, count) {
  if (count == null) return null
  if (k === 'assistant') return count > 0 ? <Count n={count} warn /> : null
  if (k === 'mcps') return <Count n={count.total} warn={count.warn} />
  if (k !== 'tasks') return <Count n={count} />
  if (count.running > 0) return <Count n={count.running} running />
  return count.total > 0 ? <Count n={count.total} /> : null
}

function NavLink({ page: { key: k, title: label, icon: Icon }, active, count, onNavigate }) {
  const on = k === active
  return (
    <a
      href={`#/${k}`}
      onClick={onNavigate}
      aria-current={on ? 'page' : undefined}
      className={cn(
        'nav-entry group flex h-9 items-center gap-2 rounded-lg px-3 text-ui-body text-foreground/70 no-underline transition-colors duration-150 hover:bg-fill hover:text-foreground hover:no-underline',
        on && 'bg-panel-raised font-medium text-brand shadow-control hover:bg-panel-raised hover:text-brand',
      )}
    >
      {Icon ? (
        <Icon
          aria-hidden="true"
          className={cn('size-4 shrink-0 transition-colors', on ? 'text-brand' : 'text-subtle group-hover:text-muted-foreground')}
          strokeWidth={on ? 2.2 : 1.8}
        />
      ) : null}
      <span className="truncate">{label}</span>
      {badgeOf(k, count)}
    </a>
  )
}

export default function Nav({ active, counts, local, ready, onNavigate, assistant }) {
  const up = useHealth()
  return (
    <aside id={onNavigate ? undefined : 'sidebar'}>
      <div className="mb-3 flex items-center gap-2 px-2 py-1.5">
        <BrandMark />
        <span className="text-ui-title font-semibold tracking-[-.01em] text-foreground">Agent Mesh</span>
      </div>
      <nav aria-label="主导航" className="flex flex-col">
        {navGroups({ assistant: assistant?.available }).map(([title, pages]) => (
          <div className="sidebar-group flex flex-col gap-0.5" key={title}>
            {title ? <span className="nav-title">{title}</span> : null}
            {pages.map((page) => (
              <NavLink
                key={page.key}
                page={page}
                active={active}
                count={page.key === 'assistant' ? assistant?.pendingCount || null : counts?.[page.key]}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        ))}
      </nav>
      <div className="mt-auto flex shrink-0 flex-col">
        <div className="sidebar-foot flex flex-col gap-1 rounded-xl bg-panel px-3 py-2 text-ui-caption shadow-control dark:bg-inset">
          <span className="flex items-center justify-between gap-2">
            {/* 守护连不上就取不到本机是哪台，仍要写「离线」；还没问到时先占位 */}
            {ready || up === false ? (
              <span className="min-w-0 font-medium text-foreground">
                <NodeRef node={local ?? '—'} size="md" />
              </span>
            ) : (
              <Pending className="h-6.5 w-18" />
            )}
            <LiveStatus up={up} refreshedAt={counts?.refreshedAt} />
          </span>
          <span className="text-muted-foreground tabular-nums">控制台 v{__MESH_PRODUCT_VERSION__}</span>
        </div>
      </div>
    </aside>
  )
}
