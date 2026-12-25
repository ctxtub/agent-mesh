/**
 * Web 控制台后端：仅回环监听的观察代理（静态资源 + console.query + 转录 SSE）。
 * HTTP 写入口只有 OAuth MCP 登录与助理命令转发，后者放行哪些命令见 @agent-mesh/contracts/assistant-commands。
 * 同端口的 /ws/voice 交给 Gemini Live 桥，通过 operator IPC 调用守护。
 * 公网入口模式（`--public`）：同一进程改以 HTTPS 监听回环端口承接 Cloudflare 隧道，
 * 每个请求（含 WebSocket upgrade）先过 Cloudflare Access JWT 校验。
 * 只经 SDK、infra 和渠道包取数，不直读 SQLite。
 */
import { lstatSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { type ConsolePublicConfig, deviceRoot, parsePublicListen } from '@agent-mesh/infra/config'
import { loadConsolePublicTls } from '@agent-mesh/infra/config/check'
import { WEB_DIST } from '@agent-mesh/infra/paths'
import {
  AccessGate,
  type AccessVerdict,
  accessToken,
  connect,
  consoleError,
  consoleJson,
  consoleQuery,
  ensure,
  handleAssistantHttp,
  integer,
  type JwksFetcher,
  MeshError,
  type RpcPeer,
  serveAssistantFile,
  serveConsoleFile,
} from '@agent-mesh/sdk'
import { createVoiceBridge, MAX_BROWSER_FRAME_BYTES } from '@agent-mesh/voice-gemini'
import { acceptWebSocket, rejectUpgrade } from './websocket-server.ts'

const PUBLIC_ROOT = WEB_DIST
/** 公网模式每个响应都带的固定安全头。 */
const PUBLIC_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "frame-ancestors 'none'",
  'referrer-policy': 'same-origin',
}
const VOICE_PATH = '/ws/voice'
/** 换模型要先试跑一小轮，留够时间。 */
const ASSISTANT_TIMEOUT_MS = 60_000
const SUBSYSTEM_CLOSE_TIMEOUT_MS = 2000
const SERVER_CLOSE_GRACE_MS = 1000

function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
      timer.unref?.()
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/** console.query 应答中单个 mesh 的转录段（本服务端只读取这些字段）。 */
interface TranscriptMeshResult {
  ok?: boolean
  error?: string
  nodeId?: string
  result?: { events?: Array<{ seq?: number; event: unknown }>; scannedTo?: number }
}

/** transcriptPoll 的返回：ok:false 携带可直回的 HTTP 状态与错误文案。 */
type TranscriptPoll =
  | { ok: false; status: number; error: string }
  | { ok: true; nodeId?: string; events?: Array<{ seq?: number; event: unknown }>; scannedTo?: number }

export interface WebConsoleOptions {
  /** 已校验的节点配置，这里只读用到的键。 */
  config?: { stateDir?: string; nodeId?: string }
  port?: number
  host?: string
  socket?: string
  /** 公网入口模式：已校验的 console.public；给定时以 HTTPS 只服务公网入口，host/port 取自 listen。 */
  publicEntry?: ConsolePublicConfig
  /** 公网模式测试注入：JWKS 拉取、时钟与拒绝日志。缺省连 Access certs 端点、取系统时间、写 stderr。 */
  access?: { fetchJwks?: JwksFetcher; now?: () => number; log?: (line: string) => void }
}

/**
 * 控制台进程：静态资源、经 operator IPC 转发的 console.query、助理命令和 OAuth MCP 登录。
 * 副作用：listen(host,port)（默认 127.0.0.1:9910）、经 unix socket 连 control.sock 并 2s 重连（unref）。
 * 失败方式：构造即校验 operator.json（0600/非符号链接/文件），不满足时抛 MeshError。
 */
