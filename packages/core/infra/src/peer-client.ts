/**
 * 调用其他节点：解析 peers、发现 Agent Card（缓存 5 分钟）、发一次 JSON-RPC 请求。不做流式，不重试。
 *
 * - 目标只有节点名时调用 /mesh 上的节点方法，不查 Card。
 * - Card 声明的地址必须与 peers 里的 baseUrl 推出的一致，防止请求和凭据被带到别处。
 */
import { A2A_VERSION, MODEL_EXTENSION } from '@agent-mesh/kernel/a2a'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object, url } from '@agent-mesh/kernel/errors'
import { BodyTooLargeError, fetchOutbound, readBody } from './http.ts'

/** 校验过的 peers 表项。 */
export interface PeerConfig {
  baseUrl?: string
  alias: string
  token?: string
  inboundToken?: string
  secretEnv?: string
  inboundSecretEnv?: string
  timeoutMs: number
  tenant?: string
  [key: string]: unknown
}

type OutboundPeerConfig = PeerConfig & { baseUrl: string; token: string }

export interface PeerClientConfig {
  peers: Record<string, PeerConfig>
}

/** Agent Card 的 supportedInterfaces 表项（按协议消费的最小形状）。 */
interface AgentInterface {
  protocolBinding?: string
  protocolVersion?: string
  url: string
  tenant?: string
}

/** Agent Card（按协议消费的最小形状；name/skills 留 unknown 供运行时校验）。 */
interface AgentCardShape {
  name?: unknown
  skills?: unknown
  supportedInterfaces?: AgentInterface[]
  capabilities?: { extensions?: { uri: string }[] }
}

/** 发现结果：节点配置加上它的 Card。 */
export interface PeerInterface extends OutboundPeerConfig {
  card: AgentCardShape
  tenant?: string
  at: number
}

/** 对端 JSON-RPC error 对象的线协议形状：code 必有，其余字段按对端实现可能缺失。 */
export interface PeerErrorDetail {
  code: number
  message?: unknown
  data?: { reason?: string; metadata?: Record<string, string> }[]
}

class PeerError extends MeshError {
  readonly detail: PeerErrorDetail
  constructor(error: PeerErrorDetail) {
    const meta = error.data?.[0]?.metadata
    super(error.code, String(error.message ?? 'Peer error'), error.data?.[0]?.reason, object(meta) ? (meta as Record<string, string>) : undefined)
    this.detail = error
  }
  // 原样返回对端的 error 对象，它的形状由对端决定。
  override json(): ReturnType<MeshError['json']> {
    return this.detail as ReturnType<MeshError['json']>
  }
}

/** 对端响应体的默认上限。 */
const RESPONSE_MAX = 2 * 1024 * 1024

/** 读取响应并解析 JSON；超过上限或不是 JSON 时报 -32006。 */
export async function readJSON(response: Response, max = RESPONSE_MAX): Promise<unknown> {
  try {
    return JSON.parse((await readBody(response, max)).toString('utf8'))
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new MeshError(-32006, error.message)
    if (error instanceof SyntaxError) throw new MeshError(-32006, 'Invalid JSON response')
    throw error
  }
}

export function humanAgo(at: string, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - Date.parse(at)) / 1000))
  if (sec < 60) return `${sec}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m`
  if (sec < 86400) {
    const h = Math.floor(sec / 3600)
    const m = Math.floor((sec % 3600) / 60)
    return m > 0 ? `${h}h${m}m` : `${h}h`
  }
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  return h > 0 ? `${d}d${h}h` : `${d}d`
}

export class PeerClient {
  readonly c: PeerClientConfig
  readonly cards = new Map<string, PeerInterface>()
  lastSeen?: (target: string) => string | null | undefined
  constructor(config: PeerClientConfig) {
    this.c = config
  }

  configured(target: string): OutboundPeerConfig {
    const node = target.split('/')[0]
    const p = this.c.peers[node] ?? Object.values(this.c.peers).find((p) => p.alias === node)
    ensure(p?.baseUrl && p.token, 'Target node is not configured', -32004)
    return p as OutboundPeerConfig
  }

  headers(p: OutboundPeerConfig): Record<string, string> {
    return { 'content-type': 'application/json', 'a2a-version': A2A_VERSION, authorization: `Bearer ${p.token}` }
  }

