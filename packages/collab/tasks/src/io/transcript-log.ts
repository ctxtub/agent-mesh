/** JSONL transcript source: one append-only file per task, private directories/files.
 * Native envelopes retain their eventBytes budget; display is an additional projection.
 * Missing files read as empty. Store supplies task metadata for headers only.
 */
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { normalizeTranscriptEvent, TRANSCRIPT_DEFAULTS, TRANSCRIPT_SCHEMA } from '@agent-mesh/contracts/transcript'
import { transcriptsRoot } from '@agent-mesh/infra/paths'
import { ensure, integer } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'

type Loose = Record<string, any>

/** taskId/nodeId → 文件/目录名的确定性转义（原始 taskId 保留在 header 内）。 */
const ESCAPE = /[^A-Za-z0-9_.-]/g
const fileName = (taskId: string): string => `${taskId.replace(ESCAPE, '_')}.jsonl`
/** 块扫描粒度与尾读窗口（普通尾读沿用 4000 行窗口）。 */
const BLOCK_BYTES = 65536
const TAIL_SCAN_LINES = 4000

export interface TranscriptLogOptions {
  stateDir: string
  nodeId: string
  /** Task metadata for file headers. */
  store?: Store
  diagnose?: (error: unknown) => void
  eventBytes?: number
}

export interface TranscriptTail {
  events: { seq: number; event: Loose }[]
}

export interface TranscriptForward {
  events: { seq: number; event: Loose }[]
  /** 已扫描到的事件行游标（含被跳过的坏行），供调用方续读。 */
  scannedTo: number
}

/** Same type and id snapshots resolve latest-wins. */
const dedupKey = (event: Loose): string | null => (typeof event?.id === 'string' && event.id ? `${event.type}:${event.id}` : null)

/** JSONL 事实源：每 mesh 一目录、每任务一文件的追加写与三种读面。 */
export class TranscriptLog {
  dir: string
  nodeId: string
  store?: Store
  diagnose: (error: unknown) => void
  eventBytes: number
  counts: Map<string, number>
  #dirReady = false

  constructor({ stateDir, nodeId, store, diagnose = () => {}, eventBytes = TRANSCRIPT_DEFAULTS.eventBytes }: TranscriptLogOptions) {
    this.dir = join(transcriptsRoot(stateDir), nodeId.replace(ESCAPE, '_'))
    this.nodeId = nodeId
    this.store = store
    this.diagnose = diagnose
    this.eventBytes = eventBytes
    this.counts = new Map()
  }

