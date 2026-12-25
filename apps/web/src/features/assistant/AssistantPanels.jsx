// 助理面板的总览、收件箱、待办事项、记事便签。列表和详情用 DetailKit.jsx 的条目与属性行拼。
// 待办和便签可以新建、编辑和结束，其余只读。数据 Hook 见 useAssistantPanel.js。
import { useContext, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { HeadRow, ItemRow, PropRow, Rows, Section, TextBlock } from '../../components/DetailKit.jsx'
import Pager from '../../components/Pager.jsx'
import Status from '../../components/Status.jsx'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { useNow } from '../../hooks/useTimers.js'
import { fmtShort } from '../../lib/format.js'
import { keepResult, savedResult } from '../../lib/local-results.js'
import { plainText } from '../../lib/plain-text.js'
import AssistantActionCard from './AssistantActionCard.jsx'
import { DateRow, Field, Fields, FormPage, SwitchRow, useSaving } from './AssistantForm.jsx'
import { DetailPage, MissingPage, PanelContext, PanelEmpty, PanelError, PanelLayers, PanelLoading } from './AssistantKit.jsx'
import { PendingItem, WorkItem } from './AssistantWorkItems.jsx'
import { fetchAssistantPanel, saveAssistantMemo } from './assistant-api.js'
import { assistantHref, overviewSections, toTimeInput } from './assistant-model.js'
import { panelOf } from './assistant-panels.js'
import {
  formatDueStatus,
  normalizeInboxPanel,
  normalizeNotesPanel,
  normalizeSettingsPanel,
  normalizeTodosPanel,
  noteStatusMeta,
  PANEL_PAGE_SIZE,
  todoStatusMeta,
  todoUrgency,
} from './assistant-panels-model.js'
import { assistantJobs, automationOf } from './automation-model.js'
import { useAssistantDone } from './useAssistantDone.js'
import { useAssistantPanel } from './useAssistantPanel.js'

const oneLine = (text) => plainText(text).slice(0, 200)
const Urgent = () => (
  <Badge variant="bad" size="sm">
    紧急
  </Badge>
)

function PagerRow(props) {
  return (
    <div className="px-4">
      <Pager size={PANEL_PAGE_SIZE} {...props} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// 1. 收件箱（#/assistant/inbox[/<条目>]）
// ---------------------------------------------------------------------------

function InboxItem({ item, now }) {
  return (
    <ItemRow
      href={assistantHref('inbox', item.id)}
      tone={item.seen ? 'na' : item.urgency === 'urgent' ? 'bad' : 'run'}
      status={item.seen ? '已读' : '未读'}
      strong={!item.seen}
      title={item.title}
      summary={[item.urgency === 'urgent' ? '紧急' : '', item.source === item.title ? '' : item.source].filter(Boolean).join(' · ')}
      meta={fmtShort(item.created, now)}
    />
  )
}

function InboxDetail({ id }) {
  const key = `assistant.inbox-item:${id}`
  const [state, setState] = useState(() => ({ item: savedResult(key) ?? null, error: '' }))
  useEffect(() => {
    let alive = true
    fetchAssistantPanel('inbox', { id })
      .then((res) => {
        const item = res?.item ?? null
        keepResult(key, item, { lasting: false })
        if (alive) setState({ item, error: '' })
      })
      .catch((err) => alive && setState((s) => ({ ...s, error: err?.message ?? '加载正文失败' })))
    return () => {
      alive = false
    }
  }, [id, key])
  const { item, error } = state
  if (!item) {
    return (
      <DetailPage title="收件箱">
        <PanelError>{error}</PanelError>
        {error ? null : <PanelLoading shape="detail" />}
      </DetailPage>
    )
  }
  return (
    <DetailPage title={item.title}>
      <Section>
        <HeadRow meta={fmtShort(item.created)}>
          <span className="min-w-0 truncate">{item.source || '—'}</span>
          {item.urgency === 'urgent' ? <Urgent /> : null}
        </HeadRow>
        <TextBlock text={item.text} />
      </Section>
    </DetailPage>
  )
}

export function AssistantInbox({ detail, filter }) {
  const [paging, setPaging] = useState({ filter, page: 1 })
  const page = paging.filter === filter ? paging.page : 1
  const { data, loading, error, unavailable } = useAssistantPanel('inbox', { page, normalize: normalizeInboxPanel })

  if (loading && !data && detail.length === 0) return <PanelLoading />
  if (unavailable) return <PanelEmpty>助理未启用</PanelEmpty>

  const items = data?.items ?? []
  const unread = items.filter((item) => !item.seen)
  const seen = items.filter((item) => item.seen)
  // 未读排在最前，所以只看未读时按未读总数算页数即可
  const unreadTotal = data?.unread ?? unread.length
  const pages = filter === 'unread' ? Math.ceil(unreadTotal / PANEL_PAGE_SIZE) : (data?.pages ?? 1)
  const now = Date.now()

  return (
    <PanelLayers detail={detail.length > 0 ? <InboxDetail key={detail[0]} id={detail[0]} /> : null}>
      <PanelError>{error}</PanelError>
      {unread.length > 0 ? (
        <Section title="未读" count={unreadTotal}>
          {unread.map((item) => (
            <InboxItem key={item.id} item={item} now={now} />
          ))}
        </Section>
      ) : null}
      {filter === 'all' && seen.length > 0 ? (
        <Section title="已读" count={data.total == null ? undefined : data.total - unreadTotal}>
          {seen.map((item) => (
            <InboxItem key={item.id} item={item} now={now} />
          ))}
        </Section>
      ) : null}
      {data && unread.length === 0 && (filter === 'unread' || seen.length === 0) ? (
        <PanelEmpty>{filter === 'unread' ? '没有未读' : '收件箱是空的'}</PanelEmpty>
      ) : null}
      <PagerRow page={page} pages={pages} onPage={(next) => setPaging({ filter, page: next })} />
    </PanelLayers>
  )
}

// ---------------------------------------------------------------------------
// 2. 待办事项（#/assistant/todos）与记事便签（#/assistant/notes）：各自一个面板，详情 /<条目>，编辑 /<条目>/edit，新建 /new
// ---------------------------------------------------------------------------

function TodoItem({ item: todo, now }) {
  const open = !todo.status || todo.status === 'open'
  const status = todoStatusMeta(todo.status ?? 'open')
  const near = open ? todoUrgency(todo, now) : null
  const late = near?.tone === 'bad'
  const remind = fmtShort(todo.remindAt, now)
  return (
    <ItemRow
      href={assistantHref('todos', todo.id)}
      tone={near?.tone ?? (open ? (todo.urgency === 'urgent' ? 'warn' : 'run') : status.tone)}
      status={late ? near.label : status.label}
      tag={near}
      title={todo.title}
      summary={[
        open ? (todo.urgency === 'urgent' ? '紧急' : '') : status.label,
        open && todo.dueAt && remind ? `${remind} 提醒` : '',
        oneLine(open ? todo.detail : todo.closeNote || todo.detail),
      ]
        .filter(Boolean)
        .join(' · ')}
      meta={open ? (todo.dueAt ? `${fmtShort(todo.dueAt, now)} 到期` : remind && `${remind} 提醒`) : fmtShort(todo.closedAt, now)}
      alert={late}
    />
  )
}

const MEMO_PANELS = { todo: 'todos', note: 'notes' }

// 新建与编辑共用一张表单。编辑时只提交改过的字段，提醒时间不会因为改标题而重算。
function MemoForm({ kind, item, onSaved }) {
  const { leave } = useContext(PanelContext)
  const initial = {
    title: item?.title ?? '',
    detail: item?.detail ?? '',
    urgent: item?.urgency === 'urgent',
    due_at: toTimeInput(item?.dueAt),
    remind_at: toTimeInput(item?.remindAt),
    expires_at: toTimeInput(item?.expiresAt),
  }
  // 轮询会带来新的条目对象，表单只认打开时的内容
  const [origin] = useState(initial)
  const [form, setForm] = useState(initial)
  const { saving, error, run } = useSaving()
  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value }))
  const todo = kind === 'todo'
  const changed = (key) => form[key] !== origin[key]
  const dirty = ['title', 'detail', 'urgent', 'due_at', 'remind_at', 'expires_at'].some(changed)

  const submit = async () => {
    const args = { kind, ...(item ? { id: item.id } : {}) }
    for (const key of ['title', 'detail', ...(todo ? ['due_at'] : ['expires_at'])]) if (changed(key)) args[key] = form[key]
    if (todo && changed('urgent')) args.urgency = form.urgent ? 'urgent' : 'normal'
    if (todo && changed('remind_at') && form.remind_at) args.remind_at = form.remind_at
    let id
    const ok = await run(async () => {
      ;({ id } = await saveAssistantMemo(args))
      await onSaved()
    })
    if (!ok) return
    if (item) leave()
    else location.replace(assistantHref(MEMO_PANELS[kind], id))
  }

  return (
    <FormPage title={`${item ? '编辑' : '新建'}${todo ? '待办' : '便签'}`} dirty={dirty} saving={saving} error={error} onSubmit={submit}>
      <Fields>
        <Field label="标题" htmlFor="memo-title">
          <Input id="memo-title" required maxLength={60} value={form.title} onChange={(e) => set('title')(e.target.value)} />
        </Field>
        <Field label="内容" htmlFor="memo-detail">
          <Textarea
            id="memo-detail"
            maxLength={todo ? 500 : 1000}
            value={form.detail}
            onChange={(e) => set('detail')(e.target.value)}
            className="min-h-28 leading-relaxed"
          />
        </Field>
      </Fields>
      <Section>
        {todo ? (
          <>
            <DateRow id="memo-due" label="到期" value={form.due_at} empty="不限" onChange={set('due_at')} />
            <DateRow id="memo-remind" label="提醒" value={form.remind_at} empty={item ? '不变' : '自动'} onChange={set('remind_at')} />
            <SwitchRow id="memo-urgent" label="紧急" checked={form.urgent} onCheckedChange={set('urgent')} />
          </>
        ) : (
          <DateRow id="memo-expires" label="有效期" value={form.expires_at} empty="长期" onChange={set('expires_at')} />
        )}
      </Section>
    </FormPage>
  )
}

