// 助理「派发任务」面板（#/assistant/tasks[/<任务>]）：
// 列表按右上角筛选分「进行中（含等你决定）/ 已完成 / 已失败 / 已取消」，默认全列，已结束的由服务端筛选、分页并给出数量。
// 详情依次是决策卡、摘要（状态、用时、执行过程）、结论或失败原因、进展、任务内容，底部是「停止任务」。
// 没有对应任务的待决策（孤立决策，#/assistant/tasks/action/<决策>）在详情里只显示决策卡。
// 数据只读（assistant.view），只保留两种写操作：回答决策卡、停止任务。
import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import AgentRef from '../../components/AgentRef.jsx'
import { HeadRow, PropRow, Section, TextBlock, Timeline } from '../../components/DetailKit.jsx'
import Pager from '../../components/Pager.jsx'
import Status from '../../components/Status.jsx'
import { useNow } from '../../hooks/useTimers.js'
import AssistantActionCard from './AssistantActionCard.jsx'
import { DetailPage, MissingPage, PanelEmpty, PanelError, PanelLayers, PanelLoading } from './AssistantKit.jsx'
import { PendingItem, WorkItem } from './AssistantWorkItems.jsx'
import { stopAssistantWork } from './assistant-api.js'
import { DONE_PAGE_SIZE, pendingBoardEntries, runningBoardWorks, workExecutor, workMeta, workSpan, workSteps, workTaskHref } from './assistant-model.js'
import { useAssistantDone } from './useAssistantDone.js'

const ANSWERED = { label: '已提交，等助理继续', tone: 'run' }
const RESULT_TITLES = { failed: '失败原因', unknown: '当前情况' }

function WorkDetail({ entry, now, answered, deciding, onAnswered, refresh }) {
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState('')
  const { work, action } = entry
  const card = action && !answered.has(action.id) ? action : null
  const title = work?.title || action?.title || ''

  const cardBlock = card ? (
    <Section bare>
      <AssistantActionCard action={card} total={deciding} onAnswered={() => onAnswered(card.id)} />
    </Section>
  ) : null

  // 没有对应任务的孤立决策：只显示决策卡，作答后显示「已提交，等助理继续」
  if (!work) {
    return (
      <DetailPage title={title}>
        {cardBlock ?? (
          <Section>
            <HeadRow>
              <Status {...ANSWERED} />
            </HeadRow>
          </Section>
        )}
      </DetailPage>
    )
  }

  const stop = async () => {
    // 触屏上「停止任务」先弹确认，避免误触
    if (window.matchMedia?.('(pointer: coarse)').matches && !window.confirm('确定停止这件任务？')) return
    setStopping(true)
    setStopError('')
    try {
      await stopAssistantWork(work.id)
      void refresh({ silent: true })
    } catch (err) {
      setStopError(err?.message ?? String(err))
    } finally {
      setStopping(false)
    }
  }

  const status = action && !card ? ANSWERED : workMeta(work, now)
  const canStop = ['running', 'waiting', 'rechecking'].includes(work.state)
  const executor = workExecutor(work)
  const taskHref = workTaskHref(work)
  const steps = workSteps(work, now)
  return (
    <DetailPage
      title={title}
      footer={
        canStop ? (
          <Button type="button" variant="outline" size="sm" disabled={stopping} onClick={() => void stop()} className="text-bad hover:text-bad">
            {stopping ? '正在停止…' : '停止任务'}
          </Button>
        ) : null
      }
    >
      <PanelError>{stopError}</PanelError>
      {/* 有未作答的决策卡就显示，不限于 waiting 状态 */}
      {cardBlock}
      <Section>
        <HeadRow meta={workSpan(work, now)}>
          <Status {...status} />
        </HeadRow>
        {executor ? <PropRow label={taskHref ? '执行过程' : '执行者'} value={<AgentRef {...executor} />} href={taskHref} /> : null}
      </Section>
      {work.recheck?.text ? (
        <Section title="到时看">
          <TextBlock text={work.recheck.text} />
        </Section>
      ) : null}
      {!['running', 'waiting'].includes(work.state) && work.conclusion ? (
        <Section title={RESULT_TITLES[work.state] ?? '结论'} tone={work.state === 'failed' ? 'bad' : ''}>
          <TextBlock text={work.conclusion} lines={40} />
        </Section>
      ) : null}
      {steps.length > 0 ? (
        <Section title="进展">
          <Timeline items={steps} />
        </Section>
      ) : null}
      {work.brief ? (
        <Section title="任务内容">
          <TextBlock text={work.brief} lines={12} />
        </Section>
      ) : null}
    </DetailPage>
  )
}

