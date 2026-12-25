/**
 * 跨节点 SSH 通道：在其他节点或本机上执行命令、传文件，打开其他节点的终端。
 * 本机的命令直接执行；其他节点的由目标节点签发证书后用系统 ssh 连接。没有 shell 段或未启用时一律拒绝。
 */
import { sleep } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, object, str } from '@agent-mesh/kernel/errors'
import { CertificateDesk } from './certify.ts'
import { PUBKEY_RE, SELF_KEY, ShellContext, type ShellPorts } from './context.ts'
import { type ExecJob, type ExecOutcome, execJob, execReply } from './exec.ts'
import { transfer } from './io/transfer.ts'
import { LocalExec } from './local.ts'
import type { ShellRecords } from './records.ts'
import { RemoteExec } from './remote.ts'
import { SessionRegistry } from './sessions.ts'

type Loose = Record<string, any>

export class ShellService {
  readonly #x: ShellContext
  readonly #registry: SessionRegistry
  readonly #desk: CertificateDesk
  readonly #local: LocalExec
  readonly #remote: RemoteExec
  #timer?: NodeJS.Timeout
  /** 供控制台查看的记录，每轮回收之后更新；没有 stateDir 时不留。 */
  records?: ShellRecords
  #sweeping = false
  #stopped = false

  constructor(ports: ShellPorts) {
    this.#x = new ShellContext(ports)
    this.#registry = new SessionRegistry(this.#x)
    this.#desk = new CertificateDesk(this.#x, this.#registry)
    this.#local = new LocalExec(this.#x, this.#registry)
    this.#remote = new RemoteExec(this.#x)
  }

  get audit() {
    return this.#x.ports.audit
  }

  get sessionsDir() {
    return this.#x.ports.sessions
  }

  /** 当前生效的 shell 段。 */
  shellConfig(): Loose | undefined {
    return this.#x.shell
  }

  /** mesh.shell.certify；来源节点只取自配对令牌，不信请求体。 */
  certify(owner: string, p: Loose, meta?: Loose): Promise<Loose> {
    return this.#desk.certify(owner, p, meta)
  }

  /** mesh.shell.kill。 */
  killRpc(owner: string, p: Loose, meta?: Loose): Promise<Loose> {
    return this.#desk.kill(owner, p, meta)
  }

  /** 请目标节点签发一次终端会话；带 report 时是 CLI 在会话结束后回报退出码。 */
  async open(_scope: Loose, args: Loose): Promise<Loose> {
    const caller = '@operator'
    if (args.report !== undefined) {
      ensure(object(args.report), 'report must be an object')
      const sessionId = str(args.report.sessionId, 'sessionId', 128)
      const exitCode = integer(args.report.exitCode as number | undefined, 0, 0, 255)
      const session = this.#remote.untrack(sessionId)
      this.#x.ports.audit.append({
        event: 'session-end',
        direction: 'out',
        sessionId,
        exitCode,
        exitReason: 'exited',
        endedAt: new Date().toISOString(),
      })
      // ssh 自身失败的退出码恒为 255：会话没有建立，立即回收目标侧占用的名额。
      if (exitCode === 255 && session) await this.#remote.reclaim(session.target, caller, sessionId)
      return { closed: true, sessionId }
    }
    const target = this.#x.peerKeyFor(str(args.to, 'to', 128))
    ensure(target !== SELF_KEY, 'Target is this node; open a terminal here directly', -32602)
    const publicKey = str(args.publicKey, 'publicKey', 4096).trim()
    ensure(PUBKEY_RE.test(publicKey), 'publicKey must be an OpenSSH public key')
    const issued = await this.#remote.certify(target, caller, 'pty', publicKey)
    this.#remote.track({
      sessionId: issued.sessionId,
      direction: 'out',
      from: `${this.#x.nodeId}/${caller}`,
      target,
      unixUser: issued.unixUser,
      mode: 'pty',
      startedAt: new Date().toISOString(),
    })
    return issued
  }

  readonly #run = (job: ExecJob): Promise<ExecOutcome> => (job.target === SELF_KEY ? this.#local : this.#remote).run(job)

  /** 有界执行一条命令。 */
  async exec(scope: Loose, args: Loose, signal?: AbortSignal): Promise<Loose> {
    return execReply(await this.#run(execJob(this.#x, scope, args, signal)), args)
  }

  transfer(scope: Loose, args: Loose, signal?: AbortSignal): Promise<Loose> {
    return transfer(this.#x, this.#run, scope, args, signal)
  }

  /** 双向在线会话。 */
  sessions(): Loose {
    this.#x.pullConfig()
    return { sessions: [...this.#registry.view(), ...this.#remote.view()] }
  }

  /** 登记在本节点的直接终止，本节点发起的转给目标节点；重复终止返回成功。 */
  async kill(scope: Loose, sessionId: string): Promise<Loose> {
    str(sessionId, 'sessionId', 128)
    const record = this.#x.ports.sessions.read(sessionId)
    if (record) return this.#registry.terminate(record, `${this.#x.nodeId}/${this.#x.callerOf(scope)}`)
    const remote = await this.#remote.kill(sessionId)
    if (remote) return remote
    if (this.#x.killed.has(sessionId)) return { killed: true, sessionId, already: true }
    throw new MeshError(-32004, 'Unknown shell session')
  }

  /** 一轮回收：先处理登记在本节点的会话，再断开本节点空闲的连接。 */
  async sweep(): Promise<void> {
    if (this.#sweeping || this.#stopped) return
    this.#sweeping = true
    try {
      this.#x.pullConfig()
      const now = this.#x.now()
      await this.#registry.sweep(now)
      this.#remote.sweep(now)
      try {
        this.records?.sync()
      } catch (e) {
        this.#x.diagnose(e)
      }
    } finally {
      this.#sweeping = false
    }
  }

  /** 清掉上次残留的连接，并开始周期回收。 */
  start({ sweepMs = 5000 }: { sweepMs?: number } = {}): void {
    try {
      this.#x.ports.clearLinks?.()
    } catch (e) {
      this.#x.diagnose(e)
    }
    void this.sweep()
    this.#timer = setInterval(() => {
      void this.sweep()
    }, sweepMs)
    this.#timer.unref?.()
  }

  async close(): Promise<void> {
    this.#stopped = true
    if (this.#timer) clearInterval(this.#timer)
    await Promise.all([this.#local.close(), this.#remote.close()])
    while (this.#sweeping) await sleep(10)
  }
}