// 详情页底部的操作：编辑，以及结束这一条（结束后留在原页，显示结束后的状态）
function MemoFooter({ kind, item, actions, onSaved }) {
  const { saving, error, run } = useSaving()
  return (
    <>
      {actions.map(({ label, status, variant = 'outline', confirm }) => (
        <Button
          key={status}
          type="button"
          size="sm"
          variant={variant}
          disabled={saving}
          onClick={() => {
            if (confirm && !window.confirm(confirm)) return
            void run(async () => {
              await saveAssistantMemo({ kind, id: item.id, status })
              await onSaved()
            })
          }}
        >
          {label}
        </Button>
      ))}
      <Button asChild size="sm" variant="outline">
        <a href={assistantHref(MEMO_PANELS[kind], item.id, 'edit')}>编辑</a>
      </Button>
      {error ? <span className="text-ui-caption text-bad">{error}</span> : null}
    </>
  )
}

const TODO_ACTIONS = [
  { label: '完成', status: 'done', variant: 'default' },
  { label: '不用了', status: 'cancelled', confirm: '确定不再提醒这条待办？' },
]
const NOTE_ACTIONS = [{ label: '删除', status: 'removed', confirm: '确定删除这条便签？' }]

function TodoDetail({ item: todo, onSaved }) {
  const open = !todo.status || todo.status === 'open'
  const status = todoStatusMeta(todo.status ?? 'open')
  const due = formatDueStatus(todo.dueAt)
  return (
    <DetailPage title={todo.title} footer={open ? <MemoFooter kind="todo" item={todo} actions={TODO_ACTIONS} onSaved={onSaved} /> : null}>
      <Section>
        <HeadRow meta={todo.dueAt ? `${fmtShort(todo.dueAt)} 到期` : ''} alert={open && due.overdue}>
          <Status {...(open && due.overdue ? { label: '已过期', tone: 'bad' } : status)} />
          {todo.urgency === 'urgent' ? <Urgent /> : null}
        </HeadRow>
        {open && todo.remindAt ? <PropRow label="下次提醒" value={fmtShort(todo.remindAt)} /> : null}
        {todo.remindCount > 0 ? <PropRow label="已提醒" value={`${todo.remindCount} 次`} /> : null}
        {todo.createdAt ? <PropRow label="创建" value={fmtShort(todo.createdAt)} /> : null}
        {todo.closedAt ? <PropRow label="结束" value={fmtShort(todo.closedAt)} /> : null}
      </Section>
      {todo.detail ? (
        <Section title="内容">
          <TextBlock text={todo.detail} />
        </Section>
      ) : null}
      {todo.closeNote ? (
        <Section title="结束说明">
          <TextBlock text={todo.closeNote} />
        </Section>
      ) : null}
    </DetailPage>
  )
}

