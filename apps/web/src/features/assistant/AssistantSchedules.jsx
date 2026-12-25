// 助理「定时任务」面板（#/assistant/schedules）：助理自带的定时巡查与全部定时任务放在一起，按启用状态筛选。
// 巡查详情 #/assistant/schedules/patrol，任务详情 #/assistant/schedules/job/<任务>：信息在上，最近的运行记录在下。
// 新建 …/schedules/new，编辑在详情地址后加 /edit。新建的是助理自己的事项；其他任务能改名称和时间，执行内容不在网页上改。
import { useContext, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ItemRow, PropRow, Section, TextBlock, Timeline } from '../../components/DetailKit.jsx'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { api, meshValue } from '../../lib/api.js'
import { fmtShort } from '../../lib/format.js'
import { requestCache } from '../../lib/request-cache.js'
import { statusOf } from '../../lib/status.js'
import { Field, Fields, FormPage, SelectRow, SwitchRow, TimeRow, TimesField, useSaving } from './AssistantForm.jsx'
import { DetailPage, MissingPage, PanelContext, PanelEmpty, PanelError, PanelLayers, PanelLoading } from './AssistantKit.jsx'
import { changeAssistantSettings, editAssistantSchedule } from './assistant-api.js'
import { assistantHref } from './assistant-model.js'
import { nextPatrolText, normalizePatrolPanel, patrolTriggerLabel } from './assistant-panels-model.js'
import {
  assistantJobs,
  automationOf,
  buildRrule,
  deliveryRows,
  executorLabel,
  NEW_SCHEDULE,
  pushLabel,
  REPEAT_OPTIONS,
  rruleText,
  runStatusLabel,
  runsOfJob,
  scheduleForm,
  scheduleFormError,
  WEEKDAY_OPTIONS,
} from './automation-model.js'
import { useAssistantPanel } from './useAssistantPanel.js'

const QUIET_PREFIX = /^静默：/
const runTone = (run) => statusOf('automation', run.status).tone
const patrolTimes = (patrol) => (patrol.times.length > 0 ? `每天 ${patrol.times.join('、')}` : '—')

// 一次巡查的记录：触发原因作标题，没说话的写明原因，说了话的点开看全文
function patrolRecord({ at, trigger, items, text }, index) {
  const quiet = QUIET_PREFIX.test(text ?? '')
  const reason = (text ?? '').replace(QUIET_PREFIX, '')
  const said = !quiet && items > 0 && text
  return {
    key: `${at}-${index}`,
    tone: said ? 'ok' : 'na',
    text: [trigger ? patrolTriggerLabel(trigger) : '巡查', trigger && items > 0 ? `${items} 条` : ''].filter(Boolean).join(' · '),
    time: fmtShort(at),
    body: said || text ? reason : '没有要说的',
  }
}

function PatrolDetail({ patrol, onSaved }) {
  const { saving, error, run } = useSaving()
  // 最近一次有内容的巡查可能早于 24 小时，接在记录末尾
  const { last } = patrol
  const older =
    last && !patrol.recent.some((run) => run.at === last.at) ? [{ at: last.at, items: 1, text: last.quiet ? `静默：${last.reason}` : last.said }] : []
  return (
    <DetailPage
      title="定时巡查"
      footer={
        <Button asChild size="sm" variant="outline">
          <a href={assistantHref('schedules', 'patrol', 'edit')}>编辑</a>
        </Button>
      }
    >
      <PanelError>{error}</PanelError>
      <Section>
        <SwitchRow
          id="patrol-enabled"
          label="启用"
          checked={patrol.enabled}
          disabled={saving}
          onCheckedChange={(enabled) => {
            if (!enabled && !window.confirm('确认停用定时巡查？待办到点也不会再提醒。')) return
            void run(async () => {
              await changeAssistantSettings({ 'patrol.enabled': enabled })
              await onSaved()
            })
          }}
        />
        <PropRow label="时间" value={patrolTimes(patrol)} />
        {patrol.quietHours ? <PropRow label="夜间不打扰" value={patrol.quietHours.replace(/[-~—–]/, '–')} /> : null}
        {patrol.enabled && patrol.next ? <PropRow label="下次" value={nextPatrolText(patrol.next)} /> : null}
      </Section>
      {patrol.recent.length + older.length > 0 ? (
        <Section title="巡查记录">
          <Timeline items={[...patrol.recent, ...older].map(patrolRecord)} />
        </Section>
      ) : null}
    </DetailPage>
  )
}

