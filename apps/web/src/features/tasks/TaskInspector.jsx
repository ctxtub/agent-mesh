// 任务详情侧栏：状态和时间、谁派给谁、派出的子任务、编号。
import { CloseIcon } from '@/components/icons/Navigation.jsx'
import { Button } from '@/components/ui/button'
import AgentRef from '../../components/AgentRef.jsx'
import { CopyValue, HeadRow, ItemRow, PropRow, Section } from '../../components/DetailKit.jsx'
import ModelName from '../../components/ModelName.jsx'
import Status from '../../components/Status.jsx'
import TaskSource from '../../components/TaskSource.jsx'
import { refShortName } from '../../lib/api.js'
import { fmtId, fmtShort, fmtSpan } from '../../lib/format.js'
import { statusOf } from '../../lib/status.js'

const hrefOf = (key) => `#/tasks/${encodeURIComponent(key)}`

export default function TaskInspector({ session, onClose }) {
  const { from, to, state, model, duration, parent, childDelegations, fullId, startedAt, endedAt } = session
  return (
    <aside className="absolute inset-y-0 right-0 z-(--z-dropdown) flex w-(--inspector-w) max-w-full flex-none animate-in flex-col border-l border-line bg-canvas shadow-lift duration-200 slide-in-from-right max-md:w-full max-md:border-l-0">
      <div className="flex flex-none items-center justify-between pt-3 pr-3 pl-5">
        <h2 className="m-0 text-ui-title font-semibold text-foreground">任务详情</h2>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="nav-control text-muted-foreground hover:text-foreground"
          onClick={onClose}
          title="关闭详情"
          aria-label="关闭详情"
        >
          <CloseIcon />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-6">
        <Section className="pt-3">
          <HeadRow meta={duration}>
            <Status domain="task" value={state} title="" />
          </HeadRow>
          <PropRow label="时间" value={fmtSpan(startedAt, endedAt)} />
          <PropRow label="模型" value={model ? <ModelName model={model} tag /> : null} />
        </Section>
        <Section title="发起和执行">
          <PropRow label="发起" value={<TaskSource from={from} display="short" />} />
          <PropRow label="执行" value={<AgentRef node={to.node} agent={to.agent} />} />
          <PropRow label="上级任务" value={parent?.title} href={parent ? hrefOf(parent.key) : undefined} />
        </Section>
        {childDelegations.length > 0 ? (
          <Section title="派出的子任务" count={childDelegations.length}>
            {childDelegations.map((c) => {
              const { tone, label } = statusOf('task', c.state)
              return (
                <ItemRow
                  key={c.key}
                  href={hrefOf(c.key)}
                  tone={tone}
                  title={c.title}
                  summary={`${label} · ${refShortName(c.to.node, c.to.agent)}`}
                  meta={fmtShort(c.updated)}
                />
              )
            })}
          </Section>
        ) : null}
        <Section>
          <PropRow label="任务编号" value={fullId ? <CopyValue text={fullId}>{fmtId(fullId)}</CopyValue> : null} />
        </Section>
      </div>
    </aside>
  )
}