const noteEndedAt = (note) => (note.status === 'removed' ? note.removedAt : note.expiresAt)

function NoteItem({ item: note, now, ended }) {
  const status = noteStatusMeta(note, now)
  const expires = fmtShort(note.expiresAt, now)
  return (
    <ItemRow
      href={assistantHref('notes', note.id)}
      tone={ended ? 'na' : 'ok'}
      status={status.label}
      title={note.title}
      summary={[ended ? status.label : '', oneLine(note.detail)].filter(Boolean).join(' · ')}
      meta={ended ? fmtShort(noteEndedAt(note), now) : expires ? `${expires} 到期` : '长期'}
    />
  )
}

function NoteDetail({ item: note, onSaved }) {
  const status = noteStatusMeta(note)
  return (
    <DetailPage title={note.title} footer={note.status === 'removed' ? null : <MemoFooter kind="note" item={note} actions={NOTE_ACTIONS} onSaved={onSaved} />}>
      <Section>
        <HeadRow meta={note.expiresAt ? `${fmtShort(note.expiresAt)} 到期` : '长期'}>
          <Status {...status} />
        </HeadRow>
        <PropRow label="更新" value={fmtShort(note.updatedAt ?? note.createdAt)} />
        {note.removedAt ? <PropRow label="删除" value={fmtShort(note.removedAt)} /> : null}
      </Section>
      {note.detail ? (
        <Section title="内容">
          <TextBlock text={note.detail} />
        </Section>
      ) : null}
    </DetailPage>
  )
}

