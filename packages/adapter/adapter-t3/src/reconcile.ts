import type { ReconcileObservation, ReconcileRequest } from '@agent-mesh/contracts/driver'
import { object } from '@agent-mesh/kernel/errors'
import { ActivityCollector, activityId, activityItemId } from './activity.ts'
import { pendingRuns } from './auth.ts'
import type { Target } from './health.ts'
import { type McpCredential, T3_ORIGIN, T3McpClient } from './mcp-client.ts'
import { activeStates, incomplete, localItem, type RunReceipt, readThread, resultFor, runtimeId, terminalStates, threadMatches } from './result.ts'

const MAX_CONTINUATION_HOPS = 8

async function followContinuation(client: T3McpClient, receipt: RunReceipt, runId: string, target: Target, signal: AbortSignal) {
  const threadId = receipt.runtimeSessionId
  const visited = new Set([receipt.runtimeTurnId])
  let current = receipt
  for (let hop = 0; hop < MAX_CONTINUATION_HOPS; hop++) {
    // A host-authored point item links the source run to its successor even if
    // an unrelated turn ran in the same thread. Never infer from latestRunId.
    const itemId = `turn-item:message:${encodeURIComponent(`message:restart-continuation:${current.runtimeTurnId}`)}`
    const page = await readThread(client, threadId, signal, { view: 'messages', itemId, limit: 1, runLimit: 50, maxCharsPerItem: 1 })
    const [item] = page.items
    if (
      !threadMatches(page.thread, target) ||
      page.items.length !== 1 ||
      !object(item) ||
      !runtimeId(item.runId) ||
      visited.has(item.runId) ||
      !localItem(item, { ...current, runtimeTurnId: item.runId }) ||
      item.itemId !== itemId ||
      item.type !== 'notification' ||
      item.createdBy !== null ||
      item.creationSource !== null ||
      typeof item.position !== 'number' ||
      !Number.isSafeInteger(item.position) ||
      item.position < 0 ||
      !page.runs.some((row) => object(row) && row.runId === item.runId && row.providerInstanceId === target.t3InstanceId)
    )
      incomplete()
    current = { ...current, runtimeTurnId: item.runId, reference: { ...current.reference, continuationPosition: item.position } }
    if (current.runtimeTurnId === runId) return current
    visited.add(current.runtimeTurnId)
  }
  return incomplete()
}

export async function observeRun(client: T3McpClient, receipt: RunReceipt, target: Target, signal: AbortSignal, timeoutMs: number) {
  const reply = await client.call(
    't3_thread_wait',
    {
      threadId: receipt.runtimeSessionId,
      runId: receipt.runtimeTurnId,
      timeoutMs,
    },
    signal,
  )
  if (
    !object(reply) ||
    reply.threadId !== receipt.runtimeSessionId ||
    !runtimeId(reply.runId) ||
    typeof reply.timedOut !== 'boolean' ||
    typeof reply.status !== 'string' ||
    !(activeStates.has(reply.status) || terminalStates.has(reply.status))
  )
    incomplete()
  if (reply.runId !== receipt.runtimeTurnId) receipt = await followContinuation(client, receipt, reply.runId, target, signal)
  const status = reply.status
  const active = activeStates.has(status)
  // T3 can report a terminal status while it is still creating the next run.
  return { receipt, status: reply.timedOut && !active ? 'running' : status, interruptible: active, settled: !reply.timedOut && !active }
}

export async function interrupt(client: T3McpClient, receipt: RunReceipt, signal: AbortSignal) {
  // Acknowledge the request only. The exact run's wait/read evidence determines the outcome.
  try {
    await client.call('t3_thread_interrupt', { threadId: receipt.runtimeSessionId, runId: receipt.runtimeTurnId }, signal)
  } catch {
    signal.throwIfAborted()
    // The interrupt can race completion. Query the same run before deciding.
  }
}