const ENDED_TITLES = { all: '已结束', done: '已完成', failed: '已失败', canceled: '已取消' }
const EMPTY = { all: '还没有派发过任务', active: '现在没有进行中的任务', done: '没有完成的任务', failed: '没有失败的任务', canceled: '没有取消的任务' }

export default function AssistantTasks({ assistant, detail, filter }) {
  const { view, loading, current, error, unavailable, refresh } = assistant
  const [paging, setPaging] = useState({ filter, page: 1 })
  const [answered, setAnswered] = useState(() => new Set())
  const now = useNow(30000) // 进行中任务的已耗时
  const snapshotRef = useRef(null)
  const ended = filter !== 'active'
  const showActive = filter === 'all' || !ended
  const page = paging.filter === filter ? paging.page : 1
  const doneCounts = view?.board.done.counts ?? { done: 0, failed: 0, canceled: 0 }
  const finished = useAssistantDone({
    outcome: filter === 'all' ? undefined : ended ? filter : 'done',
    page,
    version: `${doneCounts.done}:${doneCounts.failed}:${doneCounts.canceled}`,
    active: ended,
  })
  // 失败任务可能不在最近已结束的那一页里，从总览点进来时另取近期失败的
  const failures = useAssistantDone({ recent: true, version: `${doneCounts.failed}`, active: detail.length > 0 })

  if (loading && !view) return <PanelLoading />
  if (unavailable) return <PanelEmpty>助理未启用</PanelEmpty>
  if (!view) return <PanelError>{error}</PanelError>

  const pending = pendingBoardEntries(view)
  const running = runningBoardWorks(view)
  const done = finished.data?.items ?? []
  const endedCount = filter === 'all' ? doneCounts.done + doneCounts.failed + doneCounts.canceled : (doneCounts[filter] ?? 0)
  const waiting = pending.filter((entry) => !entry.action || !answered.has(entry.action.id))

  // 答完决策卡后就地移除，并刷新助理视图
  const onAnswered = (actionId) => {
    setAnswered((prev) => new Set(prev).add(actionId))
    return refresh({ silent: true })
  }

  let detailPage = null
  if (detail.length > 0) {
    const key = detail[0] === 'action' ? `action:${detail[1]}` : `work:${detail[0]}`
    const works = [...running, ...done, ...view.board.done.items, ...(failures.data?.items ?? [])]
    const found = [...pending, ...works.map((work) => ({ key: `work:${work.id}`, work, action: null }))].find((entry) => entry.key === key)
    // 详情开着时条目可能滚出当前页，沿用最后一次看到的内容
    if (found) snapshotRef.current = found
    const entry = found ?? (snapshotRef.current?.key === key ? snapshotRef.current : null)
    detailPage = entry ? (
      <WorkDetail key={key} entry={entry} now={now} answered={answered} deciding={waiting.length} onAnswered={onAnswered} refresh={refresh} />
    ) : (
      <MissingPage title="派发任务" current={current && failures.current} error={error || failures.error}>
        找不到这件任务
      </MissingPage>
    )
  }

  return (
    <PanelLayers detail={detailPage}>
      <PanelError>{error || (ended && finished.error)}</PanelError>
      {showActive && waiting.length > 0 ? (
        <Section title="等你决定" count={waiting.length}>
          {waiting.map((entry) => (
            <PendingItem key={entry.key} entry={entry} now={now} />
          ))}
        </Section>
      ) : null}
      {showActive && running.length > 0 ? (
        <Section title="进行中" count={running.length}>
          {running.map((work) => (
            <WorkItem key={work.id} work={work} now={now} />
          ))}
        </Section>
      ) : null}
      {ended && endedCount > 0 && !finished.data && !finished.error ? <PanelLoading /> : null}
      {ended && endedCount > 0 && finished.data ? (
        <div className={cn('transition-opacity duration-150', finished.pending && 'opacity-50')}>
          <Section title={ENDED_TITLES[filter]} count={endedCount}>
            {done.map((work) => (
              <WorkItem key={work.id} work={work} now={now} ended mixed={filter === 'all'} />
            ))}
          </Section>
          <div className="px-4">
            <Pager page={page} pages={finished.data.pages} size={DONE_PAGE_SIZE} onPage={(next) => setPaging({ filter, page: next })} />
          </div>
        </div>
      ) : null}
      {(showActive ? waiting.length + running.length : 0) + (ended ? endedCount : 0) === 0 ? <PanelEmpty>{EMPTY[filter]}</PanelEmpty> : null}
    </PanelLayers>
  )
}