// 待办和便签各自一个面板，列表、详情、编辑走同一套流程，内容与操作由 view 给出。
function MemoPanel({ kind, detail, filter, view }) {
  const { panel, normalize, split, Item, Detail, openTitle, endedTitle, empty, endedEmpty } = view
  const [page, setPage] = useState(1)
  const { data, loading: busy, current, error, unavailable, refresh } = useAssistantPanel(panel, { page, normalize })
  const snapshotRef = useRef(null)
  const loading = busy && !data
  const now = Date.now()

  if (unavailable) return <PanelEmpty>助理未启用</PanelEmpty>

  const { open, ended } = split(data ?? normalize(null))
  const openItems = filter === 'ended' ? [] : open
  const endedItems = filter === 'open' ? [] : ended.items

  let detailPage = null
  if (detail[0] === 'new') detailPage = <MemoForm kind={kind} onSaved={refresh} />
  else if (detail.length > 0) {
    const [id, mode] = detail
    const found = [...open, ...ended.items].find((item) => item.id === id)
    // 条目可能因到期或翻页离开当前数据，沿用最后一次看到的内容
    if (found) snapshotRef.current = { id, item: found }
    const item = found ?? (snapshotRef.current?.id === id ? snapshotRef.current.item : null)
    if (!item)
      detailPage = (
        <MissingPage title={panelOf(panel).title} current={current} error={error}>
          找不到这一条
        </MissingPage>
      )
    else if (mode === 'edit') detailPage = <MemoForm key={id} kind={kind} item={item} onSaved={refresh} />
    else detailPage = <Detail key={id} item={item} onSaved={refresh} />
  }

  return (
    <PanelLayers detail={detailPage}>
      <PanelError>{error}</PanelError>
      {loading ? <PanelLoading /> : null}
      {openItems.length > 0 ? (
        <Section title={openTitle} count={openItems.length}>
          {openItems.map((item) => (
            <Item key={item.id} item={item} now={now} />
          ))}
        </Section>
      ) : null}
      {endedItems.length > 0 ? (
        <Section title={endedTitle} count={ended.total}>
          {endedItems.map((item) => (
            <Item key={item.id} item={item} now={now} ended />
          ))}
        </Section>
      ) : null}
      {filter !== 'open' ? <PagerRow page={ended.page} pages={ended.pages} onPage={setPage} /> : null}
      {data && openItems.length + endedItems.length === 0 ? <PanelEmpty>{filter === 'ended' ? endedEmpty : empty}</PanelEmpty> : null}
    </PanelLayers>
  )
}

const TODO_VIEW = {
  panel: 'todos',
  normalize: normalizeTodosPanel,
  split: ({ open, closed }) => ({ open, ended: closed }),
  Item: TodoItem,
  Detail: TodoDetail,
  openTitle: '进行中',
  endedTitle: '已结束',
  empty: '没有待办',
  endedEmpty: '没有已结束的待办',
}
const NOTE_VIEW = {
  panel: 'notes',
  normalize: normalizeNotesPanel,
  split: ({ active, ended }) => ({ open: active, ended }),
  Item: NoteItem,
  Detail: NoteDetail,
  openTitle: '有效',
  endedTitle: '已结束',
  empty: '没有便签',
  endedEmpty: '没有已结束的便签',
}
export const AssistantTodos = (props) => <MemoPanel kind="todo" view={TODO_VIEW} {...props} />
export const AssistantNotes = (props) => <MemoPanel kind="note" view={NOTE_VIEW} {...props} />

