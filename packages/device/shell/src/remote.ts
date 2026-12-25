/**
 * 在其他节点上执行。同一个调用方到同一个节点共用一条 SSH 连接：第一次用时签证书登录，
 * 之后的命令直接走这条连接，空闲够久再断开。传文件另用连接，大文件不会堵住命令。
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { ensure, integer, MeshError, object } from '@agent-mesh/kernel/errors'
import type { ShellContext } from './context.ts'
import { commandLine, type ExecJob, type ExecOutcome, exitReasonOf, outcomeOf, runLimits } from './exec.ts'
import type { Issued, PendingLink, SshLink } from './io/link.ts'
import type { RunResult } from './io/run.ts'

type Loose = Record<string, any>

/** 一条连接同时跑的命令数。sshd 默认每条连接最多 10 个会话，留两个给正在收尾的命令。 */
const CAPACITY = 8
/** 传文件的连接一条先只传一个，开满这么多条以后才共用。 */
const FILE_LINKS = 3
/** 空闲的连接要赶在目标节点断开之前由本节点断开，免得命令正好发到断开的连接上。 */
const idleLead = (idleMs: number): number => Math.min(60000, idleMs / 10)
/** ssh 退出码 255 可能是连接断了，也可能就是命令的退出码；多等一会儿看连接有没有断。 */
const LOST_WAIT_MS = 500
/** 目标节点的入口程序没有执行命令，直接拒绝。 */
const REFUSED = /^agent-mesh: exec lease rejected \(([a-z-]+)\)\s*$/

interface Connection {
  readonly peer: string
  readonly caller: string
  /** 只用来传文件。 */
  readonly bulk: boolean
  readonly from: string
  /** 登录完成；失败时报错。 */
  ready: Promise<void>
  /** 没登录成功，或者已经断开并记完审计。 */
  gone: Promise<void>
  /** 签发之后才有编号和系统账号。 */
  id?: string
  unixUser?: string
  pending?: PendingLink
  ssh?: SshLink
  /** 正在用这条连接的命令数，包括等它登录的。 */
  busy: number
  seq: number
  /** 不再接新命令：已经断开，或者目标节点不认它了。 */
  retired: boolean
  closeReason?: string
  idleMs: number
  startedAt: number
  lastUsedAt: number
  timings: Loose
}

export class RemoteExec {
  readonly #x: ShellContext
  /** 从开始登录到断开的全部连接，停机时等它们收尾。 */
  readonly #pool = new Set<Connection>()
  /** 本节点发起、登记在目标节点的会话：正在执行的命令和打开着的终端。 */
  readonly #sessions = new Map<string, Loose>()
  #stopped = false

  constructor(context: ShellContext) {
    this.#x = context
  }

  async run(job: ExecJob): Promise<ExecOutcome> {
    const requestedAt = this.#x.now()
    for (let attempt = 1; ; attempt++) {
      const { conn, opened } = this.#take(job)
      let refusal: string
      try {
        await conn.ready
        ensure(!job.signal?.aborted, 'Canceled before the command started', -32006)
        const result = await this.#execute(conn, job, opened, requestedAt)
        if (typeof result !== 'string') return result
        refusal = result
      } finally {
        this.#release(conn)
      }
      // 命令确定没有执行，换一条新连接再试一次。其他失败都不重发，免得重复执行。
      if (attempt === 2) throw new MeshError(-32006, `${job.target} did not accept the command: ${refusal}`, 'SHELL_REFUSED')
    }
  }

