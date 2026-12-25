/** 登记在本节点的会话：查看、终止、名额统计、周期回收与对应审计。 */
import { sleep } from '@agent-mesh/kernel/crypto'
import type { ShellContext } from './context.ts'
import { LEASE_EXEC_ID_RE, LEASE_ID_RE } from './io/files.ts'

type Loose = Record<string, any>

/** 发起侧建连失败时允许上报的回收原因。 */
const ABORT_REASONS: ReadonlySet<string> = new Set(['handshake-failed', 'never-connected'])

/**
 * 决定信号发给谁。进程组号必须是大于 1 的整数且不是守护自己：`kill(-1)` 会发给当前用户的全部进程。
 * 单个 pid 同样要求，并跳过已被进程组覆盖的。返回 null 表示没有合法目标，调用方必须写审计，不能静默跳过。
 */
export const resolveKillTarget = (record: Loose): { pgid: number | null; pid: number | null } | null => {
  const rawPgid = record.pgid ?? record.pid
  const pgid = Number.isInteger(rawPgid) && rawPgid > 1 && rawPgid !== process.pid ? (rawPgid as number) : null
  const rawPid = record.pid
  const pid = Number.isInteger(rawPid) && rawPid > 1 && rawPid !== process.pid && rawPid !== rawPgid ? (rawPid as number) : null
  return pgid === null && pid === null ? null : { pgid, pid }
}

const timeOf = (value: unknown): number => Date.parse(String(value ?? '')) || 0
const iso = (at: number): string => new Date(at).toISOString()

export class SessionRegistry {
  readonly #x: ShellContext
  readonly #killing = new Set<string>()
  /** 本进程启动、还没写回结果的本机命令。 */
  readonly #own = new Set<string>()

  constructor(context: ShellContext) {
    this.#x = context
  }

