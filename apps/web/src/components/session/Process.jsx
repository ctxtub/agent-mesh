// 处理过程：一行折叠条加步骤明细（思考、说明、工具调用、计划、委派）。
// 输入是 transcript-model 归一后的轮次，不含宿主名判断与原始事件字段。
import {
  ArrowUpRight,
  Brain,
  ChevronRight,
  CircleX,
  Dot,
  FilePen,
  FileText,
  Globe,
  ListChecks,
  LoaderCircle,
  Search,
  Square,
  SquareCheck,
  SquareTerminal,
  Wrench,
} from 'lucide-react'
import { Children, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { cn } from '@/lib/utils'
import { fmtDuration } from '../../lib/format.js'
import { fmtTruncNotice, processFoldHint } from '../../model/transcript-model.js'
import AgentRef from '../AgentRef.jsx'
import Avatar from '../Avatar.jsx'
import Code from '../Code.jsx'
import FoldText from '../FoldText.jsx'
import Status from '../Status.jsx'
import Tag from '../Tag.jsx'
import FoldRow from './FoldRow.jsx'
import { OUTPUT, SUMMARY } from './styles.js'

// 工具动词与图标映射
const TOOL_VERBS = {
  command: '执行',
  read: '读取',
  edit: '修改',
  search: '搜索',
  fetch: '抓取',
  think: '思考',
  delegate: '委派',
  other: '调用',
}
const TOOL_ICONS = {
  command: SquareTerminal,
  read: FileText,
  edit: FilePen,
  search: Search,
  fetch: Globe,
  think: Brain,
  text: Dot,
  delegate: ArrowUpRight,
  other: Wrench,
}

// 步骤行左侧图标列：18px 定宽居中，与步骤正文 26px 缩进对齐
const StepIcon = ({ icon: Icon, className }) => (
  <span className="flex w-[18px] flex-none justify-center text-subtle">
    <Icon aria-hidden="true" className={cn('size-icon-sm', className)} />
  </span>
)

function StepShell({ className = '', header, children, collapsible = false }) {
  const Shell = collapsible ? 'details' : 'div'
  const Head = collapsible ? 'summary' : 'div'
  return (
    <Shell className={cn('block py-1 text-ui', className)}>
      <Head
        className={cn(
          'flex min-w-0 items-center gap-2 leading-6',
          collapsible && cn(SUMMARY, '-mx-1.5 rounded-md px-1.5 text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground'),
        )}
      >
        {header}
      </Head>
      {Children.toArray(children).length > 0 && <div className="ml-7 min-w-0 max-w-[calc(100%-var(--space-7))]">{children}</div>}
    </Shell>
  )
}

function NarrativeStep({ text, truncated }) {
  return (
    <StepShell
      header={
        <>
          <StepIcon icon={Dot} />
          <span className="flex-none font-medium text-muted-foreground">说明</span>
          {truncated && <Status domain="task" value="uncertain" label="已截断" />}
        </>
      }
    >
      <FoldText text={text} className="text-ui leading-relaxed whitespace-pre-wrap break-words text-muted-foreground" />
    </StepShell>
  )
}

function StepItem({ step, allConversations, currentTaskId }) {
  const [open, setOpen] = useState(false)

  // 子委派卡片展示
  if (step.kind === 'delegate') {
    const childConv = allConversations?.find((c) => {
      if (c.parentTaskId && c.parentTaskId === currentTaskId) {
        if (!step.delegate?.to || c.to.agent === step.delegate.to) return true
      }
      if (step.delegate?.to && c.to.agent === step.delegate.to) return true
      return false
    })

    const toAgent = childConv?.to?.agent || step.delegate?.to || ''
    const toNode = childConv?.to?.node || ''
    const title = childConv?.title || step.delegate?.text || step.arg || step.title
    const isClickable = Boolean(childConv?.key)
    const terminalLabel = step.title?.match(/ · (已中断|已取消)$/)?.[1]

    return (
      <StepShell
        header={
          <>
            <StepIcon icon={ArrowUpRight} />
            <span className="flex-none font-medium text-muted-foreground">委派</span>
          </>
        }
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: 保持委派卡片 div 结构与点击跳转 */}
        <div
          className={cn(
            'my-1 flex items-center gap-3 rounded-lg border border-line bg-card px-3 py-2 shadow-card select-none',
            isClickable && 'group/deleg cursor-pointer transition-[box-shadow,background-color] duration-150 hover:bg-hover hover:shadow-lift',
          )}
          onClick={() => {
            if (isClickable) {
              location.hash = `#/tasks/${encodeURIComponent(childConv.key)}`
            }
          }}
          role={isClickable ? 'link' : undefined}
          title={isClickable ? `跳转到子会话 ${childConv.key}` : title}
        >
          {toAgent ? <AgentRef node={toNode} agent={toAgent} size="md" /> : <Avatar size="sm" />}
          <div className="min-w-0 flex-1 text-ui">
            <div className="text-muted-foreground">{toAgent ? '委派给' : <b className="font-semibold text-foreground">委派（目标未知）</b>}</div>
            <div className="truncate text-ui-caption text-muted-foreground">{title}</div>
          </div>
          {terminalLabel ? (
            <Tag size="md">{terminalLabel}</Tag>
          ) : childConv ? (
            <Status domain="task" value={childConv.state} size="md" />
          ) : (
            <Tag size="md">委派</Tag>
          )}
          {isClickable && (
            <ChevronRight aria-hidden="true" className="size-4 flex-none text-subtle transition-transform duration-150 group-hover/deleg:translate-x-0.5" />
          )}
        </div>
      </StepShell>
    )
  }

  // 思考块（默认单行折叠，点击展开全文）
  if (step.type === 'reasoning') {
    const raw = String(step.text || '').trim()
    const firstLine =
      raw
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean) || ''
    const preview = firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine
    const summaryText = preview ? `思考 · ${preview}` : '思考'

    return (
      <StepShell
        collapsible
        header={
          <>
            <StepIcon icon={Brain} />
            <span className="min-w-0 flex-1 truncate italic">{summaryText}</span>
            {step.durationMs ? <span className="flex-none text-ui-caption text-subtle tabular-nums">{fmtDuration(step.durationMs)}</span> : null}
          </>
        }
      >
        <div className={OUTPUT}>{raw}</div>
      </StepShell>
    )
  }

  // 助手叙述
  if (step.type === 'text') {
    return <NarrativeStep text={step.text} truncated={step.truncated} />
  }

  // 计划清单
  if (step.type === 'plan') {
    return (
      <StepShell
        className="my-1 py-2"
        header={
          <span className="flex items-center gap-2 text-ui-caption font-semibold text-muted-foreground">
            <StepIcon icon={ListChecks} />
            任务计划
          </span>
        }
      >
        <div className="mt-1 flex flex-col gap-1.5">
          {step.entries?.map((e, idx) => {
            const isDone = e.status === 'completed' || e.status === 'done'
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 计划条目无稳定唯一 ID
              <div key={idx} className={cn('flex items-start gap-2 text-ui text-foreground', isDone && 'text-muted-foreground line-through')}>
                {isDone ? (
                  <SquareCheck aria-hidden="true" className="mt-0.5 size-icon-sm flex-none text-ok-dot" />
                ) : (
                  <Square aria-hidden="true" className="mt-0.5 size-icon-sm flex-none text-subtle" />
                )}
                <span className="min-w-0">{e.content}</span>
              </div>
            )
          })}
        </div>
      </StepShell>
    )
  }

  // 错误
  if (step.type === 'error') {
    return (
      <StepShell
        header={
          <>
            <StepIcon icon={CircleX} className="text-bad-dot" />
            <span className="flex-none font-medium text-bad">错误</span>
            {step.truncated && <Status domain="task" value="uncertain" label="已截断" />}
          </>
        }
      >
        <div className={OUTPUT}>{`${step.code ? `${step.code}: ` : ''}${step.message || ''}`}</div>
      </StepShell>
    )
  }

  // 常规工具步骤
  const isFailed = step.status === 'failed'
  const isRunning = step.status === 'running'
  const verb = isFailed ? '失败' : TOOL_VERBS[step.kind] || '调用'
  const icon = TOOL_ICONS[step.kind] || Wrench
  const hasOutput = step.output != null && step.output !== ''
  const hasChanges = Array.isArray(step.changes) && step.changes.length > 0
  const isExpandable = hasOutput || hasChanges

  return (
    <StepShell
      header={
        <>
          {isRunning ? (
            <span className="flex w-[18px] flex-none justify-center">
              <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-brand" />
            </span>
          ) : (
            <StepIcon icon={icon} className={isFailed ? 'text-bad-dot' : undefined} />
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-mx-1.5 min-w-0 flex-1 justify-start gap-2 px-1.5 text-ui font-normal hover:bg-hover disabled:pointer-events-auto disabled:cursor-default disabled:opacity-100 disabled:hover:bg-transparent dark:hover:bg-hover"
            disabled={!isExpandable}
            onClick={() => setOpen((v) => !v)}
            aria-expanded={isExpandable ? open : undefined}
          >
            <span className={cn('flex-none font-medium text-muted-foreground', isFailed && 'text-bad', isRunning && 'text-accent-ink')}>{verb}</span>
            <span className="min-w-0 flex-1 truncate text-left font-mono text-ui-caption text-foreground" title={step.arg || step.title}>
              {step.arg || step.title}
            </span>
            {step.status === 'unknown' && <Status domain="task" value="uncertain" label="结果未确认" />}
            {step.truncated && <Status domain="task" value="uncertain" label="已截断" />}
            {step.durationMs ? <span className="flex-none text-ui-caption text-subtle tabular-nums">{fmtDuration(step.durationMs)}</span> : null}
          </Button>
        </>
      }
    >
      {open && hasChanges && (
        <div className="mt-1.5 flex flex-col gap-2">
          {step.changes.map((c, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 同一工具步骤内文件变更顺序固定
            <div key={i} className="min-w-0">
              <Code>{c.path}</Code>
              {c.diff && <div className={OUTPUT}>{c.diff}</div>}
            </div>
          ))}
        </div>
      )}
      {open && hasOutput && <div className={OUTPUT}>{step.output}</div>}
    </StepShell>
  )
}

const SHOWN_STEPS = 30
const STAT_LABELS = [
  ['commands', '命令'],
  ['reads', '读取'],
  ['edits', '修改'],
  ['searches', '搜索'],
  ['delegations', '委派'],
  ['fetches', '抓取'],
  ['others', '其他'],
]

/** 按需读取的过程先给步数 total，展开后再给 turn；读取中和读取失败由 loading、error 说明。 */
export default function ProcessFold({
  turn,
  total,
  isRunning = false,
  openWhileRunning = false,
  onOpenChange,
  loading = false,
  error = '',
  allConversations,
  currentTaskId,
  answered = false,
  truncated = false,
  eventCount = 0,
  loaded = false,
  failed = false,
}) {
  const [open, setOpen] = useState(isRunning && openWhileRunning)
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [showAll, setShowAll] = useState(false)
  useEffect(() => {
    if (openWhileRunning) setOpen(isRunning)
  }, [isRunning, openWhileRunning])

  const steps = turn?.steps ?? []
  if (!steps.length && !total) {
    const hint = processFoldHint({ turn, answered, running: isRunning, truncated, eventCount, loaded, failed })
    return hint ? <div className={cn('px-1 text-ui-caption text-muted-foreground', hint.warn && 'text-warn')}>{hint.text}</div> : null
  }

  const stats = turn?.stats ?? {}
  const failedSteps = steps.filter((s) => s.type === 'error' || s.status === 'failed')
  const filteredSteps = errorsOnly && failedSteps.length ? failedSteps : steps
  const visibleSteps = showAll ? filteredSteps : filteredSteps.slice(-SHOWN_STEPS)
  const current = isRunning ? steps.findLast((s) => s.type === 'tool' && s.status === 'running') : null
  const toggle = () => {
    onOpenChange?.(!open)
    setOpen(!open)
  }

  return (
    <FoldRow
      open={open}
      onToggle={toggle}
      icon={
        isRunning ? (
          <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-brand" />
        ) : (
          <ListChecks aria-hidden="true" className="size-icon-sm" />
        )
      }
      title={
        isRunning
          ? `正在${current ? (TOOL_VERBS[current.kind] ?? '执行') : '处理'}`
          : `${turn?.reason === 'TASK_STATE_FAILED' ? '执行中断' : '已处理'} ${steps.length || total} 步`
      }
      summary={current?.arg || current?.title}
      aside={
        <>
          {stats.failed > 0 && <Status domain="task" value="failed" label={`${stats.failed} 步失败`} />}
          {truncated && <Status domain="task" value="uncertain" label={fmtTruncNotice(eventCount || steps.length)} />}
          <span className="hidden shrink-0 gap-1 sm:inline-flex">
            {STAT_LABELS.filter(([key]) => stats[key] > 0).map(([key, label]) => (
              <Tag key={key}>{`${label} ${stats[key]}`}</Tag>
            ))}
          </span>
        </>
      }
    >
      {steps.length === 0 ? (
        <div className="py-1 text-ui-caption text-muted-foreground">{error || (loading ? '正在加载' : '过程已不在')}</div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 empty:hidden">
            {failedSteps.length > 0 && (
              // biome-ignore lint/a11y/noLabelWithoutControl: Radix Checkbox 渲染为 button，label 包裹即关联
              <label className="flex cursor-pointer items-center gap-2 py-1.5 text-ui-caption text-muted-foreground select-none">
                <Checkbox
                  checked={errorsOnly}
                  onCheckedChange={(checked) => {
                    setErrorsOnly(checked === true)
                    setShowAll(false)
                  }}
                />
                只看出错的
              </label>
            )}
            {!showAll && filteredSteps.length > SHOWN_STEPS && (
              <Button type="button" variant="link" size="xs" className="ml-auto h-7 px-0 text-ui" onClick={() => setShowAll(true)}>
                还有 {filteredSteps.length - SHOWN_STEPS} 步 · 显示全部
              </Button>
            )}
          </div>
          {visibleSteps.map((s, idx) => (
            <StepItem key={s.id ? `${s.type}:${s.id}` : idx} step={s} allConversations={allConversations} currentTaskId={currentTaskId} />
          ))}
        </>
      )}
    </FoldRow>
  )
}
