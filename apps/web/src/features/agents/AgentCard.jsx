import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import Avatar from '../../components/Avatar.jsx'
import Pending from '../../components/Pending.jsx'
import RowButton from '../../components/RowButton.jsx'
import { SURFACE } from '../../components/surface.js'
import Tag from '../../components/Tag.jsx'
import AgentStatus from './AgentStatus.jsx'
import { CALLER_LABEL, CALLER_TITLE } from './labels.js'
import QuotaView from './QuotaView.jsx'

// 整张卡片可点，选中时主色描边；data-agent 供深链定位。
// modelCount/skillCount/mcpCount：undefined 是还没回来，先占位；null 是没读到，写「—」
const FootNum = ({ value }) =>
  value === undefined ? <Pending className="inline-block h-3 w-4 align-[-1px]" /> : <b className="font-semibold text-foreground tabular-nums">{value ?? '—'}</b>
export default function AgentCard({ row, selected, modelCount, callerModels, skillCount, mcpCount, quotaState, now, onOpen }) {
  const key = `${row.node}/${row.agent}`
  const a = row.infoAgent
  const t24 = a?.tasks24h
  return (
    <RowButton
      aria-label={`${row.agent}@${row.node}`}
      data-agent={key}
      onClick={onOpen}
      className={cn(
        SURFACE,
        'group/card flex flex-col gap-3 px-5 py-4 transition-[box-shadow,border-color,transform] hover:-translate-y-px hover:bg-card hover:shadow-lift',
        selected && 'border-accent ring-3 ring-(--ring)',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Avatar agent={row.agent} node={row.node} />
        <b className="min-w-0 truncate text-ui-body font-semibold">{row.agent}</b>
        <span className="flex-1" />
        {row.caller ? <Tag title={CALLER_TITLE}>{CALLER_LABEL}</Tag> : a ? <AgentStatus agent={a} now={now} /> : null}
        <ChevronRight
          aria-hidden="true"
          className="-mr-1 size-icon-md flex-none text-muted-foreground transition-[color,translate] group-hover/card:translate-x-0.5 group-hover/card:text-accent"
        />
      </div>
      <QuotaView row={row} now={now} state={quotaState} />
      <div className="mt-auto flex flex-wrap gap-x-3 gap-y-1 border-t border-row-line pt-3 text-ui-caption whitespace-nowrap text-muted-foreground">
        {row.caller && <span>只发起任务</span>}
        {(!row.caller || callerModels) && (
          <span>
            模型 <FootNum value={modelCount} />
          </span>
        )}
        <span>
          技能 <FootNum value={skillCount} />
        </span>
        <span>
          MCP <FootNum value={mcpCount} />
        </span>
        {!row.caller && (
          <span>
            任务 <FootNum value={t24?.total ?? 0} />
            {t24?.failed ? <span className="text-bad"> · {t24.failed} 失败</span> : null}
          </span>
        )}
      </div>
    </RowButton>
  )
}
