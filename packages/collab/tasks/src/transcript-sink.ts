/** Host-independent transcript sink.
 * 1. Native data stays opaque; optional display is schema-validated before persistence.
 * 2. Invalid display is omitted, with one diagnostic per nativeType; the row survives.
 * 3. Tool output display is UTF-8 truncated to 8 KiB; native data retains its budget.
 * 4. Complete snapshots are throttled; quotas and persistence failures are isolated.
 * 5. Successful turn/end selects explicit final assistant ids, otherwise blocks first
 *    seen after the last tool, or all assistant ids when there were no tools.
 *    Failed/unfinished turns have no final list. JSONL is the only transcript store.
 */

import { DisplaySchema, finalReplyEvent, normalizeTranscriptEvent, TRANSCRIPT_DEFAULTS, type TranscriptCaps } from '@agent-mesh/contracts/transcript'
import { ensure } from '@agent-mesh/kernel/errors'
import { sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'
import { Value } from '@sinclair/typebox/value'

type Loose = Record<string, any>

/** A write that keeps failing disables the sink after this many attempts — a broken
 * transcript must never take the task (or the daemon) down with it. */
const WRITE_FAILURE_LIMIT = 3

/** 只能由引擎写的事件类型。 */
const ENGINE_TYPES = ['turn/start', 'turn/end', 'user/message']

/** Latest complete snapshot, buffered without interpreting native data. */
interface OpenBlock {
  event: Loose | null
  touchedAt: number
  lastFlushedAt: number
  dirty: boolean
}

/** One execution's transcript sink: validates driver input, buffers message and
 * thinking blocks into throttled snapshots, enforces the per-task quota. Every
 * write is failure-isolated: persistence errors are diagnosed, never thrown —
 * a broken transcript must not fail the task or the daemon. */
export class TranscriptSink {
  write: (value: Loose) => unknown
  caps: TranscriptCaps
  safe: (value: unknown) => string
  diagnose: (error: unknown) => void
  nowMs: () => number
  turn: number
  count: number
  quotaNoted: boolean
  sawFinal: boolean
  broken: boolean
  writeFailures: number
  open: Map<string, OpenBlock>
  timer: NodeJS.Timeout | null
  closed: boolean
  #reserveFinal: boolean
  #invalidDisplay = new Set<string>()
  #assistant = new Map<string, { position: number; final: boolean }>()
  #position = 0
  #lastTool = -1
  #tools = new Set<string>()

  constructor({
    write,
    caps = TRANSCRIPT_DEFAULTS,
    safe = (value) => sanitize(value),
    diagnose = () => {},
    count = 0,
    turn = 0,
    nowMs = Date.now,
    reserveFinal = false,
  }: {
    write: (value: Loose) => unknown
    caps?: TranscriptCaps | Loose
    safe?: (value: unknown) => string
    diagnose?: (error: unknown) => void
    count?: number
    turn?: number
    nowMs?: () => number
    reserveFinal?: boolean
  }) {
    this.#reserveFinal = reserveFinal
    this.write = write
    this.caps = caps as TranscriptCaps
    this.safe = safe
    this.diagnose = diagnose
    this.nowMs = nowMs
    this.turn = turn
    this.count = count
    this.quotaNoted = reserveFinal && count >= this.caps.maxEvents - 1
    this.sawFinal = false
    this.broken = false
    this.writeFailures = 0
    this.open = new Map()
    this.timer = null
    this.closed = false
  }

  persisted(event: Loose, final = false): unknown {
    if (this.broken) return null
    try {
      // Engine-owned types are a fixed pair per execution and always persist,
      // even past quota — turn boundaries must pair for the UI.
      // The quota notice occupies a physical row when a fresh sink reopens the
      // log. Reserve its slot as well so recovery can still write the final.
      const cap = this.caps.maxEvents - (this.#reserveFinal && !final ? 2 : 0)
      if (!final && this.count >= cap && !ENGINE_TYPES.includes(event.type)) {
        if (!this.quotaNoted) {
          this.quotaNoted = true
          this.write({
            type: 'error',
            ts: this.nowMs(),
            turn: this.turn,
            data: { code: 'TRANSCRIPT_QUOTA', message: `Transcript exceeded ${this.caps.maxEvents} events; further events are dropped.` },
            display: { cat: 'error', code: 'TRANSCRIPT_QUOTA', message: `Transcript exceeded ${this.caps.maxEvents} events; further events are dropped.` },
          })
        }
        return null
      }
      if (this.count >= this.caps.maxEvents) this.quotaNoted = true
      if (event.display !== undefined && !Value.Check(DisplaySchema, event.display)) {
        const key = event.nativeType ?? event.type
        const { display: _display, ...rest } = event
        event = rest
        if (!this.#invalidDisplay.has(key)) {
          this.#invalidDisplay.add(key)
          this.persisted({
            type: 'error',
            ts: this.nowMs(),
            turn: this.turn,
            data: { code: 'INVALID_DISPLAY', message: `Invalid transcript display (${key})` },
            display: { cat: 'error', code: 'INVALID_DISPLAY', message: `Invalid transcript display (${key})` },
          })
        }
      }
      if (event.display?.cat === 'tool-result' && typeof event.display.output === 'string') {
        const cut = truncateUtf8(event.display.output, 8192)
        if (cut.truncated) event = { ...event, display: { ...event.display, output: cut.text, outputTruncated: true } }
      }
      const seq = this.write(event)
      this.writeFailures = 0
      if (seq !== null && seq !== undefined) this.count++
      return seq
    } catch (e) {
      // Never leak persistence errors into the driver's run() or a timer: a throw
      // here would surface as RUNTIME_ERROR (or an uncaughtException → daemon exit).
      this.writeFailures++
      try {
        this.diagnose(e)
      } catch {}
      if (this.writeFailures >= WRITE_FAILURE_LIMIT) this.broken = true
      return null
    }
  }

  /** Engine owns user and turn displays. */
  system(event: Loose, authoritativeFinal?: string[]): unknown {
    if (this.closed || this.broken) return null
    ensure(ENGINE_TYPES.includes(event.type), 'Engine transcript type required')
    if (event.type === 'turn/end') this.flushAll()
    const data = event.data ?? {}
    let display: Loose
    if (event.type === 'user/message')
      display = {
        cat: 'user',
        text:
          typeof data === 'string'
            ? data
            : Array.isArray(data.content)
              ? data.content
                  .map((p: Loose) => p.text ?? '')
                  .filter(Boolean)
                  .join('\n')
              : (data.text ?? ''),
      }
    else if (event.type === 'turn/start') display = { cat: 'turn-start', model: data.model?.id ?? data.model ?? null }
    else {
      const marked = [...this.#assistant].filter(([, value]) => value.final).map(([id]) => id)
      const final = marked.length ? marked : [...this.#assistant].filter(([, value]) => value.position > this.#lastTool).map(([id]) => id)
      display = {
        cat: 'turn-end',
        reason: data.reason ?? 'TASK_STATE_COMPLETED',
        ...(['TASK_STATE_COMPLETED', 'completed'].includes(data.reason ?? 'TASK_STATE_COMPLETED') ? { final: authoritativeFinal ?? final } : {}),
      }
    }
    return this.persisted({ ts: this.nowMs(), turn: this.turn, ...event, display })
  }

  /** Authoritative final only refers to a successfully persisted, bounded snapshot. */
  finalReply(id: string, reply: string): boolean {
    // The final snapshot replaces any buffered process version of this id.
    this.open.delete(id)
    this.flushAll()
    const { text, truncated } = truncateUtf8(this.safe(reply), 8192)
    const event = normalizeTranscriptEvent(finalReplyEvent(id, text, true), { caps: this.caps })
    if (!event) return false
    const seq = this.persisted({ ...event, turn: this.turn, ...(truncated ? { truncated } : {}) }, true)
    return seq !== null && seq !== undefined
  }

  /** Driver-originated events: buffered or persisted, never fatal. */
  driver(raw: unknown): boolean {
    if (this.closed || this.broken || this.quotaNoted) return false
    let event: Loose | null
    try {
      event = normalizeTranscriptEvent(raw, { caps: this.caps, safe: this.safe })
    } catch (e) {
      try {
        this.diagnose(e)
      } catch {}
      return false
    }
    if (!event) {
      // 拒收可见性：引擎专属 type（宿主透传的 turn/* 与 user/*）按设计静默；
      // 其余被归一化拒绝的事件（形状非法、必填 id 缺失）写诊断，不静默丢弃。
      const label = typeof (raw as Loose)?.type === 'string' ? ((raw as Loose).type as string) : (((raw as Loose)?.kind as string) ?? 'unrecognized')
      if (!ENGINE_TYPES.includes(label)) {
        try {
          this.diagnose(new Error(`transcript: driver event rejected (${label})`))
        } catch {}
      }
      return false
    }
    if (ENGINE_TYPES.includes(event.type)) return false
    if (Value.Check(DisplaySchema, event.display) && event.display?.cat === 'assistant' && event.id) {
      const previous = this.#assistant.get(event.id)
      this.#assistant.set(event.id, { position: previous?.position ?? ++this.#position, final: event.display.final === true })
    }
    if (Value.Check(DisplaySchema, event.display) && event.display?.cat === 'tool-call' && !this.#tools.has(event.id)) {
      this.#tools.add(event.id)
      this.#lastTool = ++this.#position
    }
    return this.#accept(event)
  }

  /** 正文快照按 id 缓冲，只写最新一份；其余类型立即落盘。 */
  #accept(event: Loose): boolean {
    if (!event.turn) event.turn = this.turn
    if (event.type === 'assistant/message') {
      if (event.display?.cat === 'assistant') this.sawFinal = true
      const block: OpenBlock = this.open.get(event.id) ?? { event: null, touchedAt: 0, lastFlushedAt: 0, dirty: false }
      block.event = event
      block.touchedAt = this.nowMs()
      block.dirty = true
      this.open.set(event.id, block)
      this.#throttle(event.id, block)
      return true
    }
    this.persisted(event)
    return true
  }

  /** maxMs 真上界：距上次落库满 maxMs 同步 flush（持续输出时落盘间隔 ≥maxMs）；
   * 否则挂 idleMs 定时器——它只在流停了（touchedAt 静止）时刷尾巴。 */
  #throttle(id: string, block: OpenBlock): void {
    if (block.event && this.nowMs() - block.lastFlushedAt >= this.caps.maxMs) this.flushBlock(id)
    else this.schedule()
  }

  schedule(): void {
    if (this.timer || this.closed || this.broken) return
    this.timer = setTimeout(() => {
      this.timer = null
      try {
        this.flushDue()
      } catch (e) {
        try {
          this.diagnose(e)
        } catch {}
      }
    }, this.caps.idleMs)
    this.timer.unref?.()
  }

  flushDue(): void {
    const now = this.nowMs()
    for (const [id, block] of this.open)
      if (block.dirty && (now - block.touchedAt >= this.caps.idleMs || now - block.lastFlushedAt >= this.caps.maxMs)) this.flushBlock(id)
    if ([...this.open.values()].some((b) => b.dirty)) this.schedule()
  }

  flushBlock(id: string): void {
    const block = this.open.get(id)
    if (!block?.dirty) return
    const event = block.event
    if (event) this.persisted(event)
    // Reset the throttle on flush, even when the write failed — otherwise every
    // subsequent delta would synchronously re-persist.
    block.dirty = false
    block.lastFlushedAt = this.nowMs()
  }

  flushAll(): void {
    if (this.closed) return
    for (const id of [...this.open.keys()]) this.flushBlock(id)
  }

  dispose(): void {
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.open.clear()
  }
}
