import { createHash } from 'node:crypto'
import type { DispatchReceipt } from '@agent-mesh/contracts/driver'
import { omitTranscriptBinary } from '@agent-mesh/contracts/transcript'
import { object } from '@agent-mesh/kernel/errors'
import { sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'
import { activityDisplay, DELEGATE_TOOL } from './display.ts'
import type { Target } from './health.ts'
import type { T3McpClient } from './mcp-client.ts'
import { activeStates, incomplete, localItem, readThread, threadMatches } from './result.ts'

const PAGE_SIZE = 30
const PREFIX = 1000
const TEXT_BYTES = 8192
const ARG_BYTES = 512
const MAX_ITEMS = 512
const MAX_REQUESTS = 1024
const ACTIVE_PAGES = 4
const FINAL_PAGES = 8
const SWEEP_MS = 2000
const MAX_CONCURRENT = 4
const MAX_QUEUE = 64

type Receipt = DispatchReceipt & { runtimeTurnId: string }
type Row = Record<string, unknown>
type Page = Awaited<ReturnType<typeof readThread>>
type Snapshot = { updated: number; digest: string; coverage: number }
type Projection = { type: string; data: Row; truncated?: boolean }
// T3 embeds escaped references in native input item IDs (446 characters in OAuth capture).
const itemId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024
const position = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const version = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : NaN)
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('base64url')
const waitingTypes = new Set(['approval_request', 'user_input_request'])
const terminalToolStates = new Set(['completed', 'failed', 'interrupted', 'cancelled'])
const toolNames = new Map([
  ['command_execution', '命令执行'],
  ['dynamic_tool', '工具调用'],
  ['file_change', '修改文件'],
  ['file_search', '搜索文件'],
  ['web_search', '网络搜索'],
  ['approval_request', '宿主审批'],
  ['user_input_request', '宿主输入'],
])
const toolStates = new Set(['idle', 'pending', 'running', 'waiting', ...terminalToolStates])
const terminalLabels = new Map([
  ['interrupted', '已中断'],
  ['cancelled', '已取消'],
])

// FIFO permits cover the complete bounded sweep. Expired waiters remove themselves.
let running = 0
const queue = new Set<() => void>()
async function permit(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || queue.size >= MAX_QUEUE) return false
  if (running < MAX_CONCURRENT) {
    running++
    return true
  }
  return new Promise((resolve) => {
    const grant = () => {
      signal.removeEventListener('abort', cancel)
      running++
      resolve(true)
    }
    const cancel = () => {
      queue.delete(grant)
      resolve(false)
    }
    queue.add(grant)
    signal.addEventListener('abort', cancel, { once: true })
  })
}
function release() {
  running--
  const first = queue.values().next().value
  if (first) {
    queue.delete(first)
    first()
  }
}

export function activityId(executionId: string, runId: string, item: string | null) {
  return `activity:${digest([executionId, runId, item])}`
}

function activitySafe(text: string, secrets: string[], partial = false): string {
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join('[REDACTED]')
    if (!partial) continue
    // A host text limit may bisect a known credential.
    for (let n = Math.min(secret.length - 1, text.length); n > 0; n--) {
      if (text.endsWith(secret.slice(0, n))) {
        text = `${text.slice(0, -n)}[REDACTED]`
        break
      }
    }
  }
  if (partial) text = text.replace(/\b(?:sk-[\w-]*|Bearer\s+[A-Za-z0-9._~+/-]*)$/, '[REDACTED]')
  return omitTranscriptBinary(sanitize(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '�')) as string
}

const workspacePreparation = (row: Row) =>
  row.type === 'command_execution' &&
  row.status !== 'failed' &&
  (row.title === 'Workspace ready' ||
    row.title === 'Preparing workspace' ||
    (typeof row.text === 'string' && /^\$\s*Preparing workspace(?:\r?\n|$)/.test(row.text)))