  #readConn(leaseId: string): string | null {
    return this.#x.ports.sessions.readConn?.(leaseId) ?? null
  }

  /** 登记一条本机命令；返回的函数在它结束时写回结果，由回收补审计。 */
  begin(record: Loose): (end: Loose) => void {
    const { sessionId } = record
    this.#x.ports.sessions.write({ ...record, local: true, status: 'running' })
    this.#own.add(sessionId)
    return (end) => {
      this.#own.delete(sessionId)
      this.#x.ports.sessions.update(sessionId, { ...end, status: 'ended' })
    }
  }

  /** 占名额的会话：打开着的终端，和还没连上或正在执行命令的共用连接。空闲的连接和本机命令不算。 */
  occupied(): Loose[] {
    const records = this.#x.ports.sessions.list()
    const active = new Set(records.filter((r: Loose) => r.leaseId && r.status === 'running').map((r: Loose) => r.leaseId))
    return records.filter((r: Loose) =>
      r.status === 'leased' ? active.has(r.sessionId) || !this.#readConn(r.sessionId) : r.mode === 'pty' && ['awaiting', 'running'].includes(r.status),
    )
  }

  /** 仍在线（待连接、运行中、保持着连接）的会话。 */
  view(): Loose[] {
    return this.#x.ports.sessions
      .list()
      .filter((r: Loose) => ['awaiting', 'running', 'leased'].includes(r.status))
      .map((r: Loose) => ({
        sessionId: r.sessionId,
        direction: 'in' as const,
        from: r.from,
        target: this.#x.nodeId,
        unixUser: r.unixUser,
        mode: r.mode,
        remoteAddress: r.remoteAddress ?? null,
        status: r.status,
        pid: r.pid ?? null,
        startedAt: r.startedAt ?? r.createdAt,
        lastActivity: r.lastUsedAt ?? r.startedAt ?? r.createdAt,
        ...(r.status === 'leased' ? { execCount: r.execCount ?? 0 } : {}),
        ...(r.leaseId ? { leaseId: r.leaseId } : {}),
      }))
  }

  /** 本机 operator 终止一个已登记的会话。 */
  terminate(record: Loose, killedBy: string, reason?: string): Promise<Loose> {
    return LEASE_ID_RE.test(record.sessionId) ? this.endLease(record, 'killed', killedBy) : this.#killRecord(record, killedBy, reason)
  }

  /** 发起侧建连失败的名额回收：已经连上的不动。 */
  async abort(record: Loose, abortedBy: string, reason: unknown): Promise<Loose> {
    const sessionId = record.sessionId as string
    const exitReason = ABORT_REASONS.has(reason as string) ? (reason as string) : 'handshake-failed'
    if (LEASE_ID_RE.test(sessionId) ? this.#readConn(sessionId) : record.status !== 'awaiting') return { aborted: false, sessionId, status: record.status }
    if (LEASE_ID_RE.test(sessionId)) await this.endLease(record, exitReason, abortedBy)
    else {
      this.#x.ports.sessions.remove(sessionId)
      this.#audit(record, 'aborted', exitReason, { abortedBy, createdAt: record.createdAt ?? null })
    }
    return { aborted: true, sessionId }
  }

  /** 终止登记在本节点的终端或命令，并记审计；没记过开始的先补上。 */
  async #killRecord(record: Loose, killedBy: string, reason = 'killed-by-operator'): Promise<Loose> {
    const sessionId = record.sessionId as string
    if (this.#killing.has(sessionId)) return { killed: true, sessionId, already: true }
    if (record.status === 'ended') return { killed: true, sessionId, already: true, ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}) }
    this.#killing.add(sessionId)
    // 先记下再发信号：等结果的一方据此知道命令是被终止的。
    this.#x.markKilled(sessionId)
    if (record.status === 'running' && !record.startedAudited) this.#auditStart(record)
    try {
      // 目标非法时跳过信号但照旧收敛 ended，exitReason 记 kill-skipped-invalid-target。
      const exitReason = record.status === 'running' && (await this.#killGroup(record)) === 'skipped' ? 'kill-skipped-invalid-target' : reason
      const endedAt = new Date().toISOString()
      const ended = this.#x.ports.sessions.update(sessionId, { status: 'ended', endedAt, exitReason })
      this.#audit(record, 'kill', reason, { exitReason, killedBy, startedAt: record.startedAt ?? record.createdAt, endedAt })
      this.#x.ports.sessions.remove(sessionId)
      return { killed: true, sessionId, unixUser: record.unixUser, ...(ended?.exitCode !== undefined ? { exitCode: ended.exitCode } : {}) }
    } finally {
      this.#killing.delete(sessionId)
    }
  }

  /** 会话登记的一条审计。 */
  #audit(record: Loose, event: string, reason: string | undefined, detail: Loose = {}): void {
    this.#x.ports.audit.append({
      event,
      direction: 'in',
      sessionId: record.sessionId,
      ...(record.leaseId ? { leaseId: record.leaseId, seq: record.seq } : {}),
      from: record.from,
      unixUser: record.unixUser,
      ...(reason === undefined ? {} : { reason, exitReason: reason, endedAt: new Date().toISOString() }),
      ...detail,
    })
  }

  /** 会话开始的审计：交互会话记 session-start，执行记 exec-requested。 */
  #auditStart(record: Loose): void {
    this.#audit(record, record.mode === 'exec' ? 'exec-requested' : 'session-start', undefined, {
      certKeyId: record.certKeyId,
      grant: record.grant,
      grantMatchType: record.grantMatchType,
      remoteAddress: record.remoteAddress ?? null,
      startedAt: record.startedAt,
      ...(record.command ? { command: this.#x.safe(record.command) } : {}),
    })
  }

  /** 会话结束的审计，没记过开始的先补上。durationMs 从真正开始算起，不是从签发证书算起。 */
  #auditEnd(record: Loose, now: number, reason?: string): void {
    if (!record.startedAudited) this.#auditStart(record)
    const exec = record.mode === 'exec'
    const endedAt = record.endedAt ?? iso(now)
    this.#audit(record, exec ? 'exec-finished' : 'session-end', reason ?? record.exitReason ?? 'exited', {
      ...(exec
        ? { remoteExitCode: record.exitCode ?? null, bytesOut: record.bytesOut ?? null, bytesErr: record.bytesErr ?? null }
        : { exitCode: record.exitCode ?? null }),
      startedAt: record.startedAt,
      endedAt,
      durationMs: record.startedAt ? timeOf(endedAt) - timeOf(record.startedAt) : null,
      ...(record.command ? { command: this.#x.safe(record.command) } : {}),
    })
  }

  /** 登记早于本机上次开机：进程一定不在了，进程号可能已经属于别的程序，不能发信号。 */
  #beforeBoot(record: Loose): boolean {
    const bootedAt = this.#x.ports.bootedAt?.()
    return bootedAt !== undefined && timeOf(record.startedAt ?? record.createdAt) < bootedAt
  }

  /** 终止进程组或单个进程；没有合法目标时只写审计并返回 'skipped'，调用方照常把会话记为结束。 */
  async #killGroup(record: Loose): Promise<'killed' | 'skipped'> {
    if (this.#beforeBoot(record)) return 'killed'
    const target = resolveKillTarget(record)
    if (!target) {
      this.#audit(record, 'kill-skipped-invalid-target', 'kill-skipped-invalid-target', { pgid: record.pgid ?? null, pid: record.pid ?? null })
      return 'skipped'
    }
    if (target.pgid !== null) {
      try {
        process.kill(-target.pgid, 'SIGHUP')
      } catch {}
      await sleep(200)
      try {
        process.kill(-target.pgid, 'SIGKILL')
      } catch {}
    }
    if (target.pid !== null) {
      try {
        process.kill(target.pid, 'SIGKILL')
      } catch {}
    }
    return 'killed'
  }

  /** 终止连接对应的 sshd 进程；进程号已经不是 sshd 时不动它。 */
  async #disconnect(record: Loose): Promise<'skipped' | undefined> {
    const pid = Number(this.#readConn(record.sessionId))
    if (!Number.isSafeInteger(pid) || pid <= 1) return undefined
    if (this.#beforeBoot(record)) return 'skipped'
    const comm = await Promise.resolve(this.#x.ports.procName?.(pid)).catch(() => null)
    if (!comm || !/sshd/.test(comm)) return 'skipped'
    try {
      process.kill(pid, 'SIGTERM')
      await sleep(500)
      process.kill(pid, 'SIGKILL')
    } catch {}
    return undefined
  }

  /** 收掉一条共用连接：终止上面还在跑的命令，断开它的 sshd 连接，再清掉登记。 */
  async endLease(record: Loose, reason: string, killedBy?: string): Promise<Loose> {
    const leaseId = record.sessionId as string
    if (this.#killing.has(leaseId)) return { killed: true, sessionId: leaseId, already: true }
    this.#killing.add(leaseId)
    try {
      const now = this.#x.now()
      const commands = this.#x.ports.sessions.list().filter((r: Loose) => r.leaseId === leaseId)
      for (const command of commands) {
        const running = command.status === 'running'
        if (running) await this.#killGroup(command)
        this.#auditEnd(command, now, running ? reason : undefined)
        this.#x.ports.sessions.remove(command.sessionId)
      }
      const sshdKill = await this.#disconnect(record)
      this.#audit(record, 'lease-end', reason, {
        execCount: (record.execCount ?? 0) + commands.filter((r: Loose) => !r.startedAudited).length,
        createdAt: record.createdAt,
        endedAt: iso(now),
        ...(killedBy ? { killedBy } : {}),
        ...(sshdKill ? { sshdKill } : {}),
      })
      this.#x.ports.sessions.remove(leaseId)
      this.#x.ports.sessions.removeConn?.(leaseId)
      this.#x.markKilled(leaseId)
      return { killed: true, sessionId: leaseId, unixUser: record.unixUser }
    } finally {
      this.#killing.delete(leaseId)
    }
  }

  /**
   * 周期回收。没连上的过期；授权被撤的终止；进程已死的补结束审计；超时长或超空闲的终止；
   * 已结束的补齐审计后删除登记。
   */
  async sweep(now: number): Promise<void> {
    const records = this.#x.ports.sessions.list()
    if (!records.length) return
    const commands = records.filter((r: Loose) => LEASE_EXEC_ID_RE.test(r.sessionId))
    const leases = records.filter((r: Loose) => LEASE_ID_RE.test(r.sessionId))
    const others = records.filter((r: Loose) => !commands.includes(r) && !leases.includes(r))

    // 登记和连接都读完才查进程：反过来的话，中间新登记的会话和刚连上的连接会被当成进程已死。
    const connected = new Map(leases.map((r) => [r.sessionId as string, this.#readConn(r.sessionId)]))
    const live = await this.#x.ports.pids?.()
    // 查进程期间正常结束的会话已经改了登记，留给下一轮；本进程启动的命令由它自己写回结果。
    const vanished = (r: Loose): boolean =>
      !this.#own.has(r.sessionId) &&
      (this.#beforeBoot(r) || (Boolean(live) && typeof r.pid === 'number' && !live!.has(r.pid))) &&
      this.#x.ports.sessions.read(r.sessionId)?.status === 'running'

    for (const record of others) await this.#attempt(() => this.#sweepSession(record, now, vanished))
    const running = new Set<string>()
    for (const command of commands) await this.#attempt(async () => (await this.#sweepCommand(command, now, vanished)) && running.add(command.leaseId))
    for (const lease of leases) await this.#attempt(() => this.#sweepLease(lease, now, connected.get(lease.sessionId) ?? null, live ?? null, running))
  }

  async #attempt(run: () => Promise<unknown>): Promise<void> {
    try {
      await run()
    } catch (e) {
      this.#x.diagnose(e)
    }
  }

  /** 终端和本机命令。 */
  async #sweepSession(record: Loose, now: number, vanished: (r: Loose) => boolean): Promise<void> {
    const { sessions } = this.#x.ports
    const { sessionId, status } = record
    const end = async (event: string, reason: string, detail: Loose = {}) => {
      if (status === 'running') await this.#killGroup(record)
      this.#audit(record, event, reason, detail)
      sessions.remove(sessionId)
    }
    if (status === 'awaiting') {
      if (now > timeOf(record.expiresAt)) await end('expired', 'never-connected')
      return
    }
    if (status === 'ended') {
      this.#auditEnd(record, now)
      sessions.remove(sessionId)
      return
    }
    if (status !== 'running') return
    if (!record.startedAudited) {
      this.#auditStart(record)
      sessions.update(sessionId, { startedAudited: true })
      record.startedAudited = true
    }
    const { startedAt } = record
    if (!this.#x.grantFor(record.from, record.mode, record.unixUser)) return end('grant-revoked', 'grant-revoked', { startedAt })
    if (vanished(record)) {
      this.#auditEnd(record, now, 'orphaned')
      sessions.remove(sessionId)
      return
    }
    const started = timeOf(startedAt ?? record.createdAt)
    if (now - started > (record.maxSessionMs as number)) return end('expired', 'max-duration', { maxSessionMs: record.maxSessionMs, startedAt })
    if (record.mode === 'exec' || !record.idleMs) return
    const activity = typeof record.tty === 'string' ? this.#x.ports.ttyActivity?.(record.tty) : null
    if (now - Math.max(started, activity ?? started) > (record.idleMs as number)) return end('expired', 'idle', { startedAt })
  }

  /** 共用连接上的一条命令；还在跑时返回 true。 */
  async #sweepCommand(command: Loose, now: number, vanished: (r: Loose) => boolean): Promise<boolean> {
    const { sessions } = this.#x.ports
    const lease = sessions.read(command.leaseId)
    const conn = this.#readConn(command.leaseId)
    const started = command.status === 'running'
    if (lease?.status !== 'leased' || (conn !== null && command.sshdPid !== undefined && String(command.sshdPid) !== conn)) {
      if (started) await this.#killGroup(command)
      this.#auditEnd(command, now, started ? 'lease-orphan' : undefined)
      sessions.remove(command.sessionId)
      return false
    }
    const gone = started && vanished(command)
    const running = started && !gone
    const usedAt = running ? now : Math.max(timeOf(lease.lastUsedAt ?? lease.createdAt), timeOf(command.startedAt), timeOf(command.endedAt))
    sessions.update(command.leaseId, { lastUsedAt: iso(usedAt), execCount: (lease.execCount ?? 0) + (command.startedAudited ? 0 : 1) })
    if (running) {
      if (!command.startedAudited) {
        this.#auditStart(command)
        sessions.update(command.sessionId, { startedAudited: true })
      }
      return true
    }
    this.#auditEnd(command, now, gone ? 'orphaned' : undefined)
    sessions.remove(command.sessionId)
    return false
  }

  /** 共用连接。conn 是查进程之前读到的 sshd 进程号，null 表示那时还没连上。 */
  async #sweepLease(record: Loose, now: number, conn: string | null, live: Set<number> | null, running: Set<string>): Promise<void> {
    const leaseId = record.sessionId as string
    const lease = this.#x.ports.sessions.read(leaseId) ?? record
    if (lease.status !== 'leased') return
    if (!this.#x.grantFor(lease.from, 'exec', lease.unixUser)) await this.endLease(lease, 'revoked')
    else if (conn === null) {
      if (now > timeOf(lease.expiresAt) && this.#readConn(leaseId) === null) await this.endLease(lease, 'never-connected')
    } else if (this.#beforeBoot(lease) || (live && !live.has(Number(conn)))) await this.endLease(lease, 'disconnected')
    else if (!running.has(leaseId) && now - timeOf(lease.lastUsedAt ?? lease.createdAt) > (lease.idleMs as number)) await this.endLease(lease, 'idle')
  }
}
