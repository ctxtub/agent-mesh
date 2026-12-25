/** 通道的共用部分：注入的系统接口、可热加载的 shell 配置、授权判定与调用方识别。 */
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import type { ShellAuditLog, ShellSessionFiles } from './io/files.ts'
import type { PendingLink } from './io/link.ts'
import type { LocalShell } from './io/local-shell.ts'
import type { RunOptions, RunResult } from './io/run.ts'

type Loose = Record<string, any>

/** 本机目标的内部路由键；同名 peer 优先，未命中时才解析为本机。 */
export const SELF_KEY = '@self'
/** 调用方：'@operator' 或节点内 agentId。 */
export const CALLER_RE = /^@operator$|^[a-z][a-z0-9-]{0,62}$/
/** OpenSSH 公钥单行（类型 + base64 + 可选注释；拒绝私钥和多行内容）。 */
export const PUBKEY_RE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]+( \S{1,64})?$/

/** 系统接口全部由外部传入，本机实现见 io/system.ts。 */
export interface ShellPorts {
  config: Loose
  peer?: { rpc(key: string, method: string, params: Loose, signal?: AbortSignal): Promise<unknown> } | null
  audit: Pick<ShellAuditLog, 'append' | 'read'>
  sessions: Pick<ShellSessionFiles, 'write' | 'read' | 'update' | 'list' | 'remove'> & Partial<Pick<ShellSessionFiles, 'readConn' | 'removeConn'>>
  /** 签发证书，返回单行文本。 */
  sign: (opts: {
    caFile: string
    publicKey: string
    sessionId: string
    principal: string
    validityMs: number
    sourceAddress?: string | null
    pty: boolean
  }) => string
  /** 读 sshd 主机公钥单行；不可读返回 null。 */
  hostKey: (hostKeyFile: unknown) => string | null
  /** 缺省 CA 私钥不存在时生成。 */
  ensureCa: (caFile: string) => void
  /** 缺省 CA 私钥路径（未配置 caKeyFile 时使用）。 */
  defaultCaFile: string
  /** 终端最近一次输入或输出的时间。 */
  ttyActivity?: (path: string) => number | null
  /** 本机存活 pid 快照；null 表示不可判定。 */
  pids?: () => Promise<Set<number> | null>
  /** 目标进程 comm 探测；无法判定返回 null。 */
  procName?: (pid: number) => Promise<string | null> | string | null
  /** 本机上次开机的时间。更早登记的进程都已经不在，那些进程号可能已经属于别的程序。 */
  bootedAt?: () => number
  /** 重读配置文件：返回 {shell} 表示已变更，undefined 表示没变；抛错时沿用旧配置。 */
  reload?: () => { shell: Loose | undefined } | undefined
  /** 有界执行一个本机进程。 */
  run: (opts: RunOptions) => Promise<RunResult>
  /** 本机命令的启动方式。 */
  localShell: () => LocalShell
  /** 准备一条到其他节点的共用连接。 */
  link: () => PendingLink
  /** 清掉上次运行留下的连接。 */
  clearLinks?: () => void
  /** 审计里命令等自由文本的脱敏。 */
  safe?: (value: unknown) => string
  diagnose?: (error: unknown) => void
  now?: () => number
}

export interface Grant {
  grant: Loose
  matchType: 'exact' | 'node-wildcard'
}

/** 谁在请求：来源节点已经证实，调用方由它自报。 */
export interface Requester {
  /** 已证实的来源节点，认不出时为 null。 */
  node: string | null
  caller: string
  principal: string
  remoteAddress?: string | null
}

export class ShellContext {
  readonly ports: ShellPorts
  readonly config: Loose
  /** 当前生效的 shell 段，热加载后替换。 */
  shell: Loose | undefined
  /** 已终止的会话：重复终止返回成功而不是报未知会话。 */
  readonly killed = new Map<string, number>()
  readonly now = (): number => this.ports.now?.() ?? Date.now()

  constructor(ports: ShellPorts) {
    this.ports = ports
    this.config = ports.config ?? {}
    this.shell = this.config.shell
  }

