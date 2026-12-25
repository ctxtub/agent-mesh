// Agent 抽屉的任务标签，和概况里的最近任务。只在标签激活时请求。
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import DataTable from '../../components/DataTable.jsx'
import { EmptyCard, Rows, Section } from '../../components/DetailKit.jsx'
import MeshError from '../../components/MeshError.jsx'
import ModelName from '../../components/ModelName.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Status from '../../components/Status.jsx'
import TaskSource from '../../components/TaskSource.jsx'
import { useMeshes } from '../../hooks/useMeshes.js'
import { useMobileLayout } from '../../hooks/useMobileLayout.js'
import { meshValue } from '../../lib/api.js'
import { fmtRelative, fmtTime } from '../../lib/format.js'
import { mergeConversations } from '../../model/conversation-model.js'
import { modelIdName } from '../../model/model-catalog.js'
import { receivedTaskRange } from './agent-task-history.js'

// 入站任务表：行 key/title/from/to/state/updated/model 与任务页同口径——
// received 结果直接喂 mergeConversations([], meshes)，不手拼列；详情链接沿用任务页
// `#/tasks/<会话 key>` 规则
const TASK_COLS = [
  { key: 'state', label: '状态', width: '13%', render: (c) => <Status domain="task" value={c.state} /> },
  { key: 'from', label: '来源', width: '19%', render: (c) => <TaskSource from={c.from} /> },
  { key: 'title', label: '内容', width: '33%', ellip: true, render: (c) => <span title={c.title}>{c.title}</span> },
  {
    key: 'model',
    label: '模型',
    width: '21%',
    ellip: true,
    mono: true,
    render: (c) => <ModelName model={c.model && modelIdName(c.model)} className="text-ui-caption" />,
  },
  {
    key: 'updated',
    label: '时间',
    width: '14%',
    render: (c) => (
      <span className="fmt" title={fmtTime(c.updated)}>
        {fmtRelative(c.updated)}
      </span>
    ),
  },
]

const taskHref = (c) => `#/tasks/${encodeURIComponent(c.key)}`

function RecentTaskCards({ rows }) {
  return (
    <ul className="record-cards">
      {rows.map((c) => (
        <li key={c.key}>
          <a className="record-card" href={taskHref(c)}>
            <span className="record-card-row">
              <Status domain="task" value={c.state} />
              <span className="shrink-0 text-ui text-muted-foreground">来自</span>
              <TaskSource from={c.from} />
              <time className="record-card-time" title={fmtTime(c.updated)}>
                {fmtRelative(c.updated)}
              </time>
            </span>
            <span className="record-card-task font-medium">{c.title}</span>
            <ModelName model={c.model && modelIdName(c.model)} className="text-ui-caption text-muted-foreground" />
          </a>
        </li>
      ))}
    </ul>
  )
}

function AgentTaskList({ rows, emptyText }) {
  const mobile = useMobileLayout()
  if (!rows.length) return emptyText ? <EmptyCard>{emptyText}</EmptyCard> : null
  if (mobile) return <RecentTaskCards rows={rows} />
  return (
    <Rows>
      <DataTable
        columns={TASK_COLS}
        rows={rows}
        rowKey={(c) => c.key}
        onRowClick={(c) => {
          location.hash = taskHref(c)
        }}
        rowHref={taskHref}
        emptyText={emptyText}
        embedded
        fixed
      />
    </Rows>
  )
}

export function RecentAgentTasks({ row, tick }) {
  const t = useMeshes('tasks', { kind: 'received', agent: row.agent, limit: 20 }, meshValue(row.mesh), tick)
  const rows = useMemo(() => mergeConversations([], t.meshes).slice(0, 5), [t.meshes])
  if (!t.settled && !rows.length) return <PageLoading inline />
  return (
    <>
      <MeshError meshes={t.meshes} />
      {t.error && !rows.length ? <div className="notice error">{t.error}</div> : null}
      <AgentTaskList rows={rows} emptyText={t.meshes.some((m) => m.ok) ? '近期没有任务' : undefined} />
    </>
  )
}

const DAY_MS = 24 * 60 * 60 * 1000
const HISTORY_PAGE_SIZE = 20

export default function AgentTasks({ row, tick }) {
  const mesh = meshValue(row.mesh)
  const agent = row.agent
  const [olderDepth, setOlderDepth] = useState(0)
  const [retry, setRetry] = useState(0)
  const [state, setState] = useState({ recent: null, older: null, loading: true, error: '' })
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick 刷新滚动窗口，retry 重试同一深度
  useEffect(() => {
    let active = true
    const cutoff = Date.now() - DAY_MS
    setState((s) => ({ ...s, loading: true, error: '' }))
    const recent = receivedTaskRange(mesh, agent, { since: cutoff }, Infinity)
    const older = olderDepth ? receivedTaskRange(mesh, agent, { before: cutoff }, olderDepth) : null
    Promise.all([recent, older]).then(
      ([recent, older]) => {
        if (active) setState({ recent, older, loading: false, error: '' })
      },
      (error) => {
        if (active) setState((s) => ({ ...s, loading: false, error: error.message }))
      },
    )
    return () => {
      active = false
    }
  }, [mesh, agent, tick, olderDepth, retry])

  const { recent, older, loading, error } = state
  if (!recent && loading) return <PageLoading inline />
  return (
    <>
      <Section title="近 24 小时" count={recent?.rows.length} href="#/tasks" bare>
        <MeshError meshes={[recent?.source, older?.source].filter(Boolean)} />
        {error && (
          <div className="notice error m-0" role="alert">
            {error}
          </div>
        )}
        {recent && <AgentTaskList rows={recent.rows} emptyText={recent.source.sync?.online === false ? undefined : '近 24 小时没有任务'} />}
      </Section>
      {older && (
        <Section title="更早" count={older.rows.length} bare>
          <AgentTaskList rows={older.rows} emptyText={older.source.sync?.online === false ? undefined : '没有更早的任务'} />
        </Section>
      )}
      <div className="px-4 pt-3">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading || (older?.more === false && !error)}
          onClick={() => {
            if (error) setRetry((n) => n + 1)
            else setOlderDepth((n) => n + HISTORY_PAGE_SIZE)
          }}
        >
          {error ? '重试' : '查看更早'}
        </Button>
      </div>
    </>
  )
}
