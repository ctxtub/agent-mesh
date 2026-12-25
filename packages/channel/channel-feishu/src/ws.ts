import { Buffer } from 'node:buffer'
import { object, reasonOf } from '@agent-mesh/kernel/errors'
import { FEISHU_ORIGIN, type FeishuFetchLike, redactFeishuError } from './client.ts'
import { decodeFrame, encodeFrame, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, type Frame, frameHeadersToRecord } from './frame.ts'

const DEFAULT_PING_INTERVAL_MS = 120_000
const DEFAULT_RECONNECT_COUNT = -1
const DEFAULT_RECONNECT_INTERVAL_MS = 120_000
const DEFAULT_RECONNECT_NONCE_MS = 30_000
const DEFAULT_ENDPOINT_TIMEOUT_MS = 15_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const FRAGMENT_TTL_MS = 10_000
const MAX_FRAGMENTS = 1_024
const WS_OPEN = 1

const ENDPOINT_CODE_OK = 0
const ENDPOINT_CODE_SYSTEM_BUSY = 1
const ENDPOINT_CODE_FORBIDDEN = 403
const ENDPOINT_CODE_AUTH_FAILED = 514
const ENDPOINT_CODE_INTERNAL_ERROR = 1000040343
const ENDPOINT_CODE_EXCEED_CONN_LIMIT = 1000040350

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8')

export type FeishuWsState = 'stopped' | 'connecting' | 'connected' | 'error'

export interface WebSocketLike {
  readonly readyState: number
  binaryType?: string
  send(data: Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

export type WebSocketConstructor = new (url: string) => WebSocketLike

export interface FeishuWsConfig {
  pingIntervalMs: number
  reconnectCount: number
  reconnectIntervalMs: number
  reconnectNonceMs: number
  serviceId: number
}

export interface FeishuWsOptions {
  appId: string
  appSecret: string
  origin?: string
  fetch?: FeishuFetchLike
  WebSocket?: WebSocketConstructor
  now?: () => number
  random?: () => number
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
  endpointTimeoutMs?: number
  handshakeTimeoutMs?: number
  onData: (payload: Buffer, headers: Record<string, string>) => void | Promise<void>
  onStateChange?: (state: FeishuWsState, error?: string) => void
  onError?: (error: unknown, fatal?: boolean) => void
}

type TimerHandle = ReturnType<typeof globalThis.setTimeout>

interface FragmentEntry {
  parts: (Buffer | undefined)[]
  received: number
  createdAt: number
}

type EndpointResult =
  | { ok: true; url: string; serviceId: number; config: Partial<FeishuWsConfig> }
  | { ok: false; retryable: boolean; error: string; authFailed?: boolean }

function parseClientConfig(raw: unknown): Partial<FeishuWsConfig> {
  if (!object(raw)) return {}
  const out: Partial<FeishuWsConfig> = {}
  if (typeof raw.PingInterval === 'number' && Number.isFinite(raw.PingInterval) && raw.PingInterval > 0) {
    out.pingIntervalMs = Math.round(raw.PingInterval * 1000)
  }
  if (typeof raw.ReconnectCount === 'number' && Number.isFinite(raw.ReconnectCount)) {
    out.reconnectCount = Math.trunc(raw.ReconnectCount)
  }
  if (typeof raw.ReconnectInterval === 'number' && Number.isFinite(raw.ReconnectInterval) && raw.ReconnectInterval >= 0) {
    out.reconnectIntervalMs = Math.round(raw.ReconnectInterval * 1000)
  }
  if (typeof raw.ReconnectNonce === 'number' && Number.isFinite(raw.ReconnectNonce) && raw.ReconnectNonce >= 0) {
    out.reconnectNonceMs = Math.round(raw.ReconnectNonce * 1000)
  }
  return out
}

async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer())
  }
  return null
}

export class FeishuWsClient {
  readonly #appId: string
  readonly #appSecret: string
  readonly #origin: string
  readonly #fetch: FeishuFetchLike
  readonly #WebSocket: WebSocketConstructor
  readonly #now: () => number
  readonly #random: () => number
  readonly #setTimeout: typeof globalThis.setTimeout
  readonly #clearTimeout: typeof globalThis.clearTimeout
  readonly #endpointTimeoutMs: number
  readonly #handshakeTimeoutMs: number
  readonly #onData: FeishuWsOptions['onData']
  readonly #onStateChange?: FeishuWsOptions['onStateChange']
  readonly #onError?: FeishuWsOptions['onError']