  get nodeId(): string {
    return this.config.nodeId
  }

  /** 记下已终止的会话；超过 128 条时清掉十分钟前的。 */
  markKilled(sessionId: string): void {
    const now = Date.now()
    this.killed.set(sessionId, now)
    if (this.killed.size > 128) for (const [id, at] of this.killed) if (now - at > 600000) this.killed.delete(id)
  }

  diagnose(error: unknown): void {
    try {
      this.ports.diagnose?.(error)
    } catch {}
  }

  safe(value: unknown): string {
    try {
      return this.ports.safe?.(value) ?? String(value)
    } catch {
      return String(value)
    }
  }

  callerOf(scope: Loose | undefined): string {
    const caller = scope?.operator === true ? '@operator' : (scope?.agentId as string | undefined)
    ensure(typeof caller === 'string' && CALLER_RE.test(caller), 'Invalid shell caller')
    return caller as string
  }

  /** 配置文件有变更时换上新的 shell 段；读取或校验失败沿用旧的。 */
  pullConfig(): void {
    try {
      const fresh = this.ports.reload?.()
      if (fresh !== undefined) this.shell = fresh.shell
    } catch (e) {
      this.diagnose(e)
    }
  }

  /** 精确的 from 优先，其次节点级 <nodeId>/*；都没有就拒绝。 */
  grantFor(from: string, mode: string, unixUser?: string): Grant | null {
    const shell = this.shell
    if (shell?.enabled !== true || !Array.isArray(shell.grants)) return null
    const exact = shell.grants.find(
      (g: Loose) => g.from === from && (g.modes as string[]).includes(mode) && (unixUser === undefined || g.unixUser === unixUser),
    )
    if (exact) return { grant: exact, matchType: 'exact' }
    const [node] = from.split('/')
    if (node) {
      const wildcard = shell.grants.find(
        (g: Loose) => g.from === `${node}/*` && (g.modes as string[]).includes(mode) && (unixUser === undefined || g.unixUser === unixUser),
      )
      if (wildcard) return { grant: wildcard, matchType: 'node-wildcard' }
    }
    return null
  }

  /** 审计里记的请求方。 */
  requester({ node, caller, principal, remoteAddress }: Requester): Loose {
    return { principal, nodeId: node, caller, remoteAddress: remoteAddress ?? null, assurance: 'node-attested' }
  }

  /** 拒绝请求：写一条审计并报错。 */
  deny(who: Requester, message: string, reason: string, detail: Loose = {}): never {
    this.ports.audit.append({
      event: 'deny',
      direction: 'in',
      reason,
      exitReason: reason,
      from: who.node ? `${who.node}/${who.caller}` : null,
      requester: this.requester(who),
      ...detail,
    })
    throw new MeshError(-32004, message, reason.toUpperCase().replace(/-/g, '_'))
  }

  /** 查本节点的授权表，不给就拒绝。 */
  authorize(who: Requester, mode: string): Grant {
    const target = { nodeId: this.nodeId, mode }
    if (this.shell?.enabled !== true) this.deny(who, 'Shell channel is not enabled', 'not-enabled', { target })
    if (!who.node) this.deny(who, 'Requester node is not attested', 'not-granted', { target })
    return this.grantFor(`${who.node}/${who.caller}`, mode) ?? this.deny(who, 'Shell access is not granted', 'not-granted', { target })
  }

  /** 来源节点只认带入站令牌的 peer，不信请求体自报。 */
  fromNodeId(owner: string): string | null {
    return this.config.peers?.[owner]?.inboundToken ? owner : null
  }

  peerKeyFor(label: string): string {
    const peers = (this.config.peers ?? {}) as Record<string, Loose>
    if (peers[label]) return label
    const match = Object.entries(peers).find(([key, p]) => key === label || p.alias === label)
    if (match) return match[0]
    const selfLabel = label.split('/')[0]
    const self = [this.config.nodeId, this.config.alias].filter((value) => typeof value === 'string')
    ensure(self.includes(selfLabel), 'Target is not allowlisted', -32004)
    return SELF_KEY
  }
}