  /** 请目标节点签一张证书；要不到时记一条审计。 */
  async certify(peer: string, caller: string, mode: 'pty' | 'exec-lease', publicKey: string): Promise<Issued & Loose> {
    try {
      const issued = await this.#rpc(peer, 'mesh.shell.certify', { node: this.#x.nodeId, caller, mode, publicKey })
      ensure(object(issued) && typeof issued.sessionId === 'string', 'Malformed shell certify reply', -32006)
      this.#audit({
        event: 'certify',
        sessionId: issued.sessionId,
        certKeyId: issued.sessionId,
        from: `${this.#x.nodeId}/${caller}`,
        target: { nodeId: peer, unixUser: issued.unixUser, mode },
        unixUser: issued.unixUser,
        expiresAt: issued.expiresAt,
      })
      return issued as Issued & Loose
    } catch (e) {
      const err = e as Loose
      const reason = err?.reason === 'PEER_UNREACHABLE' ? 'peer-unreachable' : (err?.reason ?? 'peer-error')
      this.#audit({
        event: 'deny',
        sessionId: null,
        from: `${this.#x.nodeId}/${caller}`,
        target: { nodeId: peer, mode: mode === 'pty' ? mode : 'exec' },
        reason,
        exitReason: reason,
        error: err?.message ?? String(e),
      })
      throw e
    }
  }

  track(session: Loose): void {
    this.#sessions.set(session.sessionId, session)
  }
  /** 会话已在本机结束：取出登记并移除。 */
  untrack(sessionId: string): Loose | undefined {
    const session = this.#sessions.get(sessionId)
    this.#sessions.delete(sessionId)
    return session
  }

  /** 保持着的连接，和本节点发起、还没结束的会话。 */
  view(): Loose[] {
    const links = [...this.#pool]
      .filter((conn) => conn.ssh && !conn.retired)
      .map((conn) => ({
        sessionId: conn.id,
        direction: 'out',
        from: conn.from,
        target: conn.peer,
        unixUser: conn.unixUser,
        mode: 'exec-lease',
        status: 'leased',
        startedAt: new Date(conn.startedAt).toISOString(),
        lastActivity: new Date(conn.lastUsedAt).toISOString(),
        execCount: conn.seq,
      }))
    return [...links, ...this.#sessions.values()]
  }

  /** 终止本节点发起的会话；不是本节点发起的返回 undefined。 */
  async kill(sessionId: string): Promise<Loose | undefined> {
    const conn = [...this.#pool].find(({ id }) => id === sessionId)
    if (conn) {
      const already = conn.closeReason !== undefined
      this.#close(conn, 'killed')
      this.#x.markKilled(sessionId)
      return { killed: true, sessionId, ...(already ? { already } : {}) }
    }
    const session = this.#sessions.get(sessionId)
    return session && this.#killRemote(session, 'killed-by-operator')
  }

  /** 连接没建成时请目标节点立即收回名额；失败不影响调用方，目标节点到期也会自己清掉。 */
  async reclaim(peer: string, caller: string, sessionId: string): Promise<void> {
    const reason = 'handshake-failed'
    try {
      const result = await this.#rpc(peer, 'mesh.shell.kill', { node: this.#x.nodeId, caller, sessionId, abort: true, reason })
      if (result?.aborted === true)
        this.#audit({ event: 'aborted', sessionId, from: `${this.#x.nodeId}/${caller}`, target: { nodeId: peer }, reason, exitReason: reason })
    } catch (e) {
      this.#x.diagnose(e)
    }
  }

  /** 断开空闲够久的连接。 */
  sweep(now: number): void {
    for (const conn of this.#pool) if (!conn.busy && now - conn.lastUsedAt > conn.idleMs - idleLead(conn.idleMs)) this.#close(conn, 'idle')
  }

  /** 停机时断开全部连接。目标节点发现连接断开后，自己终止还在跑的命令。 */
  async close(): Promise<void> {
    this.#stopped = true
    const closing = [...this.#pool].map((conn) => {
      this.#close(conn, 'shutdown')
      return conn.gone
    })
    await Promise.race([Promise.all(closing), sleep(2000, undefined, { ref: false })])
  }

  async #rpc(peer: string, method: string, params: Loose): Promise<Loose> {
    const { peer: client } = this.#x.ports
    if (!client) throw new MeshError(-32004, 'Peer calls are not available')
    return (await client.rpc(peer, method, params)) as Loose
  }

  #audit(event: Loose): void {
    this.#x.ports.audit.append({ direction: 'out', ...event })
  }

  /** 占一个位置：有空位的连接直接用，没有就新开一条。 */
  #take({ target, caller, bulk = false }: ExecJob): { conn: Connection; opened: boolean } {
    const links = [...this.#pool].filter((conn) => conn.peer === target && conn.caller === caller && conn.bulk === bulk && !conn.retired)
    const room = bulk && links.length < FILE_LINKS ? 1 : CAPACITY
    const [free] = links.filter(({ busy }) => busy < room).sort((a, b) => a.busy - b.busy)
    const conn = free ?? this.#open(target, caller, bulk)
    conn.busy++
    return { conn, opened: !free }
  }

  #release(conn: Connection): void {
    conn.busy--
    conn.lastUsedAt = this.#x.now()
    if (conn.retired) this.#retire(conn)
  }

  /** 不再接新命令，上面的命令都结束后断开。 */
  #retire(conn: Connection): void {
    conn.retired = true
    if (!conn.busy) this.#close(conn, 'disconnected')
  }

  #open(peer: string, caller: string, bulk: boolean): Connection {
    const now = this.#x.now()
    const conn: Connection = {
      peer,
      caller,
      bulk,
      from: `${this.#x.nodeId}/${caller}`,
      ready: Promise.resolve(),
      gone: Promise.resolve(),
      busy: 0,
      seq: 0,
      retired: false,
      idleMs: 1800000,
      startedAt: now,
      lastUsedAt: now,
      timings: {},
    }
    this.#pool.add(conn)
    conn.ready = this.#connect(conn)
    conn.gone = conn.ready
      .then(
        () => this.#ended(conn),
        () => undefined,
      )
      .catch((e) => this.#x.diagnose(e))
      .finally(() => this.#pool.delete(conn))
    return conn
  }

  /** 签证书并登录。登录偶尔会超时，用同一张证书再试一次。 */
  async #connect(conn: Connection): Promise<void> {
    const { now, ports } = this.#x
    try {
      const startedAt = now()
      ensure(!this.#stopped, 'Shutting down', -32006)
      const pending = ports.link()
      conn.pending = pending
      const keyed = now()
      const issued = await this.certify(conn.peer, conn.caller, 'exec-lease', pending.publicKey)
      const certified = now()
      conn.id = issued.sessionId
      conn.unixUser = issued.unixUser
      conn.idleMs = integer(issued.idleMs, conn.idleMs, 1000, 86400000)
      conn.ssh = await pending.login(issued).catch((e) => {
        ensure(!conn.retired, 'Shutting down', -32006)
        this.#x.diagnose(e)
        return pending.login(issued)
      })
      conn.timings = { keygenMs: keyed - startedAt, certifyMs: certified - keyed, masterMs: now() - certified }
      conn.startedAt = conn.lastUsedAt = now()
      if (conn.retired) conn.ssh.close()
    } catch (e) {
      conn.retired = true
      conn.pending?.discard()
      if (!conn.id) throw e
      const error = (e as Error)?.message ?? String(e)
      this.#audit({ event: 'lease-end', sessionId: conn.id, from: conn.from, reason: 'master-failed', exitReason: 'master-failed', execCount: 0, error })
      await this.reclaim(conn.peer, conn.caller, conn.id)
      throw e instanceof MeshError ? e : new MeshError(-32006, `${conn.peer}: ${error}`, 'SSH_LOGIN_FAILED')
    }
  }

  #close(conn: Connection, reason: string): void {
    conn.closeReason ??= reason
    conn.retired = true
    if (conn.ssh) conn.ssh.close()
    else conn.pending?.discard()
  }

  /** 等连接断开，记一条审计。 */
  async #ended(conn: Connection): Promise<void> {
    await conn.ssh?.closed
    conn.retired = true
    const reason = conn.closeReason ?? 'disconnected'
    this.#audit({ event: 'lease-end', sessionId: conn.id, from: conn.from, reason, exitReason: reason, execCount: conn.seq })
  }

  /** 在连接上执行一条命令。命令没有发出或被目标节点拒绝时，返回拒绝原因。 */
  async #execute(conn: Connection, job: ExecJob, opened: boolean, requestedAt: number): Promise<ExecOutcome | string> {
    const ssh = conn.ssh as SshLink
    if (ssh.dead) return 'disconnected'
    const { now, ports } = this.#x
    const seq = ++conn.seq
    const sessionId = `${conn.id}~${seq}`
    const startedAt = now()
    const session = {
      sessionId,
      leaseId: conn.id,
      direction: 'out',
      from: conn.from,
      target: conn.peer,
      unixUser: conn.unixUser,
      mode: 'exec',
      startedAt: new Date(startedAt).toISOString(),
    }
    const finished = (detail: Loose) =>
      this.#audit({
        event: 'exec-finished',
        sessionId,
        leaseId: conn.id,
        seq,
        from: conn.from,
        target: { nodeId: conn.peer, unixUser: conn.unixUser, mode: 'exec' },
        command: this.#x.safe(job.command),
        startedAt: session.startedAt,
        endedAt: new Date(now()).toISOString(),
        reused: !opened,
        ...detail,
      })
    this.#sessions.set(sessionId, session)
    let run: RunResult
    try {
      run = await ports.run({ file: 'ssh', args: ssh.argv(`#mesh-exec:${seq}\n${commandLine(job)}`), ...runLimits(job) })
    } catch (e) {
      finished({ remoteExitCode: null, exitReason: 'transport-error', error: (e as Error)?.message ?? String(e) })
      throw e
    } finally {
      this.#sessions.delete(sessionId)
    }
    const durationMs = Math.max(0, now() - startedAt)

    const refusal = run.code === 255 && !run.bytesOut ? REFUSED.exec(run.stderr)?.[1] : undefined
    if (refusal) {
      // 目标节点不认这条连接，更早建的其他连接多半也一样，都换掉。
      if (!conn.retired) for (const other of this.#pool) if (other.peer === conn.peer && other.caller === conn.caller) this.#retire(other)
      return refusal
    }
    const stopped = run.timedOut || run.canceled
    const lost = !stopped && run.code === 255 && (await Promise.race([ssh.closed.then(() => true), sleep(LOST_WAIT_MS, false)]))
    const exitReason = this.#x.killed.has(sessionId) ? 'killed' : lost ? 'disconnected' : exitReasonOf(run)
    const connected = opened ? conn.timings : { keygenMs: 0, certifyMs: 0, masterMs: 0 }
    const timings = { ...connected, sshMs: durationMs, totalMs: Math.max(0, now() - requestedAt), reused: !opened }
    const outcome = outcomeOf(sessionId, run, exitReason, durationMs, timings)
    const { bytesIn, bytesOut, bytesErr } = run
    finished({ remoteExitCode: outcome.exitCode, exitReason, bytesIn, bytesOut, bytesErr, durationMs, timings })
    // 本机的 ssh 已经停了，远端的进程还要目标节点去终止。目标节点联系不上时，这条连接也不再用。
    if (stopped)
      await this.#killRemote(session, exitReason).catch((e) => {
        if (e?.code !== -32004) conn.retired = true
      })
    return outcome
  }

  /** 请目标节点终止会话，成功后写本机审计并清登记。 */
  async #killRemote({ sessionId, from, target }: Loose, reason: string): Promise<Loose> {
    const caller = String(from).slice(String(from).indexOf('/') + 1)
    const result = await this.#rpc(target, 'mesh.shell.kill', { node: this.#x.nodeId, caller, sessionId, reason })
    this.#sessions.delete(sessionId)
    this.#x.markKilled(sessionId)
    this.#audit({ event: 'kill', sessionId, from, target: { nodeId: target }, reason, exitReason: reason })
    return result
  }
}
