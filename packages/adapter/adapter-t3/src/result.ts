import type { DispatchReceipt, ReconciledResult } from '@agent-mesh/contracts/driver'
import { object } from '@agent-mesh/kernel/errors'
import { sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'
import type { Target } from './health.ts'
import { T3Error, type T3McpClient } from './mcp-client.ts'
import { timestamp } from './models.ts'

const MAX_PAGES = 100
const MAX_TEXT_BYTES = 1024 * 1024
export const activeStates = new Set(['preparing', 'queued', 'starting', 'running', 'waiting'])
export const terminalStates = new Set(['completed', 'failed', 'rolled_back', 'interrupted', 'cancelled'])
export type RunReceipt = DispatchReceipt & { runtimeTurnId: string }

export function runtimeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f]/.test(value)
}

export function threadMatches(thread: Record<string, unknown>, target: Target) {
  return thread.projectId === target.t3ProjectId && thread.providerInstanceId === target.t3InstanceId
}

export function incomplete(): never {
  throw new T3Error('tools', 'Host returned incomplete or mismatched run evidence')
}

export async function readThread(client: T3McpClient, threadId: string, signal: AbortSignal, args: Record<string, unknown> = {}) {
  const page = await client.call('t3_thread_read', { threadId, ...args }, signal)
  if (
    !object(page) ||
    !object(page.thread) ||
    page.thread.threadId !== threadId ||
    !Array.isArray(page.recentRuns) ||
    !Array.isArray(page.items) ||
    typeof page.hasMore !== 'boolean'
  )
    incomplete()
  return {
    earlierPosition: page.earlierPosition,
    nextPosition: page.nextPosition,
    thread: page.thread,
    runs: page.recentRuns,
    items: page.items,
    hasMore: page.hasMore,
  }
}

export function localItem(item: unknown, receipt: RunReceipt): item is Record<string, unknown> {
  return (
    object(item) &&
    item.runId === receipt.runtimeTurnId &&
    item.sourceThreadId === receipt.runtimeSessionId &&
    item.visibility === 'local' &&
    !item.subagentId &&
    !item.senderThreadId
  )
}

async function readText(client: T3McpClient, receipt: RunReceipt, view: string, item: Record<string, unknown>, signal: AbortSignal) {
  if (typeof item.itemId !== 'string' || typeof item.text !== 'string') incomplete()
  let text = item.text
  let offset = 0
  for (let n = 0; item.textTruncated === true; n++) {
    const next = item.nextTextOffset
    if (n >= MAX_PAGES || typeof next !== 'number' || !Number.isSafeInteger(next) || next <= offset) incomplete()
    offset = next
    const page = await readThread(client, receipt.runtimeSessionId, signal, { view, itemId: item.itemId, textOffset: offset, maxCharsPerItem: 20_000 })
    const chunk = page.items.find((value) => object(value) && value.itemId === item.itemId)
    if (!localItem(chunk, receipt) || chunk.type !== item.type || typeof chunk.text !== 'string' || typeof chunk.textTruncated !== 'boolean') incomplete()
    item = chunk
    text += chunk.text
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) incomplete()
  }
  if (item.textTruncated !== false) incomplete()
  return text
}

async function lastText(client: T3McpClient, receipt: RunReceipt, view: 'messages' | 'activity', signal: AbortSignal, selected?: (id: string) => void) {
  let beforePosition: number | undefined
  for (let n = 0; n < MAX_PAGES; n++) {
    const page = await readThread(client, receipt.runtimeSessionId, signal, {
      view,
      limit: 50,
      maxCharsPerItem: 20_000,
      ...(beforePosition === undefined ? {} : { beforePosition }),
    })
    const type = view === 'messages' ? 'assistant_message' : 'error'
    // A T3 page can list its items in chronological order.
    const candidates = page.items.filter(
      (item): item is Record<string, unknown> => localItem(item, receipt) && item.type === type && (view !== 'messages' || item.createdBy === 'agent'),
    )
    if (candidates.some((item) => typeof item.position !== 'number' || !Number.isSafeInteger(item.position))) incomplete()
    candidates.sort((a, b) => Number(b.position) - Number(a.position))
    for (const item of candidates) {
      if (item.textTruncated === true || (typeof item.text === 'string' && item.text.trim())) {
        const text = await readText(client, receipt, view, item, signal)
        if (text.trim()) {
          if (typeof item.itemId === 'string') selected?.(item.itemId)
          return text
        }
      }
    }
    if (!page.hasMore) return ''
    const next = page.earlierPosition
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0 || (beforePosition !== undefined && next >= beforePosition)) incomplete()
    beforePosition = next
  }
  return incomplete()
}

function withResetTime(error: string, completedAt: unknown) {
  const match = /\bResets in\s+(?=\d)(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?\b/i.exec(error)
  if (!match || !match.slice(1).some(Boolean)) return error
  const [, hours = '0', minutes = '0', seconds = '0'] = match
  const duration = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000
  const at = timestamp(completedAt)
  if (!(duration > 0 && duration <= 7 * 86400_000) || !Number.isFinite(at)) return error
  const end = match.index + match[0].trimEnd().length
  return `${error.slice(0, end)} (resets at ${new Date(at + duration).toISOString()})${error.slice(end)}`
}

export async function resultFor(
  client: T3McpClient,
  receipt: RunReceipt,
  status: string,
  canceled: boolean,
  signal: AbortSignal,
  secrets: string[],
  agy: boolean,
  diagnose?: (error: unknown) => void,
  selected?: (id: string) => void,
): Promise<ReconciledResult> {
  const safe = (text: string) =>
    sanitize(
      secrets
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
        .reduce((clean, secret) => clean.split(secret).join('[REDACTED]'), text),
    )
  if (status === 'completed') {
    const text = safe(await lastText(client, receipt, 'messages', signal, selected))
    if (!text) diagnose?.(new Error('Host completed without assistant text'))
    return { state: 'completed', text }
  }
  if (status === 'interrupted' || status === 'cancelled')
    return canceled ? { state: 'canceled', text: '' } : { state: 'failed', reason: 'INTERRUPTED', text: '' }
  if (status !== 'failed' && status !== 'rolled_back') return incomplete()
  let hostError = safe(await lastText(client, receipt, 'activity', signal))
  if (hostError && agy) {
    const page = await readThread(client, receipt.runtimeSessionId, signal, { view: 'activity', limit: 1, runLimit: 50 })
    const run = page.runs.find((row) => object(row) && row.runId === receipt.runtimeTurnId)
    hostError = withResetTime(hostError, run?.completedAt)
  }
  return { state: 'failed', text: '', ...(hostError ? { hostError: truncateUtf8(hostError, 2048).text } : {}) }
}
