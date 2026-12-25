/** 目标侧的节点方法：判定授权、签发证书并登记会话，以及接受发起节点的终止请求。 */
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import { CALLER_RE, PUBKEY_RE, type Requester, type ShellContext } from './context.ts'
import type { SessionRegistry } from './sessions.ts'

type Loose = Record<string, any>

/** 剥掉 IPv6 映射的 IPv4 前缀，供证书的 source-address 使用。 */
const normalizeAddress = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value) return null
  return value.startsWith('::ffff:') ? value.slice('::ffff:'.length) : value
}

export class CertificateDesk {
  readonly #x: ShellContext
  readonly #registry: SessionRegistry

  constructor(context: ShellContext, registry: SessionRegistry) {
    this.#x = context
    this.#registry = registry
  }

  /** 来源节点只取自配对令牌，请求里自报的名字对不上就拒绝。 */
  #requester(owner: string, p: Loose, meta?: Loose): Requester {
    const caller = typeof p.caller === 'string' ? p.caller : '@operator'
    ensure(CALLER_RE.test(caller), 'Invalid shell caller')
    const who = { node: this.#x.fromNodeId(owner), caller, principal: owner, remoteAddress: normalizeAddress(meta?.remoteAddress) }
    if (p.node !== undefined && p.node !== who.node) this.#x.deny(who, 'Requester node mismatch', 'not-granted')
    return who
  }

  /**
   * 授权判定 → 签发 → 登记 → 审计。返回证书和 sshd 连接信息，私钥始终只在发起侧。
   * mode 是 pty（开一次终端）或 exec-lease（一条共用连接，在上面执行命令）。
   */
  async certify(owner: string, p: Loose, meta?: Loose): Promise<Loose> {
    this.#x.pullConfig()
    const { ports, nodeId } = this.#x
    const mode = typeof p.mode === 'string' ? p.mode : 'pty'
    ensure(['pty', 'exec-lease'].includes(mode), 'Unsupported shell mode')
    const pty = mode === 'pty'
    const who = this.#requester(owner, p, meta)
    const from = `${who.node}/${who.caller}`
    const { grant: g, matchType } = this.#x.authorize(who, pty ? 'pty' : 'exec')
    const conf = this.#x.shell as Loose

    const total = integer(conf.maxSessions, 8, 1, 1024)
    const occupied = this.#registry.occupied()
    if (occupied.length >= total || occupied.filter((r) => r.from === from).length >= integer(g.maxSessions, total, 1, 1024))
      this.#x.deny(who, 'Shell session limit reached', 'max-sessions', { target: { nodeId, mode } })

    const publicKey = str(p.publicKey, 'publicKey', 4096).trim()
    ensure(PUBKEY_RE.test(publicKey), 'publicKey must be an OpenSSH public key')
    const sessionId = `${pty ? 'shl' : 'lease'}-${uid()}`
    // 节点级授权下使用固定 principal "mesh:<nodeId>"，精确授权沿用 "mesh:<nodeId>/<caller>"
    const principal = matchType === 'node-wildcard' ? `mesh:${who.node}` : `mesh:${from}`
    const validityMs = integer(conf.certValidityMs, 300000, 1000, 3600000)
    const maxSessionMs = integer(g.maxSessionMs, integer(conf.maxSessionMs, 28800000, 1000, 86400000), 1000, 86400000)
    const idleMs = integer(g.idleMs, integer(conf.idleMs, 1800000, 1000, 86400000), 1000, 86400000)
    const unixUser = str(g.unixUser, 'unixUser', 64)
    // 缺省 CA 位于 {stateDir}/shell/ca：缺失按需生成；显式 caKeyFile 缺失即拒。
    const caFile = typeof conf.caKeyFile === 'string' ? conf.caKeyFile : ports.defaultCaFile
    let certificate = ''
    try {
      if (typeof conf.caKeyFile !== 'string') ports.ensureCa(caFile)
      certificate = ports.sign({ caFile, publicKey, sessionId, principal, validityMs, sourceAddress: who.remoteAddress, pty })
    } catch (e) {
      if (e instanceof MeshError) throw e
      this.#x.deny(who, 'Shell certificate signing failed', 'signing-failed', { target: { nodeId, mode } })
    }
    const createdAt = new Date(this.#x.now()).toISOString()
    const expiresAt = new Date(this.#x.now() + validityMs).toISOString()
    const issued = { sessionId, certKeyId: sessionId, from, grant: g.from, grantMatchType: matchType, unixUser, remoteAddress: who.remoteAddress, expiresAt }
    ports.sessions.write({
      ...issued,
      mode,
      createdAt,
      idleMs,
      // 共用连接没有最长时间，用着就一直保持；空闲太久或授权撤销才断开。
      ...(pty ? { status: 'awaiting', maxSessionMs } : { status: 'leased', lastUsedAt: createdAt, execCount: 0 }),
    })
    ports.audit.append({
      event: 'certify',
      direction: 'in',
      ...issued,
      requester: this.#x.requester(who),
      target: { nodeId, unixUser, mode },
      idleMs,
      ...(pty ? { maxSessionMs } : {}),
    })
    return {
      sessionId,
      certificate,
      principal,
      unixUser,
      expiresAt,
      idleMs,
      ...(pty ? { maxSessionMs } : {}),
      sshdHost: conf.sshd?.host ?? null,
      sshdPort: integer(conf.sshd?.port as number | undefined, 22, 1, 65535),
      hostPublicKey: ports.hostKey(conf.sshd?.hostKeyFile),
    }
  }

  /**
   * 跨节点终止：会话必须由请求节点发起，caller 须为 '@operator' 或会话原调用方。
   * abort 是发起侧建连失败的名额回收，登记已不存在时也返回成功。
   */
  async kill(owner: string, p: Loose, meta?: Loose): Promise<Loose> {
    const who = this.#requester(owner, p, meta)
    const sessionId = str(p.sessionId, 'sessionId', 128)
    const deny = (message: string, reason: string) => this.#x.deny(who, message, reason, { sessionId })
    if (!who.node) deny('Requester node is not attested', 'not-granted')
    const { sessions } = this.#x.ports
    const owned = ({ from }: Loose) => {
      const [node, caller] = String(from).split('/')
      return node === who.node && (who.caller === '@operator' || who.caller === caller)
    }
    const record = sessions.read(sessionId)
    if (!record) {
      if (p.abort === true) return { aborted: true, sessionId, already: true }
      // 共用连接上的命令一结束就清掉登记。连接还在、又是对方自己的，说明命令已经结束
      const lease = sessions.read(sessionId.split('~')[0] as string)
      if (this.#x.killed.has(sessionId) || (lease && owned(lease))) return { killed: true, sessionId, already: true }
      return deny('Unknown shell session', 'unknown-session')
    }
    if (!owned(record)) deny('Shell session is not owned by the requester', 'not-granted')
    const by = `${who.node}/${who.caller}`
    return p.abort === true ? this.#registry.abort(record, by, p.reason) : this.#registry.terminate(record, by, p.reason)
  }
}
