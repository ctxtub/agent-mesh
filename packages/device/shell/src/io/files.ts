/**
 * {stateDir}/shell/ 下的审计日志和会话登记。登记文件由守护与 shell-gate 共用：
 * 签发时写 awaiting，gate 写 running 和 ended，守护据此回收并补审计；一律先写临时文件再改名。
 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ensure, object } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

/** sessionId/文件名安全：只允许构成合法文件名的字符。 */
export const SESSION_ID_RE = /^shl-[A-Za-z0-9-]{4,64}$/
export const LEASE_ID_RE = /^lease-[A-Za-z0-9-]{4,64}$/
export const LEASE_EXEC_ID_RE = /^lease-[A-Za-z0-9-]{4,64}~[1-9][0-9]{0,8}$/

export function isShellRecordId(id: string): boolean {
  return SESSION_ID_RE.test(id) || LEASE_ID_RE.test(id) || LEASE_EXEC_ID_RE.test(id)
}

const JSONL_DAY = (d: Date): string => d.toISOString().slice(0, 10)

export function shellRoot(stateDir: string): string {
  return join(stateDir, 'shell')
}

const ensurePrivateDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

const atomicWriteJson = (file: string, value: Loose): void => {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
  chmodSync(file, 0o600)
}

/** 一条审计在文件里的位置：哪一天的文件，到第几个字节为止。 */
export interface AuditPosition {
  day: string
  end: number
}

/** 从第 start 个字节读到最后一个换行，写到一半的行留给下一次。 */
function readLines(file: string, start: number): { text: string; end: number }[] {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    if (size <= start) return []
    const chunk = Buffer.alloc(size - start)
    const bytes = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, start))
    const lines: { text: string; end: number }[] = []
    for (let from = 0, to = bytes.indexOf(10); to >= 0; from = to + 1, to = bytes.indexOf(10, from))
      lines.push({ text: bytes.toString('utf8', from, to), end: start + to + 1 })
    return lines
  } finally {
    closeSync(fd)
  }
}

/**
 * 审计 JSONL：{stateDir}/shell/audit/<YYYY-MM-DD>.jsonl。
 * 单行追加写；读侧坏行跳过（读不出来不算失败，只少一条记录）。
 */
export class ShellAuditLog {
  dir: string
  #ready = false
  constructor({ stateDir }: { stateDir: string }) {
    this.dir = join(shellRoot(stateDir), 'audit')
  }

  #ensure(): void {
    if (this.#ready) return
    ensurePrivateDir(this.dir)
    this.#ready = true
  }

  fileFor(d: Date = new Date()): string {
    return join(this.dir, `${JSONL_DAY(d)}.jsonl`)
  }

  /** 追加一条事件，一次写一行；schema 和 at 在这里补上。 */
  append(event: Loose): Loose {
    this.#ensure()
    const record = { schema: 'mesh.shell-audit/1', at: new Date().toISOString(), ...event }
    const file = this.fileFor()
    appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
    return record
  }

  /** 审计文件清单（日期序）。 */
  files(): string[] {
    if (!existsSync(this.dir)) return []
    return readdirSync(this.dir)
      .filter((n) => n.endsWith('.jsonl'))
      .sort()
      .map((n) => join(this.dir, n))
  }

