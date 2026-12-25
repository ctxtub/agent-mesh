import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import Status from '../../components/Status.jsx'
import { statusOf } from '../../lib/status.js'
import { cooldownView } from '../../model/dispatch-model.js'

// Agent 状态胶囊：离线等异常照旧；在线但处于冷却时显示「冷却中 · 剩 N 分」或「部分模型冷却」，
// 与离线、限流同一套胶囊样式，悬停逐条看范围、原因与到期时间。cooldowns 字段缺失时等同无冷却。
export default function AgentStatus({ agent, now = Date.now(), size, touchDetails = false }) {
  const value = agent?.status
  const cd = statusOf('agent', value).tone === 'ok' ? cooldownView(agent, now) : null
  if (!cd) return <Status domain="agent" value={value} size={size} />
  const badge = <Status domain="cooldown" value={cd.scope} size={size} label={cd.label} title="" />
  const lines = (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {cd.tip.map((line) => (
        <li key={line} className="tabular-nums [overflow-wrap:anywhere]">
          {line}
        </li>
      ))}
    </ul>
  )
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={touchDetails ? 'cooldown-hover inline-flex' : 'inline-flex'}>{badge}</span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-[380px] px-3 py-2 text-left">
          {lines}
        </TooltipContent>
      </Tooltip>
      {touchDetails && (
        <details className="cooldown-touch">
          <summary className="inline-link">{badge}</summary>
          {lines}
        </details>
      )}
    </>
  )
}
