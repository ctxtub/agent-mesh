/** 委派命令里需要组合多步的处理过程。 */
import { TASK_LIST_STATES } from '@agent-mesh/contracts/commands'
import type { Scope } from '@agent-mesh/host/scopes'
import { sleep } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { Delegations } from './delegation.ts'
import { compactEnvelope, delegationDisposition, listEnvelope } from './envelope.ts'
import type { Inbox } from './inbox.ts'
import { isTransientObservationError } from './observation.ts'
import { ownsRecord } from './scope-owner.ts'

type Loose = Record<string, any>

const TASK_LIST_MAX_BYTES = 1_500_000

/** 附带过程步骤（args.steps）。 */
async function withSteps(delegations: Delegations, scope: Scope, args: Loose, result: Loose, signal?: AbortSignal): Promise<Loose> {
  if (args.steps === undefined) return result
  return { ...result, ...(await delegations.steps(scope, args, signal)) }
}

export async function respondApproval(delegations: Delegations, inbox: Inbox, scope: Scope, args: Loose): Promise<unknown> {
  const record = delegations.owned(scope, args.ref)
  ensure(record.remoteTaskId, 'Task identity missing')
  const receipt = await delegations.rpc(record, 'mesh.approval.respond', { taskId: record.remoteTaskId, approvalId: args.approvalId, decision: args.decision })
  inbox.acknowledgeApproval(record.id, args.approvalId)
  return receipt
}

export async function getTask(delegations: Delegations, scope: Scope, args: Loose): Promise<Loose> {
  ensure(args.refresh === undefined || typeof args.refresh === 'boolean', 'refresh must be a boolean')
  ensure(args.compact === undefined || typeof args.compact === 'boolean', 'compact must be a boolean')
  const result = await delegations.get(scope, args.ref, args.refresh !== false)
  return withSteps(delegations, scope, args, args.compact ? compactEnvelope(result) : result)
}

/** 等到任务离开 pending 或超时；刷新时的临时传输失败改用本地记录，继续等。 */
export async function waitTask(delegations: Delegations, scope: Scope, args: Loose, signal: AbortSignal): Promise<Loose> {
  ensure(args.compact === undefined || typeof args.compact === 'boolean', 'compact must be a boolean')
  const start = Date.now()
  const deadline = start + integer(args.timeoutMs, 30000, 0, 600000)
  try {
    for (;;) {
      let result: Loose
      try {
        result = await delegations.get(scope, args.ref, true, signal)
      } catch (error) {
        if (signal.aborted || !isTransientObservationError(error)) throw error
        result = await delegations.get(scope, args.ref, false)
      }
      if (result.disposition !== 'pending' || Date.now() >= deadline)
        return await withSteps(delegations, scope, args, args.compact ? compactEnvelope(result) : result, signal)
      const interval = Date.now() - start < 30000 ? 1000 : 5000
      await sleep(Math.min(interval, Math.max(1, deadline - Date.now())), signal)
    }
  } catch (error) {
    if (signal.aborted) throw new MeshError(-32050, 'Task wait cancelled', 'CANCELLED')
    throw error
  }
}

/** 按最后活动时间倒序；单页同时受条数和字节数限制，至少返回一条。 */
export function listTasks(delegations: Delegations, store: Store, scope: Scope, args: Loose): Loose {
  const limit = integer(args.limit, 20, 1, 200)
  const cursor = integer(args.cursor, 0, 0, Number.MAX_SAFE_INTEGER)
  const state = args.state === undefined ? undefined : str(args.state, 'state', 32)
  if (state !== undefined && !TASK_LIST_STATES.includes(state)) throw new MeshError(-32602, 'Invalid task state')
  const sorted = (store.all('delegations') as Loose[])
    .filter((d) => ownsRecord(scope, d) && (state === undefined || delegationDisposition(d) === state))
    .sort((a, b) => (b.lastActivityAt ?? b.created ?? 0) - (a.lastActivityAt ?? a.created ?? 0) || b.id.localeCompare(a.id))
  const items: Loose[] = []
  let bytes = 2 // 数组的方括号
  let truncated = false
  for (const record of sorted.slice(cursor, cursor + limit)) {
    const item = listEnvelope(delegations.envelope(record))
    bytes += Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0)
    if (bytes > TASK_LIST_MAX_BYTES) {
      truncated = true
      if (items.length) break
    }
    items.push(item)
  }
  const total = sorted.length
  const next = cursor + items.length
  return { items, total, hasMore: next < total, ...(next < total ? { nextCursor: next } : {}), ...(truncated ? { truncated: true } : {}) }
}

export function taskEvents(delegations: Delegations, store: Store, scope: Scope, args: Loose): Loose {
  const record = delegations.owned(scope, args.ref)
  const cursor = integer(args.cursor, 0, 0, Number.MAX_SAFE_INTEGER)
  const events = store.events(`out:${record.id}`, cursor)
  return { events, nextCursor: events.at(-1)?.seq ?? cursor, disposition: delegationDisposition(record) }
}
