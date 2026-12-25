// 任务会话（#/tasks 右栏）。数据来自 useTaskSession，会话组件与助理对话共用。
// 顶栏（标题、来源到目标、状态、模型）、消息流、详情侧栏和底部状态条。
import { ArrowRight, ChevronRight, CirclePause, CircleX, Info, LoaderCircle, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import AgentRef from '../../components/AgentRef.jsx'
import CopyBtn from '../../components/CopyBtn.jsx'
import { BlockRow, CodeBlock, PropRow, Rows } from '../../components/DetailKit.jsx'
import FoldText from '../../components/FoldText.jsx'
import MarkdownView from '../../components/MarkdownView.jsx'
import ModelName from '../../components/ModelName.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Status from '../../components/Status.jsx'
import { Notice, Reply, UserMessage, Working } from '../../components/session/Message.jsx'
import ProcessFold from '../../components/session/Process.jsx'
import { PRE, SUMMARY } from '../../components/session/styles.js'
import Tag from '../../components/Tag.jsx'
import TaskSource from '../../components/TaskSource.jsx'
import { agentRefParts } from '../../lib/api.js'
import { fmtShort, fmtSpan } from '../../lib/format.js'
import { schedulerView } from '../../model/dispatch-model.js'
import { modelIdName } from '../../model/model-catalog.js'
import { approvalView, replyText } from '../../model/transcript-model.js'
import TaskInspector from './TaskInspector.jsx'
import { useTaskRecord, useTaskSession } from './useTaskSession.js'

// 调度块：任务由 to=auto 委派时，说明智能调度选了谁、依据是什么（数据来自委派 envelope 的 schedulerDecision）
function SchedulerCard({ decision }) {
  const v = schedulerView(decision)
  if (!v) return null
  const { node, agent } = agentRefParts(v.target)
  return (
    <div className="mb-6 rounded-xl bg-panel-soft px-4 py-3 text-ui ring-1 ring-row-line ring-inset">
      <div className="mb-2 flex items-center gap-2 font-semibold text-foreground">
        调度
        <Tag>{v.label}</Tag>
      </div>
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1 text-foreground">
        目标为 auto，由智能调度选中 <AgentRef size="md" node={node} agent={agent} />
        ，模型 <ModelName model={v.model && modelIdName(v.model)} effort={v.effort} tag />
      </div>
      {v.reason && <div className="mt-2 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{v.reason}</div>}
    </div>
  )
}

function TextFold({ label, text }) {
  if (!text) return null
  return (
    <details className="group/text mt-2 text-ui-caption">
      <summary className={cn(SUMMARY, 'inline-flex items-center gap-1 rounded-md font-medium text-muted-foreground hover:text-foreground')}>
        <ChevronRight aria-hidden="true" className="size-icon-sm transition-transform duration-150 group-open/text:rotate-90" />
        {label}
      </summary>
      <pre className={cn(PRE, 'text-muted-foreground')}>{text}</pre>
    </details>
  )
}

const isLong = (value) => value.length > 60 || value.includes('\n')

/** 宿主在等批准：命令和参数都写全，看清了才好决定。 */
function Approval({ agent, approval }) {
  const { tool, about, command, params, expiresAt } = approvalView(approval)
  return (
    <Notice tone="approve" icon={ShieldAlert} iconClass="text-warn-dot" title={`${agent} 需要批准后才能继续`}>
      <Rows>
        <PropRow label="工具" value={tool} />
        <PropRow label="要做什么" value={about} />
        {command ? <CodeBlock text={command} /> : null}
        {params.map(([name, value]) =>
          isLong(value) ? (
            <BlockRow key={name} label={name}>
              <FoldText text={value} className="font-mono text-ui-caption break-words whitespace-pre-wrap" />
            </BlockRow>
          ) : (
            <PropRow key={name} label={name} value={value} />
          ),
        )}
        <PropRow label="答复截止" value={fmtSpan(expiresAt)} />
      </Rows>
    </Notice>
  )
}

// 一次续接里多出来的轮次：各自一段过程和回复。
function ExtraTurn({ turn, process }) {
  const failed = /FAILED|REJECTED/i.test(turn.reason || '')
  const canceled = /CANCELED|CANCELLED/i.test(turn.reason || '')
  const answered = Boolean(turn.finalText) && !failed && !canceled
  return (
    <>
      <ProcessFold turn={turn} answered={answered} {...process} />
      {answered && <Reply text={replyText(turn.finalText)} truncated={turn.finalTruncated} />}
      {failed && <Notice tone="bad" title="任务失败" />}
      {canceled && <Notice tone="na" title="已取消" />}
    </>
  )
}

function AgentMessage({ msg, last, session, allConversations }) {
  const { to, state, transcript, judgement } = session
  const working = state === 'working'
  const process = { openWhileRunning: true, allConversations, currentTaskId: session.id, loaded: transcript.loaded, eventCount: transcript.eventCount }
  const answer = replyText(msg.answer)
  const hasReply = Boolean(answer) || msg.extraTurns?.some((turn) => turn.finalText)
  return (
    <div className="mt-3 flex min-w-0 flex-col gap-3">
      <ProcessFold
        turn={msg.turn}
        {...process}
        isRunning={working && last}
        answered={Boolean(answer)}
        truncated={transcript.truncated && last}
        failed={transcript.failed}
      />
      {answer ? (
        <Reply text={answer} truncated={msg.answerTruncated} />
      ) : state === 'completed' && transcript.ready && !hasReply ? (
        <div className="px-1 text-ui text-muted-foreground">执行方未返回正文</div>
      ) : null}
      {msg.extraTurns?.map((turn, i) => (
        <ExtraTurn key={turn.n ?? i} turn={turn} process={{ ...process, isRunning: working && !turn.reason }} />
      ))}
      {working && !answer && <Working>{to.agent} 正在工作…</Working>}
      {msg.ask && (
        <Notice tone="warn" icon={CirclePause} title={`${to.agent} 需要你的回复后才能继续`}>
          <div className="break-words text-foreground">
            <MarkdownView text={msg.ask} />
          </div>
        </Notice>
      )}
      {msg.approval && <Approval agent={to.agent} approval={msg.approval} />}
      {msg.error && !msg.canceled && (
        <Notice tone="bad" icon={CircleX} title="任务失败">
          <div className="text-ui break-words text-foreground">{msg.error.message || '宿主未给出错误原因'}</div>
          {judgement && <div className="mt-2 text-ui break-words text-muted-foreground tabular-nums">{judgement}</div>}
          <TextFold label="完整失败说明" text={msg.partial} />
        </Notice>
      )}
      {msg.canceled && (
        <Notice tone="na" title="已取消">
          {msg.error?.message && <div className="text-ui break-words">{msg.error.message}</div>}
          <TextFold label="中断前的输出" text={msg.partial} />
        </Notice>
      )}
      <div className="-mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-ui-caption text-subtle tabular-nums [&>span]:whitespace-nowrap">
        {session.updated && <span>{fmtShort(session.updated)}</span>}
        {session.model && <ModelName model={session.model} />}
        {session.duration && <span>耗时 {session.duration}</span>}
        {answer && <CopyBtn text={answer} label="复制回答" />}
      </div>
    </div>
  )
}

// 顶栏：标题 + 来源→目标·状态·模型·耗时 + 详情按钮
function SessionHeader({ title, from, to, state, model, duration, inspecting, onInspect }) {
  return (
    <div className="flex min-w-0 flex-none items-center gap-3 border-b border-row-line px-4 py-3 max-md:py-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="session-title truncate text-ui-title leading-5 font-semibold tracking-[-.005em] text-foreground" title={title}>
          {title}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-ui-caption text-muted-foreground">
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
            <TaskSource from={from} display="short" />
            <ArrowRight aria-hidden="true" className="size-3 flex-none text-subtle" />
            <AgentRef node={to.node} agent={to.agent} />
          </span>
          {state && <Status domain="task" value={state} />}
          {model && <ModelName model={model} tag />}
          {duration && <span className="whitespace-nowrap tabular-nums">耗时 {duration}</span>}
        </div>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={cn(
          'flex-none gap-1.5 border-line bg-card text-ui font-medium text-muted-foreground shadow-none hover:text-foreground dark:border-line dark:bg-transparent',
          inspecting &&
            'border-transparent bg-brand-soft text-accent-ink ring-1 ring-brand/30 ring-inset hover:bg-brand-soft hover:text-accent-ink dark:bg-brand-soft dark:hover:bg-brand-soft',
        )}
        disabled={!onInspect}
        onClick={onInspect}
        title="切换详情抽屉"
        aria-expanded={inspecting}
      >
        <Info aria-hidden="true" />
        详情
      </Button>
    </div>
  )
}

export default function TaskSession({ mesh, kind, id, conversation, allConversations }) {
  const { resolved, error } = useTaskRecord({ mesh, kind, id })
  const taskMesh = resolved?.meshes.find((x) => x.ok)
  if (taskMesh) return <TaskSessionBody resolved={resolved} taskMesh={taskMesh} conversation={conversation} allConversations={allConversations} />
  // 记录还没到：列表里已经有的标题、双方和状态先显示
  const { title, from, to, state, model } = conversation ?? {}
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-panel">
      {conversation ? <SessionHeader title={title} from={from} to={to} state={state} model={model && modelIdName(model)} inspecting={false} /> : null}
      {error || resolved ? <div className="notice error m-4">{error || resolved.meshes[0]?.error || '任务不存在'}</div> : <PageLoading inline />}
    </div>
  )
}

function TaskSessionBody(source) {
  const session = useTaskSession(source)
  const { title, from, to, state, model, duration, messages } = session
  const { allConversations } = source
  // 抽屉开合状态（深链支持 ?inspect=1）
  const [inspectOpen, setInspectOpen] = useState(() => typeof window !== 'undefined' && window.location.hash.includes('inspect=1'))
  const needsMe = state === 'input-required' || state === 'auth-required'

  useEffect(() => {
    const onShortcut = (e) => {
      if (e.detail === 'inspector') setInspectOpen((v) => !v)
      if (e.detail === 'escape') setInspectOpen(false)
    }
    window.addEventListener('console-shortcut', onShortcut)
    return () => window.removeEventListener('console-shortcut', onShortcut)
  }, [])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-panel">
      <SessionHeader
        title={title}
        from={from}
        to={to}
        state={state}
        model={model}
        duration={duration}
        inspecting={inspectOpen}
        onInspect={() => setInspectOpen((v) => !v)}
      />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="min-w-0 flex-1 overflow-y-auto scroll-smooth max-md:overflow-x-hidden">
            <div className="mx-auto flex w-full max-w-[960px] flex-col px-4 pt-4 pb-6 max-md:pt-3 max-md:pb-4">
              <SchedulerCard decision={session.schedulerDecision} />
              {messages.map((msg, idx) =>
                msg.role === 'caller' ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 消息流按轮次顺序渲染
                  <div key={idx} className={idx === 0 ? undefined : 'mt-6'}>
                    <UserMessage document text={msg.text} meta={msg.ts ? <time>{fmtShort(msg.ts)}</time> : null} />
                  </div>
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 消息流按轮次顺序渲染
                  <AgentMessage key={idx} msg={msg} last={idx === messages.length - 1} session={session} allConversations={allConversations} />
                ),
              )}
            </div>
          </div>

          {/* 底部状态条（空闲时不显示） */}
          {state === 'working' ? (
            <div className="flex flex-none items-center justify-center gap-2 border-t border-row-line bg-panel-soft px-4 py-2 text-ui-caption text-muted-foreground">
              <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-brand" />
              <span>{to.agent} 正在执行</span>
            </div>
          ) : needsMe ? (
            <div className="flex flex-none items-center justify-center gap-2 border-t border-row-line bg-warn-bg px-4 py-2 text-ui-caption text-warn">
              <CirclePause aria-hidden="true" className="size-icon-sm" />
              <span>需要发起方回复或审批</span>
            </div>
          ) : null}
        </div>
        {inspectOpen && <TaskInspector session={session} onClose={() => setInspectOpen(false)} />}
      </div>
    </div>
  )
}