  #report(error: unknown): void {
    try {
      this.diagnose(error)
    } catch {}
  }

  fileFor(taskId: string): string {
    return join(this.dir, fileName(taskId))
  }

  remove(taskId: string): boolean {
    try {
      ensure(lstatSync(dirname(this.dir)).isDirectory() && lstatSync(this.dir).isDirectory(), 'Invalid transcript directory')
      unlinkSync(this.fileFor(taskId))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return false
    } finally {
      this.counts.delete(taskId)
    }
  }

  #ensureDir(): void {
    if (this.#dirReady) return
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(dirname(this.dir), 0o700)
    chmodSync(this.dir, 0o700)
    this.#dirReady = true
  }

  #header(taskId: string, agentId: string): Loose {
    return { schema: TRANSCRIPT_SCHEMA, kind: 'header', taskId, nodeId: this.nodeId, agentId, createdAt: new Date().toISOString() }
  }

  /** 不含 header 的事件行数（物理行；末尾半行占一行）。 */
  #countLines(file: string): number {
    if (!existsSync(file)) return 0
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(BLOCK_BYTES)
      let newlines = 0,
        last = -1
      for (;;) {
        const n = readSync(fd, buf, 0, BLOCK_BYTES, null)
        if (n <= 0) break
        for (let i = 0; i < n; i++) if (buf[i] === 0x0a) newlines++
        last = buf[n - 1]
      }
      return Math.max(0, newlines + (last !== -1 && last !== 0x0a ? 1 : 0) - 1)
    } finally {
      closeSync(fd)
    }
  }

  /** Missing transcript files read as empty. */
  #ensure(taskId: string): string | null {
    const file = this.fileFor(taskId)
    return existsSync(file) ? this.#counted(taskId, file) : null
  }

  #counted(taskId: string, file: string): string {
    if (!this.counts.has(taskId)) this.counts.set(taskId, this.#countLines(file))
    return file
  }

  #createFile(taskId: string): void {
    const file = this.fileFor(taskId)
    this.#ensureDir()
    const agentId = (this.store?.task(taskId)?.agent as string | undefined) ?? ''
    try {
      writeFileSync(file, `${JSON.stringify(this.#header(taskId, agentId))}\n`, { mode: 0o600, flag: 'wx' })
    } catch (e) {
      if (!existsSync(file)) throw e
    }
    chmodSync(file, 0o600)
    if (!this.counts.has(taskId)) this.counts.set(taskId, 0)
  }

  /**
   * 追加一条事件：seq 由本层权威分配（覆盖调用方值），一次 write 一行，
   * 单行上限 eventBytes——超限先整体截断 data、仍超限则丢弃记诊断返回 null。
   * 文件不存在时新建 header。display 不挤占原生载荷预算。
   * 失败方式：I/O 异常透传（调用方熔断语义不变）；返回 seq 或 null。
   */
  append(taskId: string, event: Loose): number | null {
    this.#ensureDir()
    const file = this.fileFor(taskId)
    if (!existsSync(file)) this.#createFile(taskId)
    const stat = lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Transcript file must be a regular file')
    const seq = (this.counts.get(taskId) ?? this.#countLines(file)) + 1
    const { seq: _ignored, display, ...body } = event ?? {}
    if (body.turn === undefined) body.turn = 0
    let line = JSON.stringify({ seq, ...body })
    if (Buffer.byteLength(line) > this.eventBytes) {
      // Assigning seq can push an already-normalized event over the cap.
      // Reuse the standard structural budget rather than stringify its data.
      const normalized = normalizeTranscriptEvent({ seq, ...body }, { caps: { ...TRANSCRIPT_DEFAULTS, eventBytes: this.eventBytes } })
      line = normalized ? JSON.stringify(normalized) : ''
      if (!line || Buffer.byteLength(line) > this.eventBytes) {
        this.#report(new Error(`transcript event dropped: exceeds eventBytes (${taskId})`))
        return null
      }
    }
    if (display !== undefined) line = JSON.stringify({ ...JSON.parse(line), display })
    appendFileSync(file, `${line}\n`)
    this.counts.set(taskId, seq)
    return seq
  }

  /** 反向块扫描产出行（最新→最旧；header 不占 seq；坏行跳过记诊断）。 */
  *#reverseLines(file: string, maxLines: number): Generator<{ seq: number; event: Loose }> {
    const fd = openSync(file, 'r')
    try {
      let pos = fstatSync(fd).size
      let pending = ''
      let lineIndex = this.#countLines(file)
      let scanned = 0
      while (pos > 0 && scanned < maxLines) {
        const start = Math.max(0, pos - BLOCK_BYTES)
        const chunk = Buffer.alloc(pos - start)
        readSync(fd, chunk, 0, chunk.length, start)
        pos = start
        const parts = (chunk.toString('utf8') + pending).split('\n')
        pending = parts.shift() ?? ''
        for (let i = parts.length - 1; i >= 0 && scanned < maxLines; i--) {
          const raw = parts[i]
          if (!raw) continue
          const idx = lineIndex--
          scanned++
          let event: Loose
          try {
            event = JSON.parse(raw) as Loose
          } catch (e) {
            this.#report(e)
            continue
          }
          if (event?.kind === 'header') continue
          yield { seq: Number.isSafeInteger(event?.seq) ? (event.seq as number) : Math.max(1, idx), event }
        }
      }
      // 块内残留的 pending 是文件首行：无 header 的文件它本身就是一条事件。
      if (pending && scanned < maxLines) {
        scanned++
        try {
          const event = JSON.parse(pending) as Loose
          if (event?.kind !== 'header') yield { seq: Number.isSafeInteger(event?.seq) ? (event.seq as number) : Math.max(1, lineIndex), event }
        } catch (e) {
          this.#report(e)
        }
      }
    } finally {
      closeSync(fd)
    }
  }

  /**
   * 尾读：反向按块扫描、按 dedupKey 去重后取最近 limit 条，返回时间正序。
   * 文件缺失返回空集合。
   */
  tail(taskId: string, { limit = 30, displayOnly = false }: { limit?: number; displayOnly?: boolean } = {}): TranscriptTail {
    integer(limit, 30, 1, Number.MAX_SAFE_INTEGER)
    const file = this.#ensure(taskId)
    if (!file) return { events: [] }
    const items: { seq: number; event: Loose }[] = []
    const seen = new Set<string>()
    for (const { seq, event } of this.#reverseLines(file, displayOnly ? Number.MAX_SAFE_INTEGER : Math.max(TAIL_SCAN_LINES, limit))) {
      if (displayOnly && !event.display) continue
      const key = dedupKey(event)
      if (key !== null) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      items.push({ seq, event })
      if (items.length >= limit) break
    }
    return { events: items.reverse() }
  }

  /**
   * 前向游读：按事件行 seq>afterSeq 顺序返回至多 max 条；scannedTo 为已扫描
   * 到的物理事件行位（含跳过的坏行）。
   * 文件缺失返回空集合。
   */
  after(taskId: string, afterSeq = 0, max = 500): TranscriptForward {
    integer(afterSeq, 0, 0, Number.MAX_SAFE_INTEGER)
    integer(max, 500, 1, 5000)
    const file = this.#ensure(taskId)
    if (!file) return { events: [], scannedTo: afterSeq }
    const events: { seq: number; event: Loose }[] = []
    let pos = 0
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(BLOCK_BYTES)
      const decoder = new StringDecoder('utf8')
      let carry = '',
        done = false
      while (!done) {
        const n = readSync(fd, buf, 0, BLOCK_BYTES, null)
        const decoded = n <= 0 ? decoder.end() : decoder.write(buf.subarray(0, n))
        if (n <= 0 && !carry && !decoded) break
        const parts = (carry + decoded).split('\n')
        // EOF 时末尾片段是完整末行（含半行）而非待续段，全部在本轮处理。
        carry = n <= 0 ? '' : (parts.pop() ?? '')
        for (const raw of parts) {
          if (!raw) continue
          let event: Loose | undefined
          try {
            event = JSON.parse(raw) as Loose
          } catch {}
          if (event?.kind === 'header') continue
          pos++
          if (pos <= afterSeq) continue
          if (event === undefined) {
            this.#report(new SyntaxError(`transcript: unparseable line ${pos} (${taskId})`))
            continue
          }
          events.push({ seq: Number.isSafeInteger(event.seq) ? (event.seq as number) : pos, event })
          if (events.length >= max) {
            done = true
            break
          }
        }
      }
    } finally {
      closeSync(fd)
    }
    return { events, scannedTo: pos }
  }

  /** 已落事件数（不含 header；文件缺失返回 0）。 */
  count(taskId: string): number {
    const file = this.#ensure(taskId)
    if (file) return this.counts.get(taskId) ?? 0
    return 0
  }
}