function PatrolForm({ patrol, onSaved }) {
  const { leave } = useContext(PanelContext)
  const { saving, error, run } = useSaving()
  const [quietStart, quietEnd] = patrol.quietHours.split(/[-~—–]/).map((t) => t.trim().padStart(5, '0'))
  const [origin] = useState({ times: patrol.times, start: quietStart, end: quietEnd })
  const [form, setForm] = useState(origin)
  const submit = async () => {
    const changes = {}
    if (form.times.join() !== origin.times.join()) changes['patrol.times'] = form.times
    if (form.start !== origin.start || form.end !== origin.end) changes['patrol.quietHours'] = `${form.start}-${form.end}`
    const ok = await run(async () => {
      if (form.start === form.end) throw new Error('夜间不打扰的开始和结束不能相同')
      await changeAssistantSettings(changes)
      await onSaved()
    })
    if (ok) leave()
  }
  return (
    <FormPage title="编辑定时巡查" dirty={JSON.stringify(form) !== JSON.stringify(origin)} saving={saving} error={error} onSubmit={submit}>
      <Section title="每天巡查">
        <TimesField times={form.times} onChange={(times) => setForm((f) => ({ ...f, times }))} />
      </Section>
      <Section title="夜间不打扰">
        <TimeRow id="quiet-start" label="开始" value={form.start} onChange={(start) => setForm((f) => ({ ...f, start }))} />
        <TimeRow id="quiet-end" label="结束" value={form.end} onChange={(end) => setForm((f) => ({ ...f, end }))} />
      </Section>
    </FormPage>
  )
}

const EVERY_HOURS = [1, 2, 3, 4, 6, 8, 12].map((n) => [n, `${n} 小时`])
const EVERY_MINUTES = [0, 10, 15, 20, 30, 40, 45, 50].map((n) => [n, n === 0 ? '整点' : `第 ${n} 分`])

