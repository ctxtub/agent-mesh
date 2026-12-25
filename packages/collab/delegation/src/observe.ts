/** 观察段 tasks / task / events，以及 info 段里本节点的 Agent 与调用方。 */
import type { Host, NodeIdentity } from '@agent-mesh/host'
import { budgetMark, pageByBytes } from '@agent-mesh/host/paging'
import { bucketStates, containsAny, promptOf, S, stateBucket, TASK_BUCKETS, type TaskBucket } from '@agent-mesh/kernel/a2a'
import { ensure, integer, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { Delegations } from './delegation.ts'
import type { AgentDirectory } from './directory.ts'
import { delegationDisposition } from './envelope.ts'

type Loose = Record<string, any>

/** 观察可以读取全部委派。 */
const OBSERVE_SCOPE = { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }
/** 控制台 Agent 卡片的任务统计窗口。 */
const INFO_TASK_STATS_WINDOW_MS = 24 * 3600 * 1000

const taskStats = (byState: Record<string, number>): Loose => {
  const count = (...states: string[]): number => states.reduce((sum, state) => sum + (byState[state] ?? 0), 0)
  return {
    total: Object.values(byState).reduce((sum, n) => sum + n, 0),
    completed: count(S.COMPLETED),
    failed: count(S.FAILED, S.REJECTED),
    canceled: count(S.CANCELED),
    working: count(S.SUBMITTED, S.WORKING, S.INPUT_REQUIRED, S.AUTH_REQUIRED),
  }
}

export async function observeAgents(directory: AgentDirectory, mesh: Host): Promise<Loose> {
  const { nodeId } = mesh.node
  const stats = mesh.store.taskStatsSince(Date.now() - INFO_TASK_STATS_WINDOW_MS)
  const agents: Loose[] = await Promise.all(
    directory.localIds().map(async (id) => ({ ...(await directory.local(id, mesh.signal)), tasks24h: taskStats(stats.get(id) ?? {}) })),
  )
  // 只发起任务的调用方只带身份字段，供控制台取图标；不参与可用性判断。
  const receivers = new Set(directory.localIds())
  const callers = Object.entries(mesh.config.agents as Record<string, Loose>)
    .filter(([id, cfg]) => !receivers.has(id) && typeof cfg?.plugin === 'string')
    .map(([id, { plugin, connector, host }]) => ({
      agentRef: { nodeId, agentId: id },
      plugin,
      connector,
      ...(typeof host === 'string' ? { host } : {}),
    }))
  return { agents, callers }
}

/** 委派的排序时间：创建时刻与远端任务状态时刻取较大者。 */
const delegationTime = (d: Loose): number => Math.max(d.created ?? 0, Date.parse(d.task?.status?.timestamp ?? 0) || 0)

const toIso = (v: unknown): string | null => {
  if (!v) return null
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

/** 节点名及去掉 `-primary` 后缀的写法；控制台按后者显示和筛选。 */
const nodeNames = (...names: unknown[]): string[] => names.flatMap((n) => (typeof n === 'string' && n ? [n, n.replace(/-primary$/, '').trim()] : []))

/** 委派在列表里的一行，连同筛选和排序要用的时间。正文很大，列表只留这些字段。 */
const delegationRow = (d: Loose): { time: number; item: Loose } => ({
  time: delegationTime(d),
  item: {
    delegationRef: `delegation:${d.id}`,
    target: d.target,
    source: d.source ?? null,
    conversation: d.conversation,
    disposition: delegationDisposition(d),
    phase: d.phase,
    taskState: d.task?.status?.state ?? null,
    updatedAt: d.task?.status?.timestamp ?? null,
    error: d.error ?? null,
    taskId: d.task?.id ?? null,
    remoteContextId: d.remoteContextId ?? null,
    parentTaskId: d.parentTaskId ?? null,
    model: d.model?.id ?? (typeof d.model === 'string' ? d.model : null),
    createdAt: toIso(d.created ?? d.createdAt),
    prompt: promptOf(d.task?.history),
  },
})

/** total 为筛选后总数；按字节截断时另带 nextCursor，与 nextOffset 同值。 */
const taskPageResult = (kind: string, total: number, all: Loose[], offset: number): Loose => {
  const page = pageByBytes(all)
  const next = offset + page.items.length
  return {
    kind,
    total,
    items: page.items,
    ...(next < total ? { nextOffset: next } : {}),
    ...(page.truncated ? { nextCursor: next, truncated: budgetMark(page.items.length) } : {}),
  }
}

/** kind 为 received 时查任务表，为 delegated 时查发出的委派；各筛选条件取交集，bucket 按本侧记录自己的状态判断。 */
export function observeTasks(p: Loose, { store, node }: { store: Store; node: NodeIdentity }): Loose {
  const limit = integer(p.limit, 50, 1, 200)
  const offset = integer(p.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const bucket = p.bucket !== undefined ? (str(p.bucket, 'bucket', 16) as TaskBucket) : undefined
  if (bucket !== undefined) ensure(TASK_BUCKETS.includes(bucket), `bucket must be one of ${TASK_BUCKETS.join(', ')}`)
  const targetNode = p.targetNode !== undefined ? str(p.targetNode, 'targetNode', 128) : undefined
  const targetAgent = p.targetAgent !== undefined ? str(p.targetAgent, 'targetAgent', 128) : undefined
  const since = p.since !== undefined ? integer(p.since, 0, 0, Number.MAX_SAFE_INTEGER) : undefined
  const needle = p.q !== undefined ? str(p.q, 'q', 256).trim().toLowerCase() : ''
  const localNames = nodeNames(node.nodeId, node.alias)
  if (p.kind === 'received') {
    const before = p.before !== undefined ? integer(p.before, 0, 0, Number.MAX_SAFE_INTEGER) : undefined
    const agent = p.agent !== undefined ? str(p.agent, 'agent', 128) : undefined
    // 收到的任务目标就是本节点；agent 与 targetAgent 查的是同一列。
    if (targetNode !== undefined && !localNames.includes(targetNode)) return taskPageResult('received', 0, [], offset)
    if (agent !== undefined && targetAgent !== undefined && agent !== targetAgent) return taskPageResult('received', 0, [], offset)
    // q 命中本节点名时每一行都符合，不必逐行扫描。
    const scan = needle && !containsAny(needle, localNames) ? needle : undefined
    const rowAgent = targetAgent ?? agent
    const page = store.taskPage({
      ...(p.state !== undefined ? { state: p.state } : {}),
      ...(bucket !== undefined ? { states: bucketStates(bucket) } : {}),
      ...(rowAgent !== undefined ? { agent: rowAgent } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(scan !== undefined ? { q: scan } : {}),
      limit,
      offset,
    })
    return taskPageResult('received', page.total, page.items, offset)
  }
  ensure(p.kind === 'delegated', 'kind must be received or delegated')
  if (p.state !== undefined) str(p.state, 'state', 64)
  const matches = ({ time, item }: { time: number; item: Loose }): boolean =>
    (p.state === undefined || item.disposition === p.state) &&
    (bucket === undefined || stateBucket(item.disposition) === bucket) &&
    (targetNode === undefined || nodeNames(item.target?.nodeId, item.target?.alias).includes(targetNode)) &&
    (targetAgent === undefined || (item.target?.agentId ?? item.target?.agent) === targetAgent) &&
    (since === undefined || time >= since) &&
    (!needle ||
      containsAny(needle, [
        item.prompt,
        item.taskId,
        item.delegationRef,
        item.source?.agentId,
        item.source?.alias,
        item.source?.nodeId,
        // 委派都从本节点发出：来源缺少节点信息时，来源节点即本节点。
        ...(item.source?.alias || item.source?.nodeId ? [] : localNames),
        item.target?.agentId,
        item.target?.agent,
        item.target?.nodeId,
        item.target?.alias,
      ]))
  const rows = [...store.derived('delegations', delegationRow).values()].filter(matches).sort((a, b) => b.time - a.time)
  const items = rows.slice(offset, offset + limit).map(({ item }) => ({ ...item }))
  return taskPageResult('delegated', rows.length, items, offset)
}

/** 带 ref 时返回发出的委派，带 taskId 时返回收到的任务。 */
export function observeTask(delegations: Delegations, store: Store, p: Loose): Loose {
  if (p.ref !== undefined) return { kind: 'delegated', ...delegations.envelope(delegations.owned(OBSERVE_SCOPE, str(p.ref, 'ref', 128))) }
  const row = ensure(store.task(str(p.taskId, 'taskId', 256)), 'Task not found', -32001) as NonNullable<ReturnType<Store['task']>>
  return {
    kind: 'received',
    id: row.id,
    agent: row.agent,
    owner: row.owner,
    contextId: row.context,
    updated: new Date(row.updated).toISOString(),
    task: row.value,
  }
}

export function observeEvents(delegations: Delegations, store: Store, p: Loose): Loose {
  const cursor = integer(p.cursor, 0, 0, Number.MAX_SAFE_INTEGER)
  const task = p.ref !== undefined ? `out:${delegations.owned(OBSERVE_SCOPE, str(p.ref, 'ref', 128)).id}` : str(p.taskId, 'taskId', 256)
  const { items: events, truncated } = pageByBytes(store.events(task, cursor))
  return { events, nextCursor: events.at(-1)?.seq ?? cursor, ...(truncated ? { truncated: budgetMark(events.length) } : {}) }
}
