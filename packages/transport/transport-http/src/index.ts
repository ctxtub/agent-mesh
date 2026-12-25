/** A2A over HTTP 入站：路由、鉴权限流、请求体上限与错误映射；业务都交给底座和任务模块。 */
import { readFileSync } from 'node:fs'
import { type Server as HttpServer, createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { type Server as HttpsServer, createServer as httpsServer } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { gzipSync } from 'node:zlib'
import type { Callbacks } from '@agent-mesh/delegation'
import { type Context, definePlugin, onClose } from '@agent-mesh/host'
import { A2A_VERSION, assertRpc } from '@agent-mesh/kernel/a2a'
import { digest, equal } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import type { AgentApi } from '@agent-mesh/tasks'

type Loose = Record<string, any>

export * from './api.ts'

export function json(req: IncomingMessage, res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(value)
  const large = body !== undefined && Buffer.byteLength(body) >= 1024
  const gzip =
    large &&
    req.headers['accept-encoding']?.split(',').some((entry) => {
      const [coding, ...params] = entry.trim().toLowerCase().split(';')
      return coding.trim() === 'gzip' && !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param))
    })
  const encodingHeaders = { ...(large ? { vary: 'accept-encoding' } : {}), ...(gzip ? { 'content-encoding': 'gzip' } : {}) }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
    ...encodingHeaders,
  })
  res.end(gzip ? gzipSync(body) : body)
}
const BODY_MAX = 1024 * 1024
async function body(req: IncomingMessage) {
  if (req.headers['content-length']) ensure(Number(req.headers['content-length']) <= BODY_MAX, 'Body too large', 413)
  const parts: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += part.length
    ensure(size <= BODY_MAX, 'Body too large', 413)
    parts.push(part)
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new MeshError(-32700, 'Invalid JSON payload')
  }
}
export class A2AServer {
  readonly #host: Context['mesh']
  readonly #callbacks: Callbacks
  readonly #agents: AgentApi
  readonly #c: Loose
  rates: Map<string, { minute: number; count: number }>
  /** 已接入的连接，含还没完成 TLS 握手的。closeAllConnections 不管后者，只靠它关停会一直等下去。 */
  readonly #sockets = new Set<Socket>()
  server: HttpServer | HttpsServer
  url!: string
  constructor({ mesh, meshAgentApi, meshCallbacks }: Pick<Context, 'mesh' | 'meshAgentApi' | 'meshCallbacks'>) {
    this.#host = mesh
    this.#agents = meshAgentApi
    this.#callbacks = meshCallbacks
    this.#c = mesh.config
    this.rates = new Map()
    const handle = (req: IncomingMessage, res: ServerResponse) => {
      void this.handle(req, res).catch(() => res.destroy())
    }
    const tls = this.#c.tls as { keyFile: string; certFile: string } | undefined
    this.server = tls ? httpsServer({ key: readFileSync(tls.keyFile), cert: readFileSync(tls.certFile) }, handle) : httpServer(handle)
    this.server.on('connection', (socket: Socket) => {
      this.#sockets.add(socket)
      socket.once('close', () => this.#sockets.delete(socket))
    })
    this.server.requestTimeout = 15000
    this.server.headersTimeout = 10000
    this.server.maxHeadersCount = 40
  }
  async start() {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.#c.listen.port, this.#c.listen.host, resolve)
    })
    const addr = this.server.address() as AddressInfo
    const host = addr.address.includes(':') ? `[${addr.address}]` : addr.address
    this.url = this.#c.publicBaseUrl ?? `${this.#c.tls ? 'https' : 'http'}://${host}:${addr.port}`
    this.#host.publicBaseUrl = this.url
    return this
  }
  authenticate(req: IncomingMessage) {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const principal = Object.entries(this.#c.peers as Record<string, Loose>).find(([, p]) => p.inboundToken && equal(p.inboundToken, token))?.[0] ?? ''
    ensure(principal, 'Authentication required', 401)
    const minute = Math.floor(Date.now() / 60000),
      old = this.rates.get(principal),
      count = old?.minute === minute ? old.count + 1 : 1
    this.rates.set(principal, { minute, count })
    ensure(count <= this.#c.rateLimit, 'Rate limit exceeded', 429)
    return principal
  }
  async handle(req: IncomingMessage, res: ServerResponse) {
    let request: Record<string, unknown> | undefined,
      webhook = false
    const controller = new AbortController()
    res.once('close', () => controller.abort('observer-disconnected'))
    try {
      ensure(req.headers.origin === undefined, 'Browser-origin requests are not accepted', 403)
      ensure(req.url?.startsWith('/') && !req.url.startsWith('//'), 'Invalid request target', 404)
      const path = req.url!.split('?')[0],
        query = new URL(req.url!, 'http://mesh.invalid').searchParams
      ensure([...query.keys()].every((k) => k === 'A2A-Version') && query.getAll('A2A-Version').length <= 1, 'Invalid query', 404)
      const card =
        /^\/agents\/([a-z][a-z0-9-]{0,62})\/agent-card\.json$/.exec(path) ?? /^\/a2a\/([a-z][a-z0-9-]{0,62})\/\.well-known\/agent-card\.json$/.exec(path)
      if (req.method === 'GET' && (card || path === '/.well-known/agent-card.json')) {
        const agent = card?.[1] ?? this.#c.defaultAgent
        ensure(agent && this.#agents.has(agent), 'Not found', 404)
        const value = this.#agents.card(agent, this.url),
          etag = `"${digest(value)}"`
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag })
          res.end()
          return
        }
        return json(req, res, 200, value, { etag, 'cache-control': 'public, max-age=60' })
      }
      const { nodeId } = this.#host.node
      if (req.method === 'GET' && path === '/healthz') return json(req, res, 200, { nodeId, ready: this.#agents.ready() })
      const callback = /^\/callbacks\/(mesh|[a-f0-9-]{36})$/.exec(path)
      if (req.method === 'POST' && callback) {
        webhook = true
        const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
        return json(req, res, 200, await this.#callbacks.receive(callback[1], token, await body(req), req.headers['x-mesh-event-id']))
      }
      const match = /^\/a2a\/([a-z][a-z0-9-]{0,62})$/.exec(path)
      const nodeRoute = path === '/mesh'
      ensure(req.method === 'POST' && (nodeRoute || (match !== null && this.#agents.has(match[1]))), 'Not found', 404)
      const agent = match?.[1] ?? '',
        owner = this.authenticate(req)
      request = assertRpc(await body(req))
      // An absent header means protocol 0.3, which this 2.0 product intentionally does not implement.
      ensure((req.headers['a2a-version'] ?? query.get('A2A-Version') ?? '0.3') === A2A_VERSION, 'Unsupported A2A protocol version', -32009)
      const p = (request.params ?? {}) as Loose
      ensure(!p.tenant, 'Tenant routing is not configured', -32004)
      return json(req, res, 200, {
        jsonrpc: '2.0',
        id: request.id,
        result: nodeRoute
          ? await this.#host.nodeRpc(owner, request.method as string, p, controller.signal, { remoteAddress: req.socket.remoteAddress })
          : await this.#agents.rpc(agent, owner, request.method as string, p, controller.signal),
      })
    } catch (e) {
      if (res.headersSent) {
        res.end()
        return
      }
      const error = e instanceof MeshError ? e : new MeshError(-32603, 'Internal error')
      if (!(e instanceof MeshError) && !controller.signal.aborted) this.#host.diagnose(e)
      if (error.code > 0) {
        const headers: Record<string, string> = {}
        if (error.code === 401) headers['www-authenticate'] = 'Bearer'
        if (error.code === 429) headers['retry-after'] = String(Math.max(1, Math.ceil((60000 - (Date.now() % 60000)) / 1000)))
        return json(req, res, error.code, { error: error.message }, headers)
      }
      if (webhook) return json(req, res, error.code === -32603 ? 500 : 400, { error: error.message })
      return json(req, res, 200, { jsonrpc: '2.0', id: request?.id ?? null, error: error.json() })
    }
  }
  async close() {
    const closed = this.server.listening && new Promise<void>((resolve) => this.server.close(() => resolve()))
    for (const socket of this.#sockets) socket.destroy()
    await closed
  }
}

/** 排在清单最后：最后开始监听，关闭时最先停止接入。 */
export default definePlugin({
  name: 'mesh-transport-http',
  provide: ['meshHttp'],
  inject: ['meshAgentApi', 'meshCallbacks'],
  apply(ctx) {
    const server = new A2AServer(ctx)
    ctx.provide('meshHttp', server)
    onClose(ctx, () => server.close())
    ctx.on('mesh/listen', async () => void (await server.start()))
  },
})