  #state: FeishuWsState = 'stopped'
  #closed = true
  #generation = 0
  #reconnectAttempts = 0
  #activeWs: WebSocketLike | null = null
  #activeCleanup: (() => void) | null = null
  #endpointAbort: AbortController | null = null
  #pingTimer: TimerHandle | null = null
  #reconnectTimer: TimerHandle | null = null
  #handshakeTimer: TimerHandle | null = null
  #fragments = new Map<string, FragmentEntry>()
  #config: FeishuWsConfig = {
    pingIntervalMs: DEFAULT_PING_INTERVAL_MS,
    reconnectCount: DEFAULT_RECONNECT_COUNT,
    reconnectIntervalMs: DEFAULT_RECONNECT_INTERVAL_MS,
    reconnectNonceMs: DEFAULT_RECONNECT_NONCE_MS,
    serviceId: 0,
  }

  constructor(options: FeishuWsOptions) {
    this.#appId = options.appId
    this.#appSecret = options.appSecret
    this.#origin = options.origin ?? FEISHU_ORIGIN
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init))
    this.#WebSocket = options.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketConstructor)
    this.#now = options.now ?? Date.now
    this.#random = options.random ?? Math.random
    this.#setTimeout = options.setTimeout ?? globalThis.setTimeout.bind(globalThis)
    this.#clearTimeout = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis)
    this.#endpointTimeoutMs = options.endpointTimeoutMs ?? DEFAULT_ENDPOINT_TIMEOUT_MS
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.#onData = options.onData
    this.#onStateChange = options.onStateChange
    this.#onError = options.onError
  }

  get state(): FeishuWsState {
    return this.#state
  }

  get config(): Readonly<FeishuWsConfig> {
    return { ...this.#config }
  }

  start(): void {
    if (!this.#closed) return
    this.#closed = false
    this.#reconnectAttempts = 0
    const gen = ++this.#generation
    this.#setState('connecting')
    void this.#connectLoop(gen)
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#generation += 1
    this.#clearTimers()
    this.#abortEndpoint()
    this.#detachSocket(true)
    this.#fragments.clear()
    this.#reconnectAttempts = 0
    this.#setState('stopped')
  }

  #setState(next: FeishuWsState, error?: string): void {
    const safeError = error ? redactFeishuError(error, [this.#appSecret]) : undefined
    if (this.#state === next && !safeError) return
    this.#state = next
    this.#onStateChange?.(next, safeError)
  }

  #reportError(err: unknown, fatal = false): void {
    const raw = reasonOf(err)
    const safe = redactFeishuError(raw, [this.#appSecret])
    this.#onError?.(new Error(safe), fatal)
  }

  #clearTimers(): void {
    if (this.#pingTimer !== null) {
      this.#clearTimeout(this.#pingTimer)
      this.#pingTimer = null
    }
    if (this.#reconnectTimer !== null) {
      this.#clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    if (this.#handshakeTimer !== null) {
      this.#clearTimeout(this.#handshakeTimer)
      this.#handshakeTimer = null
    }
  }

  #abortEndpoint(): void {
    if (this.#endpointAbort) {
      this.#endpointAbort.abort()
      this.#endpointAbort = null
    }
  }

  #detachSocket(shouldClose: boolean): void {
    const ws = this.#activeWs
    const cleanup = this.#activeCleanup
    this.#activeWs = null
    this.#activeCleanup = null
    if (cleanup) cleanup()
    if (shouldClose && ws) {
      try {
        ws.close()
      } catch {
        // 忽略关闭阶段异常
      }
    }
  }

  async #fetchEndpoint(gen: number): Promise<EndpointResult> {
    if (!this.#appId.trim() || !this.#appSecret.trim()) {
      return { ok: false, retryable: false, error: '飞书应用凭据缺失', authFailed: true }
    }
    const controller = new AbortController()
    this.#endpointAbort = controller
    let timedOut = false
    const timer = this.#setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.#endpointTimeoutMs)

    let response: Awaited<ReturnType<FeishuFetchLike>>
    try {
      response = await this.#fetch(`${this.#origin}/callback/ws/endpoint`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json; charset=utf-8', locale: 'zh' },
        body: JSON.stringify({ AppID: this.#appId, AppSecret: this.#appSecret }),
        signal: controller.signal,
      })
    } catch {
      this.#clearTimeout(timer)
      if (this.#endpointAbort === controller) this.#endpointAbort = null
      if (this.#closed || gen !== this.#generation) {
        return { ok: false, retryable: false, error: '已关闭' }
      }
      return { ok: false, retryable: true, error: timedOut ? '飞书长连接端点请求超时' : '飞书长连接端点请求失败' }
    }
    this.#clearTimeout(timer)
    if (this.#endpointAbort === controller) this.#endpointAbort = null
    if (this.#closed || gen !== this.#generation) {
      return { ok: false, retryable: false, error: '已关闭' }
    }

    const status = response.status
    const raw = await response.text().catch(() => '')
    if (status === 401 || status === 403) {
      return {
        ok: false,
        retryable: false,
        authFailed: true,
        error: redactFeishuError(raw.trim() || `HTTP ${status}`, [this.#appSecret]),
      }
    }
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        retryable: status >= 500 || status === 429,
        error: redactFeishuError(`飞书长连接端点 HTTP ${status}`, [this.#appSecret]),
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { ok: false, retryable: true, error: '飞书长连接端点响应不是有效 JSON' }
    }
    if (!object(parsed)) {
      return { ok: false, retryable: true, error: '飞书长连接端点响应格式无效' }
    }

    const code = parsed.code
    const msg = typeof parsed.msg === 'string' ? parsed.msg : ''
    if (code !== ENDPOINT_CODE_OK) {
      const authFailed = code === ENDPOINT_CODE_FORBIDDEN || code === ENDPOINT_CODE_AUTH_FAILED
      const retryable = code === ENDPOINT_CODE_INTERNAL_ERROR || code === ENDPOINT_CODE_SYSTEM_BUSY
      const desc = code === ENDPOINT_CODE_SYSTEM_BUSY ? 'system busy' : msg || `code=${String(code)}`
      const terminalHint = code === ENDPOINT_CODE_EXCEED_CONN_LIMIT ? '连接数超限' : desc
      return {
        ok: false,
        retryable,
        authFailed,
        error: redactFeishuError(`飞书长连接端点错误 (${String(code)}): ${terminalHint}`, [this.#appSecret]),
      }
    }

    const data = object(parsed.data) ? parsed.data : null
    const url = data && typeof data.URL === 'string' ? data.URL.trim() : ''
    if (!url) {
      return { ok: false, retryable: true, error: '飞书长连接端点缺少 URL' }
    }

    let serviceId = 0
    try {
      const parsedUrl = new URL(url)
      const rawService = parsedUrl.searchParams.get('service_id')
      if (rawService !== null) {
        const num = Number(rawService)
        if (Number.isFinite(num)) serviceId = Math.trunc(num)
      }
    } catch {
      return { ok: false, retryable: true, error: '飞书长连接端点 URL 无效' }
    }

    return {
      ok: true,
      url,
      serviceId,
      config: parseClientConfig(data?.ClientConfig),
    }
  }

  async #connectLoop(gen: number): Promise<void> {
    if (this.#closed || gen !== this.#generation) return
    this.#setState('connecting')

    const endpoint = await this.#fetchEndpoint(gen)
    if (this.#closed || gen !== this.#generation) return

    if (!endpoint.ok) {
      if (!endpoint.retryable) {
        this.#setState('error', endpoint.error)
        this.#reportError(new Error(endpoint.error), true)
        return
      }
      this.#reportError(new Error(endpoint.error), false)
      this.#scheduleReconnect(gen, endpoint.error)
      return
    }

    this.#config = {
      ...this.#config,
      ...endpoint.config,
      serviceId: endpoint.serviceId,
    }

    this.#openSocket(gen, endpoint.url)
  }

  #openSocket(gen: number, url: string): void {
    if (this.#closed || gen !== this.#generation) return
    if (typeof this.#WebSocket !== 'function') {
      const error = '当前运行环境不支持 WebSocket'
      this.#setState('error', error)
      this.#reportError(new Error(error), true)
      return
    }

    this.#detachSocket(true)

    let ws: WebSocketLike
    try {
      ws = new this.#WebSocket(url)
    } catch {
      const error = '创建飞书 WebSocket 实例失败'
      this.#reportError(new Error(error), false)
      this.#scheduleReconnect(gen, error)
      return
    }

    if ('binaryType' in ws) {
      try {
        ws.binaryType = 'arraybuffer'
      } catch {
        // 忽略只读实现
      }
    }

    let opened = false
    let settled = false

    const onOpen = () => {
      if (opened || this.#closed || gen !== this.#generation || ws !== this.#activeWs) return
      opened = true
      if (this.#handshakeTimer !== null) {
        this.#clearTimeout(this.#handshakeTimer)
        this.#handshakeTimer = null
      }
      this.#reconnectAttempts = 0
      this.#setState('connected')
      this.#sendPingAndSchedule(gen)
    }

    const onMessage = (event: unknown) => {
      if (this.#closed || gen !== this.#generation || ws !== this.#activeWs) return
      const data = object(event) && 'data' in event ? event.data : event
      void this.#handleRawMessage(gen, ws, data)
    }

    const onError = () => {
      if (this.#closed || gen !== this.#generation || ws !== this.#activeWs) return
      if (!opened && !settled) {
        settled = true
        this.#clearHandshakeTimer()
        this.#detachSocket(true)
        const error = '飞书长连接握手失败'
        this.#reportError(new Error(error), false)
        this.#scheduleReconnect(gen, error)
      }
    }

    const onClose = () => {
      if (this.#closed || gen !== this.#generation || ws !== this.#activeWs) return
      if (settled) return
      settled = true
      this.#clearHandshakeTimer()
      this.#clearPingTimer()
      this.#detachSocket(false)
      const reason = opened ? '飞书长连接已断开' : '飞书长连接握手未完成即关闭'
      this.#scheduleReconnect(gen, reason)
    }

    ws.addEventListener('open', onOpen)
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)

    this.#activeWs = ws
    this.#activeCleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }

    if (ws.readyState === WS_OPEN) {
      onOpen()
      return
    }

    if (this.#handshakeTimeoutMs > 0) {
      this.#handshakeTimer = this.#setTimeout(() => {
        this.#handshakeTimer = null
        if (this.#closed || gen !== this.#generation || opened || settled) return
        settled = true
        this.#detachSocket(true)
        const error = '飞书长连接握手超时'
        this.#reportError(new Error(error), false)
        this.#scheduleReconnect(gen, error)
      }, this.#handshakeTimeoutMs)
    }
  }

  #clearHandshakeTimer(): void {
    if (this.#handshakeTimer !== null) {
      this.#clearTimeout(this.#handshakeTimer)
      this.#handshakeTimer = null
    }
  }

  #clearPingTimer(): void {
    if (this.#pingTimer !== null) {
      this.#clearTimeout(this.#pingTimer)
      this.#pingTimer = null
    }
  }

  #sendPingAndSchedule(gen: number): void {
    if (this.#closed || gen !== this.#generation) return
    this.#clearPingTimer()
    const ws = this.#activeWs
    if (ws && ws.readyState === WS_OPEN) {
      const bytes = encodeFrame({
        SeqID: 0n,
        LogID: 0n,
        service: this.#config.serviceId,
        method: FRAME_METHOD_CONTROL,
        headers: [{ key: 'type', value: 'ping' }],
      })
      try {
        ws.send(bytes)
      } catch (err) {
        this.#reportError(err, false)
      }
    }
    this.#pingTimer = this.#setTimeout(() => {
      this.#pingTimer = null
      this.#sendPingAndSchedule(gen)
    }, this.#config.pingIntervalMs)
  }

  #scheduleReconnect(gen: number, reason: string): void {
    if (this.#closed || gen !== this.#generation) return
    this.#clearPingTimer()
    this.#clearHandshakeTimer()

    if (this.#config.reconnectCount >= 0 && this.#reconnectAttempts >= this.#config.reconnectCount) {
      const error = `${reason}（重连次数已达上限 ${this.#config.reconnectCount}）`
      this.#setState('error', error)
      this.#reportError(new Error(error), true)
      return
    }

    this.#reconnectAttempts += 1
    this.#setState('connecting', reason)

    const jitter = this.#config.reconnectNonceMs > 0 ? Math.floor(Math.max(0, Math.min(1, this.#random())) * this.#config.reconnectNonceMs) : 0
    const delayMs = this.#config.reconnectIntervalMs + jitter

    this.#reconnectTimer = this.#setTimeout(() => {
      this.#reconnectTimer = null
      void this.#connectLoop(gen)
    }, delayMs)
  }

  async #handleRawMessage(gen: number, ws: WebSocketLike, raw: unknown): Promise<void> {
    const bytes = await toUint8Array(raw)
    if (!bytes || this.#closed || gen !== this.#generation || ws !== this.#activeWs) return

    let frame: Frame
    try {
      frame = decodeFrame(bytes)
    } catch (err) {
      this.#reportError(err, false)
      return
    }

    if (frame.method === FRAME_METHOD_CONTROL) {
      this.#handleControlFrame(gen, frame)
    } else if (frame.method === FRAME_METHOD_DATA) {
      await this.#handleDataFrame(gen, ws, frame)
    }
  }

  #handleControlFrame(gen: number, frame: Frame): void {
    const headers = frameHeadersToRecord(frame.headers)
    if (headers.type !== 'pong' || !frame.payload || frame.payload.byteLength === 0) return

    let parsed: unknown
    try {
      parsed = JSON.parse(textDecoder.decode(frame.payload))
    } catch (err) {
      this.#reportError(err, false)
      return
    }
    const updated = parseClientConfig(parsed)
    const prevPing = this.#config.pingIntervalMs
    this.#config = { ...this.#config, ...updated }

    if (updated.pingIntervalMs !== undefined && updated.pingIntervalMs !== prevPing && this.#pingTimer !== null) {
      this.#clearPingTimer()
      this.#pingTimer = this.#setTimeout(() => {
        this.#pingTimer = null
        this.#sendPingAndSchedule(gen)
      }, this.#config.pingIntervalMs)
    }
  }

  #sweepFragments(): void {
    const now = this.#now()
    for (const [id, entry] of this.#fragments) {
      if (now - entry.createdAt > FRAGMENT_TTL_MS) {
        this.#fragments.delete(id)
      }
    }
  }

  #mergeFragment(headers: Record<string, string>, payload: Uint8Array): Buffer | null {
    const total = headers.sum ? Number(headers.sum) : 1
    const seq = headers.seq ? Number(headers.seq) : 0
    if (!Number.isInteger(total) || total < 1 || total > MAX_FRAGMENTS || !Number.isInteger(seq) || seq < 0 || seq >= total) {
      return null
    }
    if (total === 1) {
      return Buffer.from(payload)
    }
    const messageId = headers.message_id
    if (!messageId) return null

    this.#sweepFragments()
    let entry = this.#fragments.get(messageId)
    if (!entry || entry.parts.length !== total) {
      entry = { parts: new Array<Buffer | undefined>(total), received: 0, createdAt: this.#now() }
      this.#fragments.set(messageId, entry)
    }
    if (entry.parts[seq] === undefined) {
      entry.received += 1
    }
    entry.parts[seq] = Buffer.from(payload)

    if (entry.received < total) return null
    this.#fragments.delete(messageId)
    return Buffer.concat(entry.parts as Buffer[])
  }

  async #handleDataFrame(gen: number, ws: WebSocketLike, frame: Frame): Promise<void> {
    const headers = frameHeadersToRecord(frame.headers)
    if (headers.type !== 'event') return

    const merged = this.#mergeFragment(headers, frame.payload ?? new Uint8Array(0))
    if (!merged) return

    const startedAt = this.#now()
    let code = 200
    try {
      await this.#onData(merged, headers)
    } catch (err) {
      code = 500
      this.#reportError(err, false)
    }

    if (this.#closed || gen !== this.#generation || ws !== this.#activeWs || ws.readyState !== WS_OPEN) return

    const bizRt = Math.max(0, this.#now() - startedAt)
    const ack = encodeFrame({
      SeqID: frame.SeqID,
      LogID: frame.LogID,
      service: frame.service,
      method: frame.method,
      headers: [...frame.headers, { key: 'biz_rt', value: String(bizRt) }],
      ...(frame.payloadEncoding !== undefined ? { payloadEncoding: frame.payloadEncoding } : {}),
      ...(frame.payloadType !== undefined ? { payloadType: frame.payloadType } : {}),
      payload: textEncoder.encode(JSON.stringify({ code })),
      ...(frame.LogIDNew !== undefined ? { LogIDNew: frame.LogIDNew } : {}),
    })

    try {
      ws.send(ack)
    } catch (err) {
      this.#reportError(err, false)
    }
  }
}