  /** 最近 limit 条，不传则全部；从最新的文件往回读，够数就停。坏行丢弃，按时间正序返回。 */
  read({ limit = Infinity }: { limit?: number } = {}): Loose[] {
    const out: Loose[] = []
    for (const file of this.files().reverse()) {
      if (out.length >= limit) break
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        if (!lines[i]) continue
        try {
          const event = JSON.parse(lines[i]) as Loose
          if (object(event)) out.push(event)
        } catch {}
      }
    }
    return out.reverse()
  }

  /** position 之后写入的，最多取最新的 limit 条，按时间正序。坏行跳过。 */
  since(position: AuditPosition | undefined, limit: number): (AuditPosition & { event: Loose })[] {
    const out: (AuditPosition & { event: Loose })[] = []
    for (const file of this.files().reverse()) {
      const day = basename(file, '.jsonl')
      if (out.length >= limit || (position && day < position.day)) break
      const lines = readLines(file, position?.day === day ? position.end : 0)
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        try {
          const event = JSON.parse(lines[i].text) as Loose
          if (object(event)) out.push({ day, end: lines[i].end, event })
        } catch {}
      }
    }
    return out.reverse()
  }

  /** 保留清理：删除整天均早于保留截止点的 UTC 日期文件（由存储清理器调用）。 */
  sweep(retentionDays: number, now = Date.now(), limit = 500): number {
    if (!existsSync(this.dir)) return 0
    ensure(lstatSync(dirname(this.dir)).isDirectory() && lstatSync(this.dir).isDirectory(), 'Invalid shell audit directory')
    const cutoff = now - retentionDays * 86400000
    let removed = 0
    for (const file of this.files()) {
      if (removed >= limit) break
      const day = Date.parse(`${basename(file, '.jsonl')}T00:00:00Z`)
      if (Number.isNaN(day) || day + 86400000 > cutoff) continue
      try {
        rmSync(file, { force: true })
        removed++
      } catch {}
    }
    return removed
  }
}

/**
 * 会话登记表：{stateDir}/shell/sessions/<sessionId>.json。
 * daemon 与 shell-gate 两个写者共用；记录形状 schema 'mesh.shell-session/1'。
 * 写一律原子改名，读者容忍半行与坏 JSON（视为不可读而非会话不存在）。
 */
export class ShellSessionFiles {
  dir: string
  #ready = false
  constructor({ stateDir }: { stateDir: string }) {
    this.dir = join(shellRoot(stateDir), 'sessions')
  }

  #ensure(): void {
    if (this.#ready) return
    ensurePrivateDir(this.dir)
    this.#ready = true
  }

  fileFor(sessionId: string): string {
    ensure(isShellRecordId(sessionId), 'Invalid shell session id')
    return join(this.dir, `${sessionId}.json`)
  }

  connFileFor(leaseId: string): string {
    ensure(LEASE_ID_RE.test(leaseId), 'Invalid shell lease id')
    return join(this.dir, `${leaseId}.conn`)
  }

  readConn(leaseId: string): string | null {
    const file = this.connFileFor(leaseId)
    if (!existsSync(file)) return null
    try {
      return readFileSync(file, 'utf8').trim() || null
    } catch {
      return null
    }
  }

  removeConn(leaseId: string): void {
    try {
      rmSync(this.connFileFor(leaseId), { force: true })
    } catch {}
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.startsWith(`${leaseId}.conn.`) || !name.endsWith('.tmp')) continue
        try {
          rmSync(join(this.dir, name), { force: true })
        } catch {}
      }
    } catch {}
  }

  write(record: Loose): void {
    this.#ensure()
    atomicWriteJson(this.fileFor(record.sessionId), { schema: 'mesh.shell-session/1', ...record })
  }

  read(sessionId: string): Loose | null {
    const file = this.fileFor(sessionId)
    if (!existsSync(file)) return null
    try {
      const record = JSON.parse(readFileSync(file, 'utf8')) as Loose
      return object(record) ? record : null
    } catch {
      return null
    }
  }

  /** 读-改-写合并；会话文件不存在时返回 null（不做隐式创建）。 */
  update(sessionId: string, patch: Loose): Loose | null {
    const record = this.read(sessionId)
    if (!record) return null
    const merged = { ...record, ...patch }
    this.#ensure()
    atomicWriteJson(this.fileFor(sessionId), merged)
    return merged
  }

  /** 全部会话记录（任意状态）；坏文件返回 null 占位由调用方过滤。 */
  list(): Loose[] {
    if (!existsSync(this.dir)) return []
    const out: Loose[] = []
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const record = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as Loose
        if (object(record)) out.push(record)
      } catch {}
    }
    return out
  }

  remove(sessionId: string): void {
    try {
      rmSync(this.fileFor(sessionId), { force: true })
    } catch {}
  }
}
