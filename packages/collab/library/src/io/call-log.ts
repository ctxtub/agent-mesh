/** 主节点认证转发的调用元数据。仅允许白名单字段越过落盘和观察边界。 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { TOOL_NAME } from '@agent-mesh/contracts/mcp-config'
import { ensure, object } from '@agent-mesh/kernel/errors'

const DAY = 86400000
const SCHEMA = 'mesh.mcp-call/1'
const FAILURES = ['not-available', 'login-required', 'unauthorized', 'http-error', 'timeout', 'canceled', 'too-large', 'bad-response', 'internal'] as const
const outcomes = ['ok', 'tool-error', 'rpc-error', 'denied', 'failed'] as const
type Failure = (typeof FAILURES)[number]
type Outcome = (typeof outcomes)[number]
type Loose = Record<string, any>
export type RelayTrace = { httpStatus?: number; retried?: true; failure?: Failure; errorCode?: number }
type Context = {
  at: string
  durationMs: number
  mcp: { name: string; version: string }
  caller: { node: string; alias?: string; agent: string }
  via: 'local' | 'peer'
}
type Call = Context & {
  method: string
  tool?: string
  argKeys?: string[]
  argsBytes: number
  resultBytes?: number
  outcome: Outcome
  reason?: Failure | 'tool-error' | 'rpc-error' | 'tool-not-allowed'
  errorCode?: number
  httpStatus?: number
  retried?: true
}
export type CallQuery = {
  name: string
  agent?: string
  tool?: string
  outcome?: 'failed-only'
  method?: 'tools/call' | 'all'
  days?: 1 | 7 | 30
  offset?: number
  limit?: number
}

function clean(raw: Call): Call {
  const { at, durationMs, mcp, caller, via, argsBytes, resultBytes, outcome, httpStatus, errorCode } = raw
  ensure(
    typeof at === 'string' &&
      new Date(at).toISOString() === at &&
      Number.isFinite(durationMs) &&
      durationMs >= 0 &&
      typeof mcp.name === 'string' &&
      typeof mcp.version === 'string' &&
      typeof caller.node === 'string' &&
      typeof caller.agent === 'string' &&
      /^[a-z][a-z0-9_-]{0,62}$/.test(caller.agent) &&
      (via === 'local' || via === 'peer') &&
      outcomes.includes(outcome) &&
      Number.isSafeInteger(argsBytes) &&
      argsBytes >= 0,
    'Invalid MCP call',
  )
  const method = typeof raw.method === 'string' && /^[A-Za-z0-9_./-]+$/.test(raw.method) ? raw.method.slice(0, 64) : '?'
  const record: Call = {
    at,
    durationMs,
    mcp: { name: mcp.name, version: mcp.version },
    caller: { node: caller.node, ...(typeof caller.alias === 'string' ? { alias: caller.alias } : {}), agent: caller.agent },
    via,
    method,
    argsBytes,
    outcome,
  }
  if (method === 'tools/call') {
    record.tool = typeof raw.tool === 'string' && TOOL_NAME.test(raw.tool) ? raw.tool : '?'
    record.argKeys = (Array.isArray(raw.argKeys) ? raw.argKeys : [])
      .filter((key) => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key))
      .sort()
      .slice(0, 16)
  }
  if (Number.isSafeInteger(resultBytes) && resultBytes! >= 0) record.resultBytes = resultBytes
  if (outcome === 'failed') record.reason = FAILURES.find((r) => r === raw.reason) ?? 'internal'
  else if (outcome !== 'ok') record.reason = outcome === 'denied' ? 'tool-not-allowed' : outcome
  if ((outcome === 'rpc-error' || outcome === 'failed') && Number.isSafeInteger(errorCode)) record.errorCode = errorCode
  if (outcome !== 'denied') {
    if (Number.isInteger(httpStatus) && httpStatus! >= 100 && httpStatus! <= 599) record.httpStatus = httpStatus
    if (raw.retried === true) record.retried = true
  }
  return record
}

function replies(messages: unknown[]) {
  const byId = new Map<unknown, Loose>()
  for (const m of messages) {
    if (object(m) && m.id !== undefined && ('result' in m || 'error' in m)) byId.set(m.id, m)
  }
  return byId
}

const bytes = (value: unknown) => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value)))
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
type Stored = Call & { schema: string }

export class McpCallLog {
  readonly dir: string
  #cache = new Map<string, { size: number; mtimeMs: number; rows: Stored[] }>()
  #nextDiagnostic = 0

  constructor(
    { stateDir }: { stateDir: string },
    private report?: () => void,
  ) {
    this.dir = join(stateDir, 'mcp-calls')
  }

  /** 校验整条消息时把每个 params 单独计量，外层用等位置的 null 占位。仅适用于已解码的 JSON。 */
  measure(message: unknown, sizes: WeakMap<object, number>) {
    let adjustment = 0
    const envelope = (item: unknown) => {
      if (!object(item) || item.params === undefined) return item
      const size = bytes(item.params)
      sizes.set(item, size)
      adjustment += size - 4 // JSON null 占 4 字节。
      return { ...item, params: null }
    }
    const outer = Array.isArray(message) ? message.map(envelope) : envelope(message)
    return bytes(outer) + adjustment
  }

  append(event: Call) {
    const record = { schema: SCHEMA, ...clean(event) }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const dir = lstatSync(this.dir)
    ensure(dir.isDirectory(), 'Invalid MCP call directory')
    if ((dir.mode & 0o777) !== 0o700) chmodSync(this.dir, 0o700)
    const file = join(this.dir, `${record.at.slice(0, 10)}.jsonl`)
    const fd = openSync(file, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const stat = fstatSync(fd)
      ensure(stat.isFile() && stat.nlink === 1, 'Invalid MCP call file')
      if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
      appendFileSync(fd, `${JSON.stringify(record)}\n`)
    } finally {
      closeSync(fd)
    }
    this.#cache.delete(file)
    return record
  }

  /** 一批只建一次回复索引。id 仅在内存中关联，拒绝项不继承同批上游状态。 */
  record(context: Context, message: unknown, denied: unknown[], messages: unknown[], trace: RelayTrace, sizes: WeakMap<object, number>) {
    const blocked = replies(denied)
    const upstream = replies(messages)
    for (const request of Array.isArray(message) ? message : [message]) {
      if (!object(request) || request.id === undefined || request.method === undefined) continue
      try {
        const params = object(request.params) ? request.params : {}
        const local = blocked.get(request.id)
        const response = local ?? upstream.get(request.id)
        const outcome = local
          ? 'denied'
          : trace.failure || !response
            ? 'failed'
            : 'error' in response
              ? 'rpc-error'
              : response.result?.isError === true
                ? 'tool-error'
                : 'ok'
        this.append({
          ...context,
          method: request.method as string,
          tool: params.name as string,
          argKeys: object(params.arguments) ? Object.keys(params.arguments) : [],
          argsBytes: sizes.get(request) ?? 0,
          outcome,
          reason: trace.failure,
          errorCode: outcome === 'rpc-error' ? response?.error?.code : trace.errorCode,
          resultBytes: response ? bytes('error' in response ? response.error : response.result) : undefined,
          httpStatus: trace.httpStatus,
          retried: trace.retried,
        })
      } catch {
        const now = Date.now()
        if (now >= this.#nextDiagnostic) {
          this.#nextDiagnostic = now + 3600000
          try {
            this.report?.()
          } catch {
            /* 诊断失败也不能改变转发结果。 */
          }
        }
      }
    }
  }

  files(): string[] {
    const dir = lstatSync(this.dir, { throwIfNoEntry: false })
    if (!dir) return []
    ensure(dir.isDirectory(), 'Invalid MCP call directory')
    return readdirSync(this.dir, { withFileTypes: true })
      .filter(({ name }) => {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) return false
        const day = name.slice(0, 10)
        const ms = Date.parse(day)
        return Number.isFinite(ms) && dayOf(ms) === day
      })
      .filter((entry) => entry.isFile())
      .map(({ name }) => join(this.dir, name))
      .sort()
  }

  sweep(retentionDays: number, now = Date.now(), limit = 500) {
    const cutoff = dayOf(now - retentionDays * DAY)
    let removed = 0
    for (const file of this.files()) {
      if (removed >= limit || basename(file, '.jsonl') >= cutoff) break
      unlinkSync(file)
      this.#cache.delete(file)
      removed++
    }
    return removed
  }

  #read(file: string, ended: boolean) {
    const { size, mtimeMs } = lstatSync(file)
    const cached = this.#cache.get(file)
    if (ended && cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.rows
    const rows: Stored[] = []
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.pop() // 最后一个换行之后可能还在写。
    for (const line of lines) {
      try {
        const row = JSON.parse(line)
        if (row?.schema === SCHEMA) rows.push({ schema: SCHEMA, ...clean(row) })
      } catch {
        /* 单行损坏只丢弃该行。 */
      }
    }
    if (ended) this.#cache.set(file, { size, mtimeMs, rows })
    return rows
  }

  query({ name, agent, tool, outcome, method = 'tools/call', days = 7, offset = 0, limit = 50 }: CallQuery, now = Date.now()) {
    const since = new Date(now - days * DAY).toISOString()
    const recent = new Date(now - DAY).toISOString()
    const until = new Date(now).toISOString()
    const matches: Stored[] = []
    const durations: number[] = []
    let failed = 0
    const files = new Set(this.files())
    for (const file of this.#cache.keys()) if (!files.has(file)) this.#cache.delete(file)
    for (const file of files) {
      const day = basename(file, '.jsonl')
      if (day < since.slice(0, 10) || day > until.slice(0, 10)) continue
      for (const row of this.#read(file, day < until.slice(0, 10))) {
        if (row.mcp.name !== name || row.at < since || row.at > until) continue
        if (row.method === 'tools/call' && row.at >= recent) {
          durations.push(row.durationMs)
          if (row.outcome !== 'ok') failed++
        }
        if (method !== 'all' && row.method !== method) continue
        if (agent && agent !== `${row.caller.node}/${row.caller.agent}`) continue
        if (tool && tool !== row.tool) continue
        if (outcome === 'failed-only' && row.outcome === 'ok') continue
        matches.push(row)
      }
    }
    matches.reverse().sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0))
    durations.sort((a, b) => a - b)
    const count = durations.length
    const medianMs = count ? (durations[Math.floor((count - 1) / 2)] + durations[Math.floor(count / 2)]) / 2 : null
    const summary = { count, failed, medianMs, p95Ms: durations[Math.ceil(count * 0.95) - 1] ?? null }
    return { items: matches.slice(offset, offset + limit), total: matches.length, summary }
  }
}