async function locate(client: T3McpClient, request: ReconcileRequest, target: Target) {
  const threadId = request.receipt?.runtimeSessionId ?? request.operation.runtimeSessionId
  if (!threadId) return
  const page = await readThread(client, threadId, request.signal, { view: 'messages', limit: 1, runLimit: 50 })
  if (!threadMatches(page.thread, target)) return
  const receipt = request.receipt
  if (receipt?.runtimeTurnId) {
    const run = page.runs.find((row) => object(row) && row.runId === receipt.runtimeTurnId)
    if (run && run.providerInstanceId !== target.t3InstanceId) return
    // wait can find the exact run even when it is outside recentRuns.
    return { ...receipt, runtimeTurnId: receipt.runtimeTurnId }
  }
  // A host-returned message ID can locate a queued run. requestKey alone does
  // not establish the original authorization namespace or provider acceptance.
  const messageId = receipt?.reference?.messageId
  if (typeof messageId !== 'string') return
  let beforePosition: number | undefined
  for (let n = 0; n < 100; n++) {
    const items = await readThread(client, threadId, request.signal, {
      view: 'messages',
      limit: 100,
      ...(beforePosition === undefined ? {} : { beforePosition }),
    })
    const item = items.items.find(
      (row) =>
        object(row) &&
        row.messageId === messageId &&
        row.type === 'user_message' &&
        row.sourceThreadId === threadId &&
        row.visibility === 'local' &&
        row.creationSource === 'mcp',
    )
    if (item && typeof item.runId === 'string' && item.runId.length <= 256)
      return {
        ...receipt,
        runtimeSessionId: threadId,
        runtimeTurnId: item.runId,
        reference: {
          ...receipt?.reference,
          ...(typeof item.position === 'number' && Number.isSafeInteger(item.position) && item.position >= 0 ? { messagePosition: item.position } : {}),
        },
      }
    if (item || !items.hasMore) return
    const next = items.earlierPosition
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0 || (beforePosition !== undefined && next >= beforePosition)) return
    beforePosition = next
  }
}

export async function reconcileRun(
  client: T3McpClient,
  request: ReconcileRequest,
  target: Target,
  secrets: string[],
  agy: boolean,
  diagnose?: (error: unknown) => void,
): Promise<ReconcileObservation> {
  const located = await locate(client, request, target)
  if (!located) return { state: 'unknown', reason: 'Host run could not be located from verified dispatch references' }
  let observed = await observeRun(client, located, target, request.signal, 1)
  if (observed.interruptible && request.cancelIntent) {
    await interrupt(client, observed.receipt, request.signal)
    observed = await observeRun(client, observed.receipt, target, request.signal, 1000)
  }
  const { receipt, status } = observed
  const source = request.transcript
  let finalItem: string | undefined
  // Outcome and cancellation evidence get the full probe budget first.
  const result = !observed.settled
    ? undefined
    : await resultFor(client, receipt, status, Boolean(request.cancelIntent), request.signal, secrets, agy, diagnose, (id) => {
        finalItem = id
      })
  const key = activityId(request.executionId, receipt.runtimeTurnId, null)
  const observation: ReconcileObservation = result
    ? {
        state: 'settled',
        receipt,
        result: { ...result, ...(result.state === 'completed' ? { transcriptFinal: { id: finalItem ? activityItemId(key, finalItem) : undefined } } : {}) },
      }
    : { state: 'active', receipt }
  if (!source || source.deadline - performance.now() <= 750) return observation
  try {
    const collector = new ActivityCollector(request.executionId, receipt, source.continuation, source.read)
    const events = new Map<string, unknown>()
    // Leave room for the MCP session close and the engine's synchronous write.
    await collector.collect(client, target, status, request.signal, secrets, (row) => events.set(`${row.type}:${row.id}`, row), {
      deadline: source.deadline - 650,
      finalItem,
      resume: request.operation.kind === 'resume',
      diagnose,
    })
    return { ...observation, transcript: { events: [...events.values()], continuation: result ? undefined : collector } }
  } catch {
    return observation
  }
}

export async function verifyPendingRuns(
  stateDir: string,
  oldGeneration: string,
  candidate: McpCredential,
  agents: Record<string, Target>,
  signal: AbortSignal,
  origin = T3_ORIGIN,
): Promise<boolean> {
  const rows = pendingRuns(stateDir, oldGeneration)
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  let settled = true
  for (const row of rows) {
    bounded.throwIfAborted()
    if (
      !object(row) ||
      typeof row.agent !== 'string' ||
      !Object.hasOwn(agents, row.agent) ||
      !object(row.receipt) ||
      typeof row.receipt.runtimeSessionId !== 'string' ||
      typeof row.receipt.runtimeTurnId !== 'string'
    ) {
      settled = false
      continue
    }
    const target = agents[row.agent]
    const receipt = { runtimeSessionId: row.receipt.runtimeSessionId, runtimeTurnId: row.receipt.runtimeTurnId }
    const client = new T3McpClient(origin, candidate)
    try {
      const { thread } = await readThread(client, receipt.runtimeSessionId, bounded, { view: 'messages', limit: 1, runLimit: 1 })
      if (!threadMatches(thread, target) || !(await observeRun(client, receipt, target, bounded, 1)).settled) settled = false
    } catch {
      settled = false
    } finally {
      await client.close()
    }
  }
  // Read access does not establish permission to interrupt an active old run.
  return settled
}
