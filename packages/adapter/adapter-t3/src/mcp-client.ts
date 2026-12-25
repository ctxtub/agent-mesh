import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { object } from '@agent-mesh/kernel/errors'
import { sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'

export const T3_ORIGIN = 'http://127.0.0.1:3773'
const PROTOCOL = '2025-06-18'
const MAX_RESPONSE = 8 * 1024 * 1024
const REQUEST_TIMEOUT = 10_000

const toolInputs = {
  orchestrator_capabilities: {},
  t3_thread_launch: {
    title: 'string',
    projectId: 'string',
    modelSelection: 'object',
    workspaceStrategy: 'object',
    runtimeMode: 'string',
    message: 'string',
    clientRequestId: 'string',
  },
  t3_thread_send: { threadId: 'string', message: 'string', clientRequestId: 'string', mode: 'string' },
  t3_thread_wait: { threadId: 'string', runId: 'string', timeoutMs: 'number' },
  t3_thread_read: {
    threadId: 'string',
    view: 'string',
    afterPosition: 'integer',
    beforePosition: 'integer',
    itemId: 'string',
    textOffset: 'integer',
    limit: 'integer',
    runLimit: 'integer',
    maxCharsPerItem: 'integer',
  },
  t3_thread_interrupt: { threadId: 'string', runId: 'string' },
} as const

const requiredInputs: Partial<Record<keyof typeof toolInputs, string[]>> = {
  t3_thread_launch: ['title'],
  t3_thread_send: ['threadId', 'message'],
  t3_thread_wait: ['threadId'],
  t3_thread_read: ['threadId'],
  t3_thread_interrupt: ['threadId'],
}

export type Tool = keyof typeof toolInputs
export type McpCredential = { token: string; expiresAt: number }
export type RuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
export const runtimeModes: readonly RuntimeMode[] = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']

export class T3Error extends Error {
  constructor(
    readonly kind: 'credential' | 'transport' | 'tools' | 'business' | 'instance' | 'project',
    message: string,
  ) {
    super(message)
  }
}

export function loopbackOrigin(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.origin !== value) throw new T3Error('transport', 'T3 origin must be loopback HTTP')
  return url.origin
}

export type LoopbackRequestOptions = {
  method?: string
  headers?: Record<string, string>
  body?: string | URLSearchParams
  signal?: AbortSignal
}

export function loopbackRequest(input: string, options: LoopbackRequestOptions): Promise<Response> {
  const url = new URL(input)
  loopbackOrigin(url.origin)
  return directRequest(url, options)
}

/** Connect directly without following redirects or using the process-wide HTTP agent. */
export function directRequest(url: URL, { method, headers, body, signal }: LoopbackRequestOptions): Promise<Response> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  if (url.username || url.password) throw new T3Error('transport', 'Unexpected credentials in T3 endpoint URL')
  const payload = body?.toString()
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        agent: false,
        method,
        signal,
        headers: {
          ...(body instanceof URLSearchParams ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          ...(payload === undefined ? {} : { 'Content-Length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (response) => {
        const status = response.statusCode ?? 0
        if (status < 200 || status > 599) {
          response.destroy()
          reject(new T3Error('transport', 'T3 returned an invalid HTTP status'))
          return
        }
        const resultHeaders = new Headers()
        for (const [name, value] of Object.entries(response.headers)) {
          for (const item of Array.isArray(value) ? value : [value]) {
            if (item !== undefined) resultHeaders.append(name, item)
          }
        }
        const empty = status === 204 || status === 205 || status === 304
        if (empty) response.resume()
        const stream = empty ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>)
        resolve(new Response(stream, { status, headers: resultHeaders }))
      },
    )
    req.once('error', reject)
    req.end(payload)
  })
}