export class WebConsole {
  private readonly voice = createVoiceBridge(() => this.peer)
  host: string
  port: number
  socket: string
  token: string
  /** 供 /healthz 说明这是哪个节点的控制台。 */
  nodeId: string | undefined
  peer: RpcPeer | null = null
  closing = false
  reconnect: NodeJS.Timeout | null = null
  server: Server | HttpsServer | null = null
  url!: string
  origins!: string[]
  hosts!: Set<string>
  /** 公网入口模式配置；普通模式为 null。 */
  publicEntry: ConsolePublicConfig | null = null
  private tls: { cert: Buffer; key: Buffer } | null = null
  private gate: AccessGate | null = null
  private accessLog: (line: string) => void = (line) => process.stderr.write(`${line}\n`)
  private readonly sseStreams = new Set<() => void>()
  private readonly upgradeSockets = new Set<Duplex>()
  private closingPromise: Promise<void> | null = null

  constructor({ config, port = 9910, host = '127.0.0.1', socket, publicEntry, access }: WebConsoleOptions = {}) {
    const stateDir = ensure(config?.stateDir, 'A validated Mesh configuration is required')!
    this.publicEntry = publicEntry ?? null
    if (publicEntry) {
      const listen = parsePublicListen(publicEntry.listen, 'console.public')
      this.host = listen.host
      this.port = listen.port
      this.tls = loadConsolePublicTls(publicEntry.tls)
      this.gate = new AccessGate(publicEntry.access, access)
    } else {
      this.host = host
      this.port = integer(port, 9910, 0, 65535)
    }
    if (access?.log) this.accessLog = access.log
    this.socket = socket ?? process.env.MESH_SOCKET ?? join(deviceRoot(), 'control.sock')
    const adminFile = join(stateDir, 'operator.json')
    const stat = lstatSync(adminFile)
    ensure(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Operator credential file must be private')
    this.token = JSON.parse(readFileSync(adminFile, 'utf8')).token
    ensure(typeof this.token === 'string' && this.token.length >= 32, 'Invalid operator credential')
    this.nodeId = config?.nodeId
  }

  async start(): Promise<this> {
    void this.connectPeer()
    const respond = (req: IncomingMessage, res: ServerResponse) => {
      if (this.publicEntry) for (const [name, value] of Object.entries(PUBLIC_HEADERS)) res.setHeader(name, value)
      void this.handle(req, res)
    }
    const server = this.tls ? createHttpsServer({ key: this.tls.key, cert: this.tls.cert }, respond) : createServer(respond)
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head))
    this.server = server
    await new Promise<void>((res, rej) => {
      server.once('error', rej)
      server.listen(this.port, this.host, () => res())
    })
    const port = (server.address() as AddressInfo).port
    if (this.publicEntry) {
      // 公网模式：Host 与 Origin 只认对外 origin，回环 Host 一律不收。
      this.origins = this.publicEntry.origin
      this.url = `${this.origins[0]}/`
      this.hosts = new Set(this.origins.map((origin) => new URL(origin).host))
      return this
    }
    this.url = `http://${this.host}:${port}/`
    this.origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]
    this.hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
    return this
  }

  /**
   * 公网模式请求准入（HTTP 与 upgrade 共用）：Host 等于 origin 的 host、Origin（若有）等于 origin，
   * 再校验 Cloudflare Access JWT。拒绝时只记原因类别，不记令牌与邮箱。
   */
  async authorizePublic(req: IncomingMessage, transport: 'http' | 'upgrade'): Promise<AccessVerdict> {
    const denied = (reason: NonNullable<Extract<AccessVerdict, { ok: false }>>['reason']): AccessVerdict => {
      this.accessLog(JSON.stringify({ event: 'console.public.denied', transport, reason }))
      return { ok: false, reason }
    }
    const host = String(req.headers.host ?? '')
      .trim()
      .toLowerCase()
    if (!this.hosts.has(host)) return denied('host')
    // 所有配置项均已归一为 HTTPS origin，host 含非默认端口。
    if ((transport === 'upgrade' || req.headers.origin !== undefined) && req.headers.origin !== `https://${host}`) return denied('origin')
    const verdict = await this.gate!.authorize(accessToken(req))
    return verdict.ok ? verdict : denied(verdict.reason)
  }

  /**
   * WebSocket 升级的唯一入口：公网模式先过 authorizePublic；普通模式沿用页面的回环 Host / 同源 Origin 校验，
   * 并要求带 Origin（语音通道可触发工具，比页面请求严一格）、Sec-Fetch-Site（若有）为 same-origin。通过后交给语音桥。
   */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const proceed = () => {
      if ((req.url?.split('?')[0] ?? '/') !== VOICE_PATH) return rejectUpgrade(socket, 404)
      this.voiceUpgrade(req, socket, head)
    }
    if (!this.publicEntry) {
      const site = req.headers['sec-fetch-site']
      const origin = req.headers.origin
      if (
        !this.hosts.has(String(req.headers.host ?? '')) ||
        origin === undefined ||
        !this.origins.includes(origin) ||
        (site !== undefined && site !== 'same-origin')
      )
        return rejectUpgrade(socket, 403)
      return proceed()
    }
    this.authorizePublic(req, 'upgrade').then(
      (verdict) => (verdict.ok ? proceed() : rejectUpgrade(socket, 403)),
      () => rejectUpgrade(socket, 403),
    )
  }

  /** 入口完成路径与准入校验后交给语音桥。 */
  voiceUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (this.closing || !this.peer) return rejectUpgrade(socket, 503)
    this.upgradeSockets.add(socket)
    socket.once('close', () => this.upgradeSockets.delete(socket))
    acceptWebSocket(req, socket, head, MAX_BROWSER_FRAME_BYTES, (ws) => this.voice.attach(ws))
  }

  async connectPeer(): Promise<void> {
    if (this.closing) return
    try {
      const peer = await connect(this.socket, { role: 'operator', token: this.token })
      if (this.closing) {
        peer.close()
        return
      }
      this.peer = peer
      this.peer.once('close', () => {
        if (this.peer === peer) this.peer = null
        this.scheduleReconnect()
      })
    } catch {
      this.scheduleReconnect()
    }
  }

  scheduleReconnect(): void {
    if (this.closing || this.reconnect) return
    this.reconnect = setTimeout(() => {
      this.reconnect = null
      void this.connectPeer()
    }, 2000)
    this.reconnect.unref?.()
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (this.publicEntry) {
        // 公网模式：页面与接口一律先过 Access 准入，拒绝时统一回 403 不区分原因。
        const verdict = await this.authorizePublic(req, 'http')
        if (!verdict.ok) {
          req.resume()
          return consoleJson(res, 403, { error: 'Forbidden' })
        }
      } else {
        if (!this.hosts.has(String(req.headers.host ?? ''))) return consoleJson(res, 403, { error: 'Forbidden host' })
        if (req.headers.origin !== undefined && !this.origins.includes(req.headers.origin))
          return consoleJson(res, 403, { error: 'Cross-origin requests are not accepted' })
      }
      const path = req.url?.split('?')[0] ?? '/'
      if (req.method === 'GET' && path === '/healthz') return consoleJson(res, 200, { ok: true, daemon: !!this.peer, nodeId: this.nodeId })
      if (req.method === 'POST' && path === '/api/mcp-login') return await this.mcpLogin(req, res)
      if (req.method === 'POST' && path === '/api/assistant') return await this.assistant(req, res)
      if (req.method === 'POST' && path === '/api/query') return await this.query(req, res)
      if (req.method === 'GET' && path === '/api/assistant/file') return await this.assistantFile(req, res)
      if (req.method === 'GET' && path === '/api/transcript') return await this.transcriptStream(req, res)
      if (req.method === 'GET') return await serveConsoleFile(PUBLIC_ROOT, path, res)
      return consoleJson(res, 404, { error: 'Not found' })
    } catch (e) {
      consoleError(res, e)
    }
  }

  async query(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await consoleQuery(req, res, () => {
      const peer = this.peer
      if (peer) return (args) => peer.request('command', { method: 'console.query', args }, 70000)
    })
  }

  /**
   * OAuth MCP 登录：body {name} 开始登录、返回授权链接；body {name, complete} 回填浏览器跳转后的地址。
   * 除了统一的回环 Host 检查，还要求：带本控制台的 Origin（浏览器同源 POST 一定会带）、Sec-Fetch-Site 若有必须
   * 是 same-origin、带自定义头 x-agent-mesh-console: login（跨站表单发不出这个头）、Content-Type 为 JSON。
   * 只转发 name 和 complete 两个字段，确认定义改动（--accept）和注销仍只走命令行。
   */
  async mcpLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const site = req.headers['sec-fetch-site']
    if (req.headers.origin === undefined || (site !== undefined && site !== 'same-origin') || req.headers['x-agent-mesh-console'] !== 'login') {
      req.resume()
      return consoleJson(res, 403, { error: 'MCP login must come from this console page' })
    }
    await consoleQuery(req, res, () => {
      const peer = this.peer
      if (!peer) return undefined
      return (args) => {
        ensure(typeof args.name === 'string' && args.name.length <= 32, 'name is required', -32602)
        ensure(args.complete === undefined || (typeof args.complete === 'string' && args.complete.length <= 8192), 'Invalid complete', -32602)
        const forwarded = { name: args.name, ...(args.complete === undefined ? {} : { complete: args.complete }) }
        return peer.request('command', { method: 'mcp.login', args: forwarded }, 30000)
      }
    })
  }

  /**
   * 助理入口：仅回环、同源 Origin、Sec-Fetch-Site（若有）必须 same-origin、
   * 请求头 x-agent-mesh-console: assistant、JSON 正文；转发的命令与字段见 parseAssistantCommand。
   */
  async assistant(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const site = req.headers['sec-fetch-site']
    if (req.headers.origin === undefined || (site !== undefined && site !== 'same-origin') || req.headers['x-agent-mesh-console'] !== 'assistant') {
      req.resume()
      return consoleJson(res, 403, { error: 'Assistant requests must come from this console page' })
    }
    await handleAssistantHttp(req, res, () => {
      const peer = this.peer
      if (!peer) return undefined
      return (method, args) => peer.request('command', { method, args }, ASSISTANT_TIMEOUT_MS)
    })
  }

  /** 会话附件。图片、播放器和下载链接发不出自定义头，只拦别的网站引用。 */
  async assistantFile(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const site = req.headers['sec-fetch-site']
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return consoleJson(res, 403, { error: 'Cross-site requests are not accepted' })
    const { peer } = this
    await serveAssistantFile(req, res, peer ? (method, args) => peer.request('command', { method, args }, ASSISTANT_TIMEOUT_MS) : undefined)
  }

  /** One transcript poll over the operator IPC. Returns {ok,status,error,nodeId,events,scannedTo}. */
  async transcriptPoll(mesh: string, taskId: string, after: number): Promise<TranscriptPoll> {
    try {
      const result = (await this.peer!.request('command', { method: 'console.query', args: { mesh, section: 'transcript', taskId, after } }, 10000)) as {
        meshes?: TranscriptMeshResult[]
      }
      const ok = (result.meshes ?? []).find((m) => m.ok && Array.isArray(m.result?.events))
      if (!ok) return { ok: false, status: 404, error: (result.meshes ?? []).find((m) => m.error)?.error || 'Transcript target is not observable' }
      return {
        ok: true,
        nodeId: ok.nodeId,
        events: ok.result!.events,
        scannedTo: Number.isSafeInteger(ok.result!.scannedTo) ? ok.result!.scannedTo : undefined,
      }
    } catch (e) {
      if (e instanceof MeshError && e.code === -32004) return { ok: false, status: 404, error: 'Unknown mesh' }
      return { ok: false, status: 503, error: this.peer ? 'Observation failed' : 'Mesh daemon is not connected' }
    }
  }

  /** Live transcript stream: replays persisted transcript events after
   * `after` (or Last-Event-ID), then tails the task at 1s granularity. Frames
   * carry {mesh,taskId,seq,event}; failures surface as event:error frames. */
  async transcriptStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url!, 'http://localhost')
    const mesh = u.searchParams.get('mesh') ?? 'local',
      taskId = u.searchParams.get('taskId') ?? ''
    ensure(taskId && taskId.length <= 256, 'taskId is required', -32602)
    const resume = Number(req.headers['last-event-id'] ?? u.searchParams.get('after') ?? 0)
    ensure(Number.isSafeInteger(resume) && resume >= 0, 'Invalid after cursor', -32602)
    ensure(this.peer, 'Mesh daemon is not connected', -32050, 'CONNECTION_LOST')
    // Pre-probe before switching to SSE so unknown mesh/task/daemon failures can
    // still answer with a real status code instead of a 200 that spins forever.
    const first = await this.transcriptPoll(mesh, taskId, resume)
    if (!first.ok) return consoleJson(res, first.status, { error: first.error })
    if (this.closing) {
      try {
        res.end()
      } catch {}
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
    res.write(':ok\n\n')
    let closed = false
    let wake: (() => void) | null = null
    const stop = () => {
      closed = true
      wake?.()
      try {
        if (!res.writableEnded) res.end()
      } catch {}
    }
    this.sseStreams.add(stop)
    req.once('close', stop)
    let after = resume
    const emit = (name: string, payload: Record<string, unknown>) => {
      const frame = `id: ${payload.seq ?? ''}\nevent: ${name}\ndata: ${JSON.stringify(payload)}\n\n`
      res.write(frame)
    }
    const feed = (batch: { nodeId?: string; events?: Array<{ seq?: number; event: unknown }>; scannedTo?: number }) => {
      for (const { seq, event } of batch.events ?? []) emit('transcript', { mesh: batch.nodeId, taskId, seq, event })
      // scannedTo is the highest seq examined (filter included): always safe to
      // advance the poll cursor to it; Last-Event-ID resume stays seq-exact.
      if (Number.isSafeInteger(batch.scannedTo) && batch.scannedTo! > after) after = batch.scannedTo!
    }
    try {
      feed(first)
      while (!closed && !this.closing && !res.writableEnded) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wake = null
            resolve()
          }, 1000)
          timer.unref?.()
          wake = () => {
            clearTimeout(timer)
            wake = null
            resolve()
          }
        })
        if (closed || this.closing || res.writableEnded) break
        const batch = await this.transcriptPoll(mesh, taskId, after)
        if (closed || this.closing || res.writableEnded) break
        if (!batch.ok) {
          emit('error', { mesh, taskId, error: batch.error })
          break
        }
        feed(batch)
      }
    } finally {
      this.sseStreams.delete(stop)
      req.off('close', stop)
      try {
        if (!res.writableEnded) res.end()
      } catch {}
    }
  }

  close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise
    this.closingPromise = this.closeOnce()
    return this.closingPromise
  }

  private async closeOnce(): Promise<void> {
    this.closing = true
    if (this.reconnect) {
      clearTimeout(this.reconnect)
      this.reconnect = null
    }
    for (const stop of [...this.sseStreams]) stop()
    this.sseStreams.clear()
    await withTimeout(
      Promise.resolve().then(() => this.voice.dispose()),
      SUBSYSTEM_CLOSE_TIMEOUT_MS,
    )
    this.peer?.close()
    this.peer = null
    const server = this.server
    this.server = null
    if (server?.listening) {
      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(forceTimer)
          resolve()
        }
        const forceTimer = setTimeout(() => {
          for (const socket of this.upgradeSockets) socket.destroy()
          this.upgradeSockets.clear()
          server.closeAllConnections?.()
          done()
        }, SERVER_CLOSE_GRACE_MS)
        forceTimer.unref?.()
        server.close(done)
        server.closeIdleConnections?.()
      })
    } else {
      for (const socket of this.upgradeSockets) socket.destroy()
      this.upgradeSockets.clear()
    }
  }
}

/** 启动 Web 控制台并返回已监听的实例。 */
export async function serveWebConsole(options?: WebConsoleOptions): Promise<WebConsole> {
  return new WebConsole(options).start()
}