function JobForm({ job, onSaved }) {
  const { leave } = useContext(PanelContext)
  const { saving, error, run } = useSaving()
  const [origin] = useState(() => ({ title: job?.title ?? '', text: job?.text ?? '', when: job ? scheduleForm(job.rrule) : NEW_SCHEDULE }))
  const [form, setForm] = useState(origin)
  const { when } = form
  const setWhen = (patch) => setForm((f) => ({ ...f, when: { ...f.when, ...patch } }))
  const retimed = JSON.stringify(when) !== JSON.stringify(origin.when)
  const own = !job || job.kind === 'assistant'
  const repeat = origin.when.repeat === 'keep' ? [['keep', rruleText(job.rrule)], ...REPEAT_OPTIONS] : REPEAT_OPTIONS

  const submit = async () => {
    let id
    const ok = await run(async () => {
      const problem = scheduleFormError(when)
      if (problem) throw new Error(problem)
      ;({ id } = await editAssistantSchedule({
        op: 'save',
        ...(job ? { id: String(job.id) } : {}),
        ...(form.title === origin.title ? {} : { title: form.title.trim() }),
        ...(own && form.text !== origin.text ? { text: form.text.trim() } : {}),
        ...(!job || (retimed && when.repeat !== 'keep') ? { rrule: buildRrule(when) } : {}),
      }))
      await onSaved()
    })
    if (!ok) return
    if (job) leave()
    else location.replace(assistantHref('schedules', 'job', id))
  }

  return (
    <FormPage
      title={job ? '编辑定时任务' : '新建定时任务'}
      dirty={retimed || form.title !== origin.title || form.text !== origin.text}
      saving={saving}
      error={error}
      onSubmit={submit}
    >
      <Fields>
        <Field label="名称" htmlFor="job-title">
          <Input id="job-title" required maxLength={120} value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
        </Field>
        {own ? (
          <Field label="到时间让助理做什么" htmlFor="job-text">
            <Textarea
              id="job-text"
              required
              maxLength={2000}
              value={form.text}
              onChange={(e) => setForm((f) => ({ ...f, text: e.target.value }))}
              className="min-h-28 leading-relaxed"
            />
          </Field>
        ) : null}
      </Fields>
      <Section title="时间">
        <SelectRow id="job-repeat" label="重复" value={when.repeat} options={repeat} onChange={(next) => setWhen({ repeat: next })} />
        {when.repeat === 'weekly' ? (
          <div className="flex justify-end px-4 py-2">
            <ToggleGroup type="multiple" variant="outline" size="sm" aria-label="星期" value={when.days} onValueChange={(days) => setWhen({ days })}>
              {WEEKDAY_OPTIONS.map(([day, name]) => (
                <ToggleGroupItem key={day} value={day} aria-label={`周${name}`}>
                  {name}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        ) : null}
        {when.repeat === 'hourly' ? (
          <>
            <SelectRow id="job-every" label="每隔" value={when.every} options={EVERY_HOURS} onChange={(n) => setWhen({ every: Number(n) })} />
            <SelectRow id="job-minute" label="几分执行" value={when.minute} options={EVERY_MINUTES} onChange={(n) => setWhen({ minute: Number(n) })} />
          </>
        ) : when.repeat === 'keep' ? null : (
          <TimesField times={when.times} onChange={(times) => setWhen({ times })} />
        )}
      </Section>
    </FormPage>
  )
}

// 一次运行的记录：状态、执行者与投递结果；失败的点开看原因
function runRecord(run) {
  const push =
    pushLabel(run) ??
    deliveryRows(run.delivery)
      .map((d) => `${d.label}${d.text}`)
      .join('、')
  const executor = executorLabel(run)
  return {
    key: run.runId,
    tone: runTone(run),
    text: runStatusLabel(run.status),
    sub: [executor === '—' ? '' : executor, push].filter(Boolean).join(' · '),
    time: fmtShort(run.startedAt || run.slot) || '—',
    body: run.status !== 'succeeded' && run.reason ? String(run.reason) : undefined,
  }
}

function JobDetail({ job, runs, onSaved }) {
  const { saving, error, run } = useSaving()
  const [started, setStarted] = useState(false)
  const title = job.title || job.id
  const id = String(job.id)
  const known = runsOfJob(runs, job.id)
  const records = [...known, ...job.recentRuns.filter((r) => !known.some((k) => k.runId === r.runId))]
  const running = records[0]?.status === 'running' || records[0]?.status === 'queued'
  const edit = (args) =>
    run(async () => {
      await editAssistantSchedule({ id, ...args })
      await onSaved()
    })
  return (
    <DetailPage
      title={title}
      footer={
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={saving || running}
            onClick={async () => {
              if (window.confirm(`现在运行一次「${title}」？`)) setStarted(await edit({ op: 'run' }))
            }}
          >
            {running ? '正在运行…' : '立即运行'}
          </Button>
          <Button asChild size="sm" variant="outline">
            <a href={assistantHref('schedules', 'job', id, 'edit')}>编辑</a>
          </Button>
          {started && !running ? <output className="text-ui-caption text-muted-foreground">已开始运行</output> : null}
        </>
      }
    >
      <PanelError>{error}</PanelError>
      <Section>
        <SwitchRow
          id="job-enabled"
          label="启用"
          checked={job.enabled}
          disabled={saving}
          onCheckedChange={(enabled) => {
            if (enabled || window.confirm(`确认停用「${title}」？`)) void edit({ op: enabled ? 'enable' : 'disable' })
          }}
        />
        <PropRow label="时间" value={rruleText(job.rrule)} />
        <PropRow label="下次" value={job.enabled ? fmtShort(job.nextRunAt) : null} />
      </Section>
      {job.text ? (
        <Section title="到时间让助理做什么">
          <TextBlock text={job.text} />
        </Section>
      ) : null}
      {records.length > 0 ? (
        <Section title="运行记录">
          <Timeline items={records.map(runRecord)} />
        </Section>
      ) : null}
    </DetailPage>
  )
}

function JobItem({ job }) {
  const on = Boolean(job.enabled)
  const last = job.recentRuns[0]
  const bad = on && last && ['failed', 'missed', 'uncertain'].includes(last.status)
  return (
    <ItemRow
      href={assistantHref('schedules', 'job', String(job.id))}
      tone={on && last ? runTone(last) : 'na'}
      status={last ? `上次${runStatusLabel(last.status)}` : '还没有运行过'}
      title={job.title || job.id}
      summary={[rruleText(job.rrule), bad ? `上次${runStatusLabel(last.status)}` : ''].filter(Boolean).join(' · ')}
      meta={on && job.nextRunAt ? fmtShort(job.nextRunAt) || '—' : ''}
    />
  )
}

const EMPTY = { all: '没有定时任务', on: '没有启用的定时任务', off: '没有停用的定时任务' }

export default function AssistantSchedules({ detail, filter }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  const { meshes, settled, current, error } = useMeshes('automation', {}, 'all', tick)
  const { data: patrol, error: patrolError, loading: patrolLoading, refresh: refreshPatrol } = useAssistantPanel('patrol', { normalize: normalizePatrolPanel })
  const jobs = assistantJobs(meshes)
  const automation = automationOf(meshes)
  // 等取到新的再返回，刚建好的任务打开就在
  const reloadJobs = () => {
    requestCache.invalidate()
    setTick((t) => t + 1)
    return api('automation', {}, automation ? meshValue(automation.mesh) : 'all').catch(() => {})
  }

  // 两样都到齐了再排，先后插进来会把下面的往下推
  const waiting = (!settled && !automation) || (patrolLoading && !patrol)
  let detailPage = null
  const editing = detail.at(-1) === 'edit'
  if (detail[0] === 'new') detailPage = <JobForm onSaved={reloadJobs} />
  else if (detail[0] === 'patrol' && patrol)
    detailPage = editing ? <PatrolForm patrol={patrol} onSaved={refreshPatrol} /> : <PatrolDetail patrol={patrol} onSaved={refreshPatrol} />
  else if (detail.length > 0) {
    const job = detail[0] === 'job' ? jobs.find((item) => String(item.id) === detail[1]) : null
    if (!job)
      detailPage = (
        <MissingPage title={detail[0] === 'patrol' ? '定时巡查' : '定时任务'} shape="props" current={current && !waiting} error={error || patrolError}>
          找不到这个定时任务
        </MissingPage>
      )
    else if (editing) detailPage = <JobForm key={job.id} job={job} onSaved={reloadJobs} />
    else detailPage = <JobDetail key={job.id} job={job} runs={automation?.runs} onSaved={reloadJobs} />
  }

  const enabledJobs = filter === 'off' ? [] : jobs.filter((job) => job.enabled)
  const disabledJobs = filter === 'on' ? [] : jobs.filter((job) => !job.enabled)
  const showPatrol = patrol && (filter === 'all' || patrol.enabled === (filter === 'on'))
  const lastPatrol = patrol?.recent[0]
  return (
    <PanelLayers detail={detailPage}>
      <PanelError>{error || (!jobs.length && settled && meshes.some((m) => !m.ok) && '无法读取定时任务') || patrolError}</PanelError>
      {waiting ? (
        <PanelLoading />
      ) : (
        <>
          {showPatrol ? (
            <Section title="助理自带">
              <ItemRow
                href={assistantHref('schedules', 'patrol')}
                tone={patrol.enabled ? 'ok' : 'na'}
                status={patrol.enabled ? '已开启' : '已关闭'}
                title="定时巡查"
                summary={[patrol.enabled ? '' : '已停用', patrolTimes(patrol), lastPatrol ? `上次 ${fmtShort(lastPatrol.at)}` : ''].filter(Boolean).join(' · ')}
                meta={patrol.enabled ? nextPatrolText(patrol.next) : ''}
              />
            </Section>
          ) : null}
          {enabledJobs.length > 0 ? (
            <Section title="启用中" count={enabledJobs.length}>
              {enabledJobs.map((job) => (
                <JobItem key={job.id} job={job} />
              ))}
            </Section>
          ) : null}
          {disabledJobs.length > 0 ? (
            <Section title="已停用" count={disabledJobs.length}>
              {disabledJobs.map((job) => (
                <JobItem key={job.id} job={job} />
              ))}
            </Section>
          ) : null}
          {!showPatrol && enabledJobs.length + disabledJobs.length === 0 && !error ? <PanelEmpty>{EMPTY[filter]}</PanelEmpty> : null}
        </>
      )}
    </PanelLayers>
  )
}