const toolKinds = new Map([
  ['command_execution', 'execute'],
  ['file_change', 'edit'],
  ['file_search', 'search'],
  ['web_search', 'search'],
])
const dynamicKeys = [
  'command',
  'cmd',
  'commandLine',
  'CommandLine',
  'file_path',
  'filePath',
  'path',
  'Path',
  'file',
  'filename',
  'absolute_path',
  'pattern',
  'query',
  'url',
  'Url',
  'search',
  'keyword',
  'to',
  'text',
  'threadId',
  'ref',
  'document_id',
  'name',
]
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const collapse = (value: string) => value.replace(/\s+/g, ' ').trim()
const summarize = (raw: string, secrets: string[], partial = false, bytes = ARG_BYTES) => {
  const safe = activitySafe(collapse(raw), secrets.map(collapse), partial)
  const cut = truncateUtf8(safe, bytes)
  return cut.truncated ? `${truncateUtf8(safe, bytes - 3).text}…` : cut.text
}

function jsonTokens(text: string, start: number) {
  const tokens = /\s*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|[{}[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/y
  tokens.lastIndex = start
  return { read: () => tokens.exec(text)?.[1], offset: () => tokens.lastIndex }
}

// Read object members by position. Skip unselected values lexically, without
// decoding them. A cut inside a string cannot manufacture an input key or value.
function* jsonMembers(text: string, start = 0, stopBefore?: string): Generator<[string, number]> {
  const { read, offset } = jsonTokens(text, start)
  if (read() !== '{') return
  while (true) {
    const key = read()
    if (!key?.startsWith('"') || read() !== ':') return
    const decoded: string = JSON.parse(key)
    if (decoded === stopBefore) return
    yield [decoded, offset()]
    let token = read()
    if (!token || ['}', ']', ':', ','].includes(token)) return
    const stack = []
    if (token === '{' || token === '[') stack.push(token === '{' ? '}' : ']')
    while (stack.length && (token = read())) {
      if (token === '{' || token === '[') stack.push(token === '{' ? '}' : ']')
      if ((token === '}' || token === ']') && token !== stack.pop()) return
    }
    if (stack.length || read() !== ',') return
  }
}

function jsonString(text: string, start: number): string | undefined {
  const token = jsonTokens(text, start).read()
  if (token?.startsWith('"')) return JSON.parse(token)
}

function jsonPatterns(text: string, start: number, partial: boolean): string | undefined {
  const { read } = jsonTokens(text, start)
  if (read() !== '[') return
  const patterns = []
  for (;;) {
    const value = read()
    if (!value && partial) break
    if (value === ']' && patterns.length === 0) return
    if (!value?.startsWith('"')) return
    patterns.push(JSON.parse(value) as string)
    const delimiter = read()
    if (delimiter === ']' || (!delimiter && partial)) break
    if (delimiter !== ',') return
  }
  return patterns.map(collapse).filter(Boolean).join(', ')
}

function dynamicToolName(row: Row): string | undefined {
  const validName = (name: unknown): name is string => typeof name === 'string' && /^[\w.:-]{1,128}$/.test(name)
  if (validName(row.toolName)) return row.toolName
  if (typeof row.text !== 'string') return
  for (const [key, start] of jsonMembers(row.text, 0, row.textTruncated === true ? 'output' : undefined)) {
    if (key !== 'toolName') continue
    const name = jsonString(row.text, start)
    return validName(name) ? name : undefined
  }
}

function toolSummary(row: Row, text: string, toolName: string | undefined, secrets: string[]): Row {
  let raw: string | undefined
  let partial = false
  let to: string | undefined
  switch (row.type) {
    case 'command_execution':
    case 'file_change': {
      const newline = text.indexOf('\n')
      const line = newline === -1 ? text : text.slice(0, newline)
      raw = row.type === 'command_execution' ? line.replace(/^\$\s+/, '') : line.trim()
      if (raw === '$' && row.type === 'command_execution') raw = ''
      partial = newline === -1 && row.textTruncated === true
      if (row.type === 'file_change' && raw && newline !== -1) {
        const next = text.indexOf('\n', newline + 1)
        const stat = text.slice(newline + 1, next === -1 ? text.length : next).replace(/\r$/, '')
        if ((next !== -1 || row.textTruncated !== true) && /^\+\d+\s+-\d+$/.test(stat)) raw += ` (${stat})`
      }
      break
    }
    case 'file_search':
    case 'web_search': {
      const web = row.type === 'web_search'
      for (const [key, start] of jsonMembers(text, 0, row.textTruncated === true ? 'results' : undefined)) {
        if (key !== (web ? 'patterns' : 'pattern')) continue
        raw = web ? jsonPatterns(text, start, row.textTruncated === true) : jsonString(text, start)
        break
      }
      break
    }
    case 'dynamic_tool': {
      for (const [key, start] of jsonMembers(text, 0, row.textTruncated === true ? 'output' : undefined)) {
        if (key !== 'input') continue
        const values = new Map<string, string>()
        for (const [inputKey, inputStart] of jsonMembers(text, start)) {
          if (!dynamicKeys.includes(inputKey)) continue
          const value = jsonString(text, inputStart)
          if (nonempty(value)) values.set(inputKey, value)
        }
        const first = dynamicKeys.find((key) => values.has(key))
        if (first) raw = values.get(first)
        if (toolName && DELEGATE_TOOL.test(toolName)) to = values.get('to')
        break
      }
      break
    }
    default:
      return {}
  }
  if (!nonempty(raw) && nonempty(row.title)) {
    let title = row.title.trim()
    if (toolName && title.startsWith(`${toolName}: `)) title = title.slice(toolName.length + 2)
    else if (toolName && title.startsWith(`${toolName} `)) title = title.slice(toolName.length + 1)
    if (
      title !== toolName &&
      !/^(?:ran command|(?:changed|edited|modified) files?|searched(?: files?| (?:the )?web)?|file search|web search|(?:ran|used|called) tool|tool call|dynamic tool)$/i.test(
        title,
      )
    ) {
      raw = title
      partial = false
    }
  }
  return {
    ...(nonempty(raw) ? { arg: summarize(raw, secrets, partial) } : {}),
    ...(nonempty(to) ? { to: summarize(to, secrets, false, 128) } : {}),
  }
}

function projection(row: Row, text: string | undefined, secrets: string[], partial = false): Projection[] {
  const updated = version(row.updatedAt)
  if (!Number.isFinite(updated) || workspacePreparation(row)) return []
  const base = { version: 2, updated }
  if (row.type === 'assistant_message' && row.createdBy === 'agent' && text?.trim()) {
    const cut = truncateUtf8(activitySafe(text, secrets, partial), TEXT_BYTES)
    return [
      {
        type: 'assistant/message',
        data: { ...base, content: [{ type: 'text', text: cut.text }], ...(partial ? { partial } : {}) },
        ...(cut.truncated || partial ? { truncated: true } : {}),
      },
    ]
  }
  if (row.type === 'error' && text?.trim()) {
    const cut = truncateUtf8(activitySafe(text, secrets, partial), 2048)
    return [{ type: 'error', data: { ...base, message: cut.text }, ...(cut.truncated || partial ? { truncated: true } : {}) }]
  }
  if (typeof row.type !== 'string') return []
  const genericName = toolNames.get(row.type)
  if (!genericName) return []
  const toolName = row.type === 'dynamic_tool' ? dynamicToolName(row) : undefined
  const name = toolName ? activitySafe(toolName, secrets) : genericName
  const status = typeof row.status === 'string' && toolStates.has(row.status) ? row.status : 'unknown'
  return toolProjection(base, name, status, toolKinds.get(row.type), toolSummary(row, text ?? '', toolName, secrets))
}

function toolProjection(base: Row, name: string, status: string, kind?: string, summary: Row = {}) {
  const label = terminalLabels.get(status)
  return [
    { type: 'tool/call', data: { ...base, name, ...(label ? { title: `${name} · ${label}` } : {}), ...(kind ? { kind } : {}), ...summary } },
    { type: 'tool/result', data: { ...base, status } },
  ]
}

/** In-memory cursor and sanitized fingerprints. A recovered probe works on a copy
 * and hands it back only with its event batch. JSONL seeds a fresh collector. */
export class ActivityCollector {
  readonly key: string
  #seen = new Map<string, Snapshot>()
  #pending = new Map<string, boolean>()
  #after = -1
  #start = -1
  #overlap = -1
  #next = 0
  #idle = 0
  #state?: string
  #requests = 0
  #waiting = false
  #waitingVersion = 0
  #warned = false
  #busy = false

  constructor(
    executionId: string,
    readonly receipt: Receipt,
    continuation?: unknown,
    read?: () => readonly unknown[],
  ) {
    this.key = activityId(executionId, receipt.runtimeTurnId, null)
    const start = receipt.reference?.continuationPosition ?? receipt.reference?.messagePosition
    if (position(start)) this.#after = this.#start = this.#overlap = start - 1
    if (continuation instanceof ActivityCollector && continuation.key === this.key && continuation.receipt.runtimeSessionId === receipt.runtimeSessionId) {
      this.#seen = new Map(continuation.#seen)
      this.#pending = new Map(continuation.#pending)
      this.#after = continuation.#after
      this.#start = continuation.#start
      this.#overlap = continuation.#overlap
      this.#next = continuation.#next
      this.#idle = continuation.#idle
      this.#state = continuation.#state
      this.#requests = continuation.#requests
      this.#waiting = continuation.#waiting
      this.#waitingVersion = continuation.#waitingVersion
      this.#warned = continuation.#warned
      return
    }
    for (const row of read?.() ?? []) {
      if (
        !object(row) ||
        typeof row.id !== 'string' ||
        !row.id.startsWith('activity:') ||
        !object(row.data) ||
        row.data.version !== 2 ||
        typeof row.data.updated !== 'number'
      )
        continue
      this.#remember(row.id, String(row.type), row.data, row.truncated === true)
      if (row.id === this.key && row.type === 'tool/result') {
        this.#waiting = row.data.status === 'waiting'
        this.#waitingVersion = row.data.updated
      }
    }
  }

  id(item: string) {
    return activityItemId(this.key, item)
  }

  get waiting() {
    return this.#waiting || [...this.#pending.values()].includes(true)
  }

  #remember(id: string, type: string, data: Row, truncated: boolean, emit?: (row: Row) => void) {
    const key = `${type}:${id}`
    const { updated, ...projection } = data
    const current = updated as number
    const old = this.#seen.get(key)
    const hash = digest([projection, truncated])
    const part = Array.isArray(data.content) ? data.content[0] : undefined
    const coverage = data.partial === true && object(part) && typeof part.text === 'string' ? part.text.length : Infinity
    if (old && (current < old.updated || (current === old.updated && (hash === old.digest || coverage < old.coverage)))) return false
    if (!old && this.#seen.size >= MAX_ITEMS * 2) return false
    this.#seen.set(key, { updated: current, digest: hash, coverage })
    // A newer host timestamp alone does not consume a transcript event.
    if (old?.digest === hash) return false
    const row = { id, type, data, ...(truncated ? { truncated } : {}) }
    emit?.({ ...row, display: activityDisplay(row) })
    return true
  }

  async collect(
    client: T3McpClient,
    target: Target,
    status: string,
    parent: AbortSignal,
    secrets: string[],
    emit: (row: Row) => void,
    {
      deadline = Infinity,
      finalItem,
      resume = false,
      now = performance.now(),
      diagnose,
    }: { deadline?: number; finalItem?: string; resume?: boolean; now?: number; diagnose?: (error: unknown) => void } = {},
  ) {
    const terminal = !activeStates.has(status)
    const changed = this.#state !== status
    if (this.#busy || (!terminal && !changed && now < this.#next)) return
    // Once a read has started, rapid wait returns and state flapping share a hard floor.
    if (!terminal && now < this.#next && (!changed || now < this.#next - this.#idleDelay() + 4000)) return
    const ms = Math.min(SWEEP_MS, Math.floor(deadline - performance.now() - 100))
    if (ms <= 0 || parent.aborted) return
    const signal = AbortSignal.any([parent, AbortSignal.timeout(ms)])
    this.#busy = true
    this.#state = status
    let pages = terminal ? FINAL_PAGES : ACTIVE_PAGES
    let changedRows = false
    let offsets = terminal ? 3 : 1
    const requestLimit = terminal ? MAX_REQUESTS : MAX_REQUESTS - FINAL_PAGES
    const visited = new Set<string>()
    const publish = (row: Row) => {
      if (!parent.aborted) emit(row)
    }
    let granted = false
    try {
      granted = await permit(signal)
      if (!granted) return
      const read = async (args: Row): Promise<Page> => {
        signal.throwIfAborted()
        if (pages <= 0 || this.#requests >= requestLimit) incomplete()
        pages--
        this.#requests++
        const page = await readThread(client, this.receipt.runtimeSessionId, signal, {
          view: 'activity',
          limit: PAGE_SIZE,
          maxCharsPerItem: PREFIX,
          runLimit: 1,
          ...args,
        })
        if (!threadMatches(page.thread, target)) incomplete()
        return page
      }
      const point = async (id: string, offset = 0) => {
        const page = await read({ itemId: id, textOffset: offset, limit: 1, maxCharsPerItem: offset ? TEXT_BYTES + PREFIX : PREFIX })
        return page.items.find((row) => localItem(row, this.receipt) && row.itemId === id)
      }
      const acceptedMessage = (row: unknown) =>
        localItem(row, this.receipt) &&
        position(row.position) &&
        typeof this.receipt.reference?.messageId === 'string' &&
        row.messageId === this.receipt.reference.messageId &&
        row.type === 'user_message' &&
        row.creationSource === 'mcp'
      const record = async (row: Row) => {
        if (!localItem(row, this.receipt) || !itemId(row.itemId) || !position(row.position) || !Number.isFinite(version(row.updatedAt))) return
        const id = row.itemId
        visited.add(id)
        if (acceptedMessage(row)) this.#start = row.position - 1
        if (id === finalItem) return
        if (workspacePreparation(row)) {
          this.#pending.delete(id)
          return
        }
        if (row.type === 'assistant_message' && row.createdBy === 'agent' && row.textTruncated === true && offsets > 0 && pages > 0) {
          offsets--
          const joined = await joinText(row, point, () => pages > 0 && !signal.aborted)
          row = joined
        }
        for (const event of projection(row, typeof row.text === 'string' ? row.text : undefined, secrets, row.textTruncated === true))
          changedRows = this.#remember(this.id(id), event.type, event.data, event.truncated === true, publish) || changedRows
        const inFlight =
          (toolNames.has(String(row.type)) && !terminalToolStates.has(String(row.status))) ||
          (row.type === 'assistant_message' && (row.status === 'running' || row.status === 'pending' || row.textTruncated === true))
        if (inFlight && this.#pending.size < MAX_ITEMS)
          this.#pending.set(id, waitingTypes.has(String(row.type)) && ['pending', 'waiting'].includes(String(row.status)))
        else if (!inFlight) this.#pending.delete(id)
      }
      const scan = async (after: number) => {
        const page = await read({ afterPosition: after })
        const sorted = [...page.items]
        if (sorted.some((row) => !object(row) || !position(row.position) || row.position <= after)) incomplete()
        sorted.sort((a, b) => Number(a.position) - Number(b.position))
        const last = sorted.at(-1)?.position ?? after
        if (page.hasMore && (page.nextPosition !== last || !position(last))) incomplete()
        if (page.nextPosition != null && page.nextPosition !== last) incomplete()
        if (new Set(sorted.map((row) => row.position)).size !== sorted.length) incomplete()
        for (const row of sorted) {
          signal.throwIfAborted()
          await record(row)
        }
        return { last: Number(last), more: page.hasMore }
      }
      if (resume && this.#start === -1 && (terminal || this.#after === -1) && this.receipt.reference?.messageId) {
        // One lightweight tail lookup for the verified acceptance. If absent,
        // the forward scan falls back to the beginning without guessing a run.
        const tail = await read({ maxCharsPerItem: 1 }).catch(() => undefined)
        const accepted = tail?.items.find(acceptedMessage)
        if (object(accepted) && position(accepted.position)) {
          this.#start = accepted.position - 1
          if (!terminal) this.#after = this.#overlap = this.#start
        }
      }
      const after = terminal ? this.#start : this.#after
      const overlap = this.#overlap
      let cursor = after
      // Reserve room during a live tick for overlap and one rotating point lookup.
      const limit = terminal ? FINAL_PAGES : 1
      for (let n = 0; n < limit && pages > 0; n++) {
        const page = await scan(cursor)
        if (!terminal) {
          if (page.last > cursor) this.#overlap = cursor
          this.#after = page.last
        }
        cursor = page.last
        if (!page.more) break
        if (terminal && (pages === 0 || n === limit - 1)) incomplete()
      }
      if (!terminal && overlap < after && pages > 0) await scan(overlap)
      for (const id of [...this.#pending.keys()]) {
        if (visited.has(id) || pages <= 0) continue
        const waiting = this.#pending.get(id) ?? false
        this.#pending.delete(id)
        this.#pending.set(id, waiting)
        const item = await point(id)
        if (item) await record(item)
        if (!terminal) break
      }
    } catch {
      if (!parent.aborted && !this.#warned) {
        this.#warned = true
        try {
          diagnose?.(new Error('Host process transcript read was incomplete'))
        } catch {}
      }
    } finally {
      if (granted) release()
      try {
        if (!parent.aborted) this.#recordWait(status, publish)
      } catch {}
      this.#busy = false
      this.#idle = changedRows || changed ? 0 : Math.min(this.#idle + 1, 2)
      this.#next = now + this.#idleDelay()
    }
  }

  #idleDelay() {
    if (this.#idle >= 2) return 16000
    return this.#idle === 1 || ['waiting', 'queued', 'preparing'].includes(this.#state ?? '') ? 8000 : 4000
  }

  #recordWait(status: string, emit: (row: Row) => void) {
    const waiting = status === 'waiting'
    if (this.#waiting === waiting || (waiting && [...this.#pending.values()].includes(true))) return
    this.#waiting = waiting
    this.#waitingVersion = Math.max(Date.now(), this.#waitingVersion + 1)
    const next = waiting ? 'waiting' : status === 'running' || status === 'completed' ? 'completed' : 'unknown'
    for (const event of toolProjection({ version: 2, updated: this.#waitingVersion }, '宿主等待处理', next))
      this.#remember(this.key, event.type, event.data, false, emit)
  }
}

export function activityItemId(key: string, item: string) {
  return `activity:${digest([key, item])}`
}

async function joinText(first: Row, read: (id: string, offset?: number) => Promise<Row | undefined>, available: () => boolean): Promise<Row> {
  let base = first
  // At most one restart when a mutable snapshot changes while reading its chunks.
  for (let attempt = 0; attempt < 2; attempt++) {
    let row = base
    let text = typeof row.text === 'string' ? row.text : ''
    let offset = 0
    let changed = false
    while (row.textTruncated === true && Buffer.byteLength(text) <= TEXT_BYTES && available()) {
      const next = row.nextTextOffset
      if (!position(next) || next <= offset || next > 32768) break
      let chunk: Row | undefined
      try {
        chunk = await read(base.itemId as string, next)
      } catch {
        break
      }
      if (
        !chunk ||
        chunk.type !== 'assistant_message' ||
        chunk.createdBy !== 'agent' ||
        chunk.position !== base.position ||
        typeof chunk.text !== 'string' ||
        typeof chunk.textTruncated !== 'boolean'
      )
        break
      if (chunk.updatedAt !== base.updatedAt) {
        changed = true
        break
      }
      text += chunk.text
      row = chunk
      offset = next
    }
    if (!changed || attempt > 0 || !available()) return { ...base, text, textTruncated: row.textTruncated === true }
    let fresh: Row | undefined
    try {
      fresh = await read(base.itemId as string, 0)
    } catch {}
    if (
      !fresh ||
      fresh.type !== 'assistant_message' ||
      fresh.createdBy !== 'agent' ||
      fresh.position !== base.position ||
      !(version(fresh.updatedAt) >= version(base.updatedAt))
    )
      return base
    base = fresh
  }
  return base
}
