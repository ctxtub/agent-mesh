/**
 * 公网入口：给云端 MCP 客户端用的 HTTP 服务端，放在 Cloudflare 隧道后面，一个进程只服务一个 MCP。
 * 每个请求都核对 Access 凭证，每次调用都记审计，处理请求的是后端。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { type McpPublicConfig, parsePublicListen } from '@agent-mesh/infra/config'
import { MeshError, object } from '@agent-mesh/kernel/errors'
import { AccessGate, type JwksFetcher } from '@agent-mesh/sdk'
import { AuditLog, type Visit } from './audit.ts'
import { json, type McpBackend, type Reply, rejected } from './backend.ts'

const METADATA = '/.well-known/oauth-protected-resource'
/** 比隧道那头保留空闲连接的时间长，免得它用到刚被这边关掉的连接。 */
const KEEP_ALIVE_MS = 120_000
/** 停机时留给正在进行的调用的时间，和中断之后留给它们收尾的时间。 */
const DRAIN_MS = 5000
const FLUSH_MS = 1000
/** 为记审计留下的回应正文上限。 */
const COPY_MAX = 8 * 1024 * 1024

/** 读完请求正文，超过上限返回 undefined。没读完就断开的给收到的部分，随后会因为不是完整的 JSON 被拒绝。 */
const readBody = (req: IncomingMessage, max: number) =>
  new Promise<Buffer<ArrayBuffer> | undefined>((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    const done = () => resolve(Buffer.concat(chunks))
    // 核对凭证时客户端就断开了，后面的事件都不会再来。
    if (req.destroyed) return done()
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= max) chunks.push(chunk)
      else resolve(undefined)
    })
    req.once('end', done).once('error', done).once('close', done)
  })

/** 发出回应并留一份正文。客户端断开后照样读完，结果要记审计。 */
async function deliver(res: ServerResponse, { status, headers, body }: Reply): Promise<{ text?: string; bytes: number }> {
  const copy: Buffer[] = []
  let bytes = 0
  res.on('error', () => {})
  res.writeHead(status, headers)
  for await (const part of body) {
    const chunk = typeof part === 'string' ? Buffer.from(part) : Buffer.from(part.buffer, part.byteOffset, part.byteLength)
    bytes += chunk.length
    if (bytes <= COPY_MAX) copy.push(chunk)
    if (!res.destroyed && !res.write(chunk)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          res.off('drain', done).off('close', done)
          resolve()
        }
        res.on('drain', done).on('close', done)
      })
    }
  }
  if (!res.destroyed) await new Promise<void>((resolve) => res.once('close', resolve).end())
  return { bytes, ...(bytes <= COPY_MAX ? { text: Buffer.concat(copy).toString('utf8') } : {}) }
}

export interface PublicMcpOptions {
  entry: McpPublicConfig
  backend: McpBackend
  /** 测试注入假的 Access 公钥。 */
  fetchJwks?: JwksFetcher
  drainMs?: number
}

export async function servePublicMcp({ entry, backend, fetchJwks, drainMs = DRAIN_MS }: PublicMcpOptions): Promise<{ close(): Promise<void> }> {
  const { host, port } = parsePublicListen(entry.listen, 'mcp.public')
  const gate = new AccessGate(entry.access, { fetchJwks })
  const audit = new AuditLog(entry.auditLog, backend.personal)
  const metadataUrl = new URL(METADATA, entry.url).href
  const stop = new AbortController()
  const active = new Set<Promise<void>>()

  async function route(req: IncomingMessage, path: string, visit: Visit): Promise<Reply> {
    if (path === METADATA || path === `${METADATA}/mcp`) {
      if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' })
      return json(200, { resource: entry.url, authorization_servers: [`https://${entry.access.teamDomain}`], bearer_methods_supported: ['header'] })
    }
    if (path !== '/mcp') return json(404, { error: 'not_found' })
    // 只认隧道加上的这个头，不认 cookie。
    const verdict = await gate.authorize(req.headers['cf-access-jwt-assertion']?.toString() || undefined)
    if (!verdict.ok) {
      visit.reason = verdict.reason
      // 取不到公钥是这边的故障，回 401 会让客户端以为登录失效。
      if (verdict.reason === 'jwks') return json(503, { error: 'unavailable', reason: verdict.reason })
      return json(401, { error: 'unauthorized', reason: verdict.reason }, { 'www-authenticate': `Bearer resource_metadata="${metadataUrl}"` })
    }
    visit.caller = verdict.caller
    if (req.method !== 'POST') return rejected(405, -32000, 'Method not allowed', { allow: 'POST' })
    // 这两项挡住网页借浏览器的登录态跨站调用。
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
      return rejected(415, -32000, 'Content-Type must be application/json')
    if (!['application/json', 'text/event-stream'].every((type) => req.headers.accept?.includes(type)))
      return rejected(406, -32000, 'Accept must list application/json and text/event-stream')
    const body = await readBody(req, backend.bodyMax)
    if (!body) return rejected(413, -32000, 'Request body too large', { connection: 'close' })
    let message: unknown
    try {
      message = JSON.parse(body.toString('utf8'))
    } catch {
      return rejected(400, -32700, 'Parse error')
    }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return rejected(400, -32600, 'Invalid request')
    visit.message = message
    return backend.handle({
      message,
      body,
      headers: req.headers,
      signal: stop.signal,
      fail: (reason) => {
        visit.reason = reason
      },
    })
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? '/').split('?', 1)[0]
    const visit: Visit = { httpMethod: req.method ?? 'GET', status: 500, bytes: 0, startedAt: Date.now() }
    try {
      const reply = await route(req, path, visit)
      visit.status = reply.status
      Object.assign(visit, await deliver(res, reply))
    } catch (error) {
      process.stderr.write(`[mcp-public] ${(error as Error)?.stack ?? String(error)}\n`)
      visit.reason ??= 'internal'
      if (res.headersSent) res.destroy()
      else Object.assign(visit, { status: 500 }, await deliver(res, rejected(500, -32603, 'Internal error')))
    }
    if (path === '/mcp') audit.record(visit)
    process.stdout.write(`${new Date().toISOString()} ${visit.httpMethod} ${path.slice(0, 200)} ${visit.status} ${Date.now() - visit.startedAt}ms\n`)
  }

  const server = createServer((req, res) => {
    const visit = handle(req, res)
    active.add(visit)
    visit.finally(() => active.delete(visit))
  })
  server.keepAliveTimeout = KEEP_ALIVE_MS
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })

  return {
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      const idle = async () => {
        while (active.size) await Promise.allSettled(active)
      }
      const wait = (ms: number) => Promise.race([idle(), sleep(ms, undefined, { ref: false })])
      await wait(drainMs)
      stop.abort(new MeshError(-32050, '公网入口正在重启，这次调用被中断。操作可能已经执行，先查一下再决定要不要重试。'))
      await wait(FLUSH_MS)
      server.closeAllConnections()
      await idle()
      await closed
    },
  }
}