// ---------------------------------------------------------------------------
// 3. 总览（#/assistant/overview）：只显示眼下要关心的事，没有内容的区块不出现，顺序为
//    系统状态 → 等你决定 → 任务列表 → 待办事项 → 未读消息。
// ---------------------------------------------------------------------------

const JOB_FAILED = { label: '已失败', tone: 'bad' }
// 能用「全部」进入同名面板的几块
const LISTS = {
  tasks: {
    title: '任务列表',
    row: ({ key, work, job, at }, now) =>
      work ? (
        <WorkItem key={key} work={work} now={now} ended={work.state === 'failed'} tagged />
      ) : (
        <ItemRow
          key={key}
          href={assistantHref('schedules', 'job', job.id)}
          tone={JOB_FAILED.tone}
          status={JOB_FAILED.label}
          tag={JOB_FAILED}
          title={job.title}
          summary="定时任务"
          meta={fmtShort(at, now)}
        />
      ),
  },
  todos: { title: '待办事项', row: (todo, now) => <TodoItem key={todo.id} item={todo} now={now} /> },
  inbox: { title: '未读消息', row: (item, now) => <InboxItem key={item.id} item={item} now={now} /> },
}

export function AssistantOverview({ inbox, assistant }) {
  const now = useNow(30000) // 进行中任务的已耗时
  const [answered, setAnswered] = useState(() => new Set())
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  const { meshes, error, settled } = useMeshes('automation', {}, 'all', tick)
  const todos = useAssistantPanel('todos', { normalize: normalizeTodosPanel })
  const settings = useAssistantPanel('settings', { normalize: normalizeSettingsPanel })
  const view = assistant?.view
  const failures = useAssistantDone({ recent: true, version: String(view?.board.done.counts.failed ?? 0) })
  const jobs = assistantJobs(meshes)

  // 几样都到齐了再排，先后插进来会把下面的推来推去
  const waiting =
    (assistant?.loading && !view) ||
    [inbox, todos, settings].some((panel) => panel?.loading) ||
    (!failures.data && !failures.error) ||
    (!settled && !automationOf(meshes))
  if (waiting) return <PanelLoading />

  const { sections, quiet } = overviewSections({
    view,
    todos: todos.data,
    inbox: inbox?.data,
    jobs,
    settings: settings.data,
    failedWorks: failures.data?.items,
    now,
  })
  const jobsError = error || (!jobs.length && meshes.some((m) => !m.ok) && settled && '无法读取定时任务')
  const loadError = jobsError || inbox?.error || todos.error || settings.error || failures.error

  // 决策卡作答后就地移除，并刷新助理视图
  const onAnswered = (actionId) => {
    setAnswered((prev) => new Set(prev).add(actionId))
    void assistant.refresh({ silent: true })
  }

  const renderSection = (section) => {
    switch (section.key) {
      case 'status':
        return (
          <Section key="status" title="系统状态">
            {section.items.map((item) => (
              <ItemRow key={item.key} href={item.href} tone={item.tone} title={item.label} />
            ))}
          </Section>
        )
      case 'deciding': {
        const entries = section.entries.filter((entry) => !entry.action || !answered.has(entry.action.id))
        const cards = entries.filter((entry) => entry.action)
        const plain = entries.filter((entry) => !entry.action)
        if (entries.length === 0) return null
        return (
          <Section key="deciding" title="等你决定" count={entries.length} bare>
            {cards.map(({ key, action }) => (
              <AssistantActionCard key={key} action={action} total={entries.length} onAnswered={() => onAnswered(action.id)} />
            ))}
            {plain.length > 0 ? (
              <Rows>
                {plain.map((entry) => (
                  <PendingItem key={entry.key} entry={entry} now={now} />
                ))}
              </Rows>
            ) : null}
          </Section>
        )
      }
      default: {
        const { title, row } = LISTS[section.key]
        return (
          <Section key={section.key} title={title} count={section.count} href={section.more ? assistantHref(section.key) : undefined}>
            {section.items.map((item) => row(item, now))}
          </Section>
        )
      }
    }
  }

  return (
    <PanelLayers>
      <PanelError>{loadError}</PanelError>
      {quiet && !loadError ? <PanelEmpty>现在没有要你关心的事</PanelEmpty> : null}
      {sections.map(renderSection)}
    </PanelLayers>
  )
}