  #handleFetchError(e: unknown, target: string, signal?: AbortSignal): never {
    if (signal?.aborted) throw e
    const err = e as { name?: string; cause?: { code?: unknown } }
    let cause: string
    if (err?.name === 'TimeoutError' || (err?.name === 'AbortError' && !signal?.aborted)) {
      cause = 'timeout'
    } else {
      const code = err?.cause?.code
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) {
        cause = code
      } else {
        cause = 'network'
      }
    }
    const lastSeenAt = this.lastSeen?.(target.split('/')[0]) ?? null
    const lastSeen = lastSeenAt ? `; last seen ${lastSeenAt} (${humanAgo(lastSeenAt)} ago)` : ''
    throw new MeshError(-32004, `Peer ${target} is unreachable (${cause})${lastSeen}`, 'PEER_UNREACHABLE', {
      peer: target,
      cause,
      ...(lastSeenAt ? { lastSeenAt } : {}),
    })
  }

  #checkRateLimit(response: Response, target: string) {
    if (response.status !== 429) return
    const header = response.headers.get('retry-after')
    const seconds = header && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) : header ? (Date.parse(header) - Date.now()) / 1000 : 1
    const retryAfterSec = Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : 1
    void response.body?.cancel().catch(() => {})
    throw Object.assign(
      new MeshError(-32004, `Peer ${target} rate limited this caller; retry after ${retryAfterSec}s`, 'PEER_RATE_LIMITED', {
        peer: target,
        retryAfterSec: String(retryAfterSec),
      }),
      { data: { peer: target, retryAfterSec } },
    )
  }

  async discover(target: string, signal?: AbortSignal): Promise<PeerInterface> {
    const p = this.configured(target)
    const agent = target.split('/')[1]
    ensure(agent && /^[a-z][a-z0-9-]{0,62}$/.test(agent), 'Use node/agent')
    let response: Response
    try {
      response = await fetchOutbound(`${p.baseUrl}/agents/${agent}/agent-card.json`, { headers: this.headers(p), timeoutMs: p.timeoutMs, signal })
    } catch (e) {
      this.#handleFetchError(e, target, signal)
    }
    this.#checkRateLimit(response, target)
    ensure(response.ok, `Agent Card HTTP ${response.status}`, -32004)
    const card = (await readJSON(response)) as AgentCardShape
    ensure(object(card) && typeof card.name === 'string' && Array.isArray(card.skills), 'Malformed Agent Card', -32006)
    const iface = card.supportedInterfaces?.find((i) => i.protocolBinding === 'JSONRPC' && i.protocolVersion === A2A_VERSION)
    if (!iface) throw new MeshError(-32009, 'Peer has no compatible JSON-RPC interface')
    ensure(url(iface.url).href === url(`${p.baseUrl}/a2a/${agent}`).href, 'Card attempted endpoint/credential redirection', -32004)
    const result: PeerInterface = { ...p, card, tenant: iface.tenant, at: Date.now() }
    this.cards.set(target, result)
    return result
  }

  async interface(target: string, signal?: AbortSignal): Promise<PeerInterface> {
    const old = this.cards.get(target)
    return old && Date.now() - old.at < 300000 ? old : this.discover(target, signal)
  }

  async rpc(
    target: string,
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
    maxBytes?: number,
    timeoutMs?: number,
  ): Promise<unknown> {
    ensure(!['SendStreamingMessage', 'SubscribeToTask'].includes(method), 'Streaming is not supported', -32004)
    // 目标只有节点名时是节点方法：宿主不可用时也要能调，所以不查 Agent Card，只用管理员配置的地址和凭据。
    const direct = !target.includes('/')
    const p = direct ? this.configured(target) : await this.interface(target, signal),
      id = uid()
    if (method === 'SendMessage' && (params.message as { metadata?: { mesh?: { model?: unknown } } } | undefined)?.metadata?.mesh?.model)
      ensure(
        (p as PeerInterface).card.capabilities?.extensions?.some((e) => e.uri === MODEL_EXTENSION),
        'Peer does not support task model selection',
        -32004,
        'UNSUPPORTED',
      )
    let response: Response
    try {
      response = await fetchOutbound(direct ? `${p.baseUrl}/mesh` : `${p.baseUrl}/a2a/${target.split('/')[1]}`, {
        method: 'POST',
        headers: this.headers(p),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, ...(p.tenant ? { tenant: p.tenant } : {}) } }),
        timeoutMs: timeoutMs ?? p.timeoutMs,
        signal,
      })
    } catch (e) {
      this.#handleFetchError(e, target, signal)
    }
    this.#checkRateLimit(response, target)
    ensure(response.ok, `Peer HTTP ${response.status}`, -32004, 'HTTP_ERROR')
    const data = (await readJSON(response, maxBytes)) as { jsonrpc?: unknown; id?: unknown; error?: PeerErrorDetail; result?: unknown }
    ensure(data?.jsonrpc === '2.0' && data.id === id, 'Mismatched JSON-RPC reply', -32006)
    if (data.error) throw new PeerError(data.error)
    ensure(Object.hasOwn(data, 'result'), 'Peer omitted result', -32006)
    return data.result
  }
}