async function rpcBody(response: Response, id: number): Promise<Record<string, unknown>> {
  if (!response.body) throw new T3Error('tools', 'T3 returned an empty MCP response')
  const type = response.headers.get('content-type')?.split(';')[0]
  if (type !== 'application/json' && type !== 'text/event-stream') throw new T3Error('tools', 'T3 returned an unsupported MCP response type')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  let bytes = 0
  const parse = (json: string): unknown => {
    try {
      return JSON.parse(json)
    } catch {
      throw new T3Error('tools', 'T3 returned invalid MCP JSON')
    }
  }
  const matches = (value: unknown): value is Record<string, unknown> => object(value) && value.jsonrpc === '2.0' && value.id === id

  try {
    while (true) {
      const { value, done } = await reader.read()
      bytes += value?.byteLength ?? 0
      if (bytes > MAX_RESPONSE) throw new T3Error('tools', 'T3 MCP response exceeds size limit')
      buffered += decoder.decode(value, { stream: !done })
      if (type === 'application/json') {
        if (!done) continue
        const result = parse(buffered)
        if (matches(result)) return result
      } else {
        let separator = /\r?\n\r?\n/.exec(buffered)
        while (separator) {
          const frame = buffered.slice(0, separator.index)
          buffered = buffered.slice(separator.index + separator[0].length)
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n')
          if (data) {
            const result = parse(data)
            if (matches(result)) return result
          }
          separator = /\r?\n\r?\n/.exec(buffered)
        }
      }
      if (done) throw new T3Error('tools', 'T3 MCP response did not match the request')
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function allows(schema: unknown, type: string, literal?: string): boolean {
  if (!object(schema)) return false
  for (const key of ['anyOf', 'oneOf']) {
    const choices = schema[key]
    if (Array.isArray(choices)) return choices.some((choice) => allows(choice, type, literal))
  }
  if (Object.hasOwn(schema, 'const')) return literal === undefined ? typeof schema.const === type : schema.const === literal
  if (Array.isArray(schema.enum))
    return literal === undefined ? schema.enum.length > 0 && schema.enum.every((value) => typeof value === type) : schema.enum.includes(literal)
  return schema.type === type
}

function validateTools(discovered: Map<string, unknown>) {
  for (const [name, inputs] of Object.entries(toolInputs)) {
    const schema = discovered.get(name)
    const required = requiredInputs[name as Tool] ?? []
    const declaredRequired = object(schema) ? (schema.required ?? []) : null
    if (
      !object(schema) ||
      schema.type !== 'object' ||
      (!object(schema.properties) && Object.keys(inputs).length > 0) ||
      !Array.isArray(declaredRequired) ||
      declaredRequired.some((key) => !required.includes(key)) ||
      required.some((key) => !declaredRequired.includes(key))
    )
      throw new T3Error('tools', `T3 tool missing or input contract changed: ${name}`)
    const properties = object(schema.properties) ? schema.properties : {}
    for (const [key, type] of Object.entries(inputs)) {
      const literal = name === 't3_thread_send' && key === 'mode' ? 'queue' : name === 't3_thread_read' && key === 'view' ? 'activity' : undefined
      if (!allows(properties[key], type, literal)) throw new T3Error('tools', `T3 tool input contract changed: ${name}.${key}`)
    }
    if (name === 't3_thread_launch') {
      const workspace = properties.workspaceStrategy
      const variants = object(workspace) ? (workspace.anyOf ?? workspace.oneOf ?? [workspace]) : []
      if (!Array.isArray(variants) || !variants.some((row) => object(row) && object(row.properties) && allows(row.properties.type, 'string', 'root')))
        throw new T3Error('tools', 'T3 tool input contract changed: t3_thread_launch.workspaceStrategy.type')
      if (!['auto', 'full-access'].every((mode) => allows(properties.runtimeMode, 'string', mode)))
        throw new T3Error('tools', 'T3 tool input contract changed: t3_thread_launch.runtimeMode')
    }
  }
}

/** Candidate credentials have their own connection. Runtime clients must supply a generation guard. */
export class T3McpClient {
  readonly #endpoint: string
  readonly #options: { isCurrent?: () => boolean }
  #session?: string
  #ready?: Promise<void>
  #id = 0
  #credential: McpCredential
  #closed = false

  constructor(origin: string, credential: McpCredential, options: { isCurrent?: () => boolean } = {}) {
    this.#endpoint = `${loopbackOrigin(origin)}/mcp`
    this.#credential = credential
    this.#options = options
  }

  #checkCredential() {
    if (this.#closed) throw new T3Error('transport', 'T3 MCP client is closed')
    if (this.#options.isCurrent?.() === false) throw new T3Error('credential', 'T3 authorization generation changed')
    if (this.#credential.expiresAt <= Date.now()) throw new T3Error('credential', 'T3 authorization expired')
  }

  async #request(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
    this.#checkCredential()
    const id = method === 'notifications/initialized' ? undefined : ++this.#id
    const bounded = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT), ...(signal ? [signal] : [])])
    const headers = {
      Authorization: `Bearer ${this.#credential.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL,
      ...(this.#session ? { 'Mcp-Session-Id': this.#session } : {}),
    }
    try {
      const response = await loopbackRequest(this.#endpoint, {
        method: 'POST',
        headers,
        signal: bounded,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      if (!response.ok || id === undefined) await response.body?.cancel()
      if (response.status === 401) {
        this.#reset()
        throw new T3Error('credential', this.#credential.expiresAt <= Date.now() ? 'T3 authorization expired' : 'T3 authorization rejected (401)')
      }
      if (response.status === 404 && this.#session) {
        throw new T3Error('transport', 'T3 MCP session ended')
      }
      if (!response.ok) throw new T3Error('transport', `T3 MCP HTTP ${response.status}`)
      if (method === 'initialize') this.#session = response.headers.get('mcp-session-id') ?? undefined
      if (id === undefined) return undefined
      const reply = await rpcBody(response, id)
      this.#checkCredential()
      if (Object.hasOwn(reply, 'error') || !object(reply.result)) throw new T3Error('tools', `T3 MCP request failed: ${method}`)
      return reply.result
    } catch (error) {
      if (!(error instanceof T3Error) || error.kind === 'transport') this.#reset()
      if (error instanceof T3Error) throw error
      throw new T3Error('transport', bounded.aborted ? 'T3 MCP request timed out or canceled' : 'T3 MCP connection failed')
    }
  }

  #reset() {
    this.#session = undefined
    this.#ready = undefined
  }

  async #discover(signal?: AbortSignal) {
    const initialized = await this.#request(
      'initialize',
      {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'Agent Mesh', version: '1' },
      },
      signal,
    )
    if (initialized?.protocolVersion !== PROTOCOL || !this.#session || !object(initialized.capabilities) || !object(initialized.capabilities.tools))
      throw new T3Error('tools', 'T3 MCP protocol or tool capability changed')
    await this.#request('notifications/initialized', {}, signal)
    const found = new Map<string, unknown>()
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await this.#request('tools/list', cursor ? { cursor } : {}, signal)
      if (!Array.isArray(page?.tools)) throw new T3Error('tools', 'T3 MCP tool list is invalid')
      for (const entry of page.tools) {
        if (!object(entry) || typeof entry.name !== 'string' || found.has(entry.name)) throw new T3Error('tools', 'T3 MCP tool list is invalid')
        found.set(entry.name, entry.inputSchema)
      }
      if (page.nextCursor === undefined) break
      if (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor) || seen.size >= 100)
        throw new T3Error('tools', 'T3 MCP tool list pagination is invalid')
      cursor = page.nextCursor
      seen.add(cursor)
    } while (cursor)
    validateTools(found)
  }

  async discover(signal?: AbortSignal) {
    this.#checkCredential()
    this.#ready ??= this.#discover(signal).catch((error) => {
      this.#ready = undefined
      throw error
    })
    await this.#ready
  }

  async call(name: Tool, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!Object.hasOwn(toolInputs, name)) throw new T3Error('tools', 'T3 MCP tool is outside the adapter allowlist')
    await this.discover(signal)
    const response = await this.#request('tools/call', { name, arguments: args }, signal)
    if (name === 't3_thread_send' && args.mode === 'steer' && response?.isError === true) {
      // Native MCP business failures are JSON inside the text content block.
      const block = Array.isArray(response.content) ? response.content[0] : undefined
      let message = 'T3 rejected running input'
      if (object(block) && typeof block.text === 'string') {
        try {
          const failure: unknown = JSON.parse(block.text)
          if (object(failure) && typeof failure.message === 'string') message = truncateUtf8(sanitize(failure.message, [this.#credential.token]), 1024).text
        } catch {
          // Unrecognized payloads are not safe to forward.
        }
      }
      throw new T3Error('business', message)
    }
    if (response?.isError === true || !object(response?.structuredContent)) throw new T3Error('tools', `T3 tool failed or result contract changed: ${name}`)
    return response.structuredContent
  }

  async close() {
    const session = this.#session
    this.#closed = true
    this.#reset()
    if (!session || this.#credential.expiresAt <= Date.now() || this.#options.isCurrent?.() === false) return
    try {
      const response = await loopbackRequest(this.#endpoint, {
        method: 'DELETE',
        signal: AbortSignal.timeout(500),
        headers: { Authorization: `Bearer ${this.#credential.token}`, 'Mcp-Session-Id': session, 'MCP-Protocol-Version': PROTOCOL },
      })
      await response.body?.cancel()
    } catch {
      // A disconnected session is reaped by T3.
    }
  }
}
