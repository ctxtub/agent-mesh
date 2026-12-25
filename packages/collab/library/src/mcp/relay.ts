/**
 * 认证转发的上游请求：对 MCP 地址发一次 POST，只补认证头，请求与响应原样透传。
 * SSE 收齐整个流后返回其中全部 JSON-RPC 消息；不支持服务端主动推送的长连接。
 */

import { sseMessages } from '@agent-mesh/infra/sse'
import { MeshError, object } from '@agent-mesh/kernel/errors'
import type { RelayTrace } from '../io/call-log.ts'
import type { McpOutbound } from './outbound.ts'
import { mcpHeaders } from './request-headers.ts'

export const RELAY_MAX_BYTES = 2 * 1024 * 1024
/** 报错正文最多读这么多，写进错误文字的更短。 */
const ERROR_BODY = 64 * 1024
const ERROR_TEXT = 2048

export type RelayRequest = {
  url: string
  headers: Record<string, string>
  message: unknown
  session?: string
  protocolVersion?: string
  /** 工具的参数定义，用来补 Mcp-Param 请求头。 */
  toolSchema?: (tool: string) => unknown
  timeoutMs: number
  signal?: AbortSignal
  trace?: RelayTrace
}

export type RelayResult = { unauthorized: true; status: number; body: string } | { unauthorized?: false; messages: unknown[]; session?: string }

async function readCapped(response: Response, limit: number, truncate = false, trace?: RelayTrace): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > limit) {
        if (truncate) {
          text += decoder.decode(value.subarray(0, Math.max(0, value.length - (bytes - limit))))
          break
        }
        if (trace) trace.failure = 'too-large'
        throw new MeshError(-32004, 'MCP response exceeds 2 MB')
      }
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    void reader.cancel().catch(() => {})
  }
}

/** 非 2xx 的正文是 JSON-RPC 错误时原样交给宿主：新协议的宿主看错误码决定要不要退回旧协议。 */
function rpcError(message: unknown, text: string): unknown {
  if (!object(message) || message.id === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {}
  const error = object(value) ? value.error : undefined
  if (!object(error) || !Number.isSafeInteger(error.code) || typeof error.message !== 'string') return undefined
  return { jsonrpc: '2.0', id: message.id, error }
}

export async function relayUpstream(io: Pick<McpOutbound, 'fetch'>, request: RelayRequest): Promise<RelayResult> {
  const headers: Record<string, string> = {
    ...request.headers,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  }
  if (request.session) headers['mcp-session-id'] = request.session
  if (request.protocolVersion) headers['mcp-protocol-version'] = request.protocolVersion
  Object.assign(headers, mcpHeaders(request.message, request.toolSchema))
  const response = await io.fetch(request.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(request.message),
    timeoutMs: request.timeoutMs,
    signal: request.signal,
  })
  const { trace } = request
  if (trace) trace.httpStatus = response.status
  if (response.status === 401) return { unauthorized: true, status: 401, body: (await readCapped(response, ERROR_BODY, true)).slice(0, ERROR_TEXT) }
  if (!response.ok) {
    const text = await readCapped(response, ERROR_BODY, true)
    const reply = rpcError(request.message, text)
    if (reply) return { messages: [reply] }
    if (trace) trace.failure = 'http-error'
    const body = text.slice(0, ERROR_TEXT)
    const status = `HTTP ${response.status} ${response.statusText}`.trimEnd()
    throw new MeshError(-32004, body ? `${status}: ${body}` : status)
  }
  const session = response.headers.get('mcp-session-id') ?? undefined
  const text = await readCapped(response, RELAY_MAX_BYTES, false, trace)
  if (!text.trim()) return { messages: [], ...(session ? { session } : {}) }
  const type = response.headers.get('content-type') ?? ''
  let messages: unknown[]
  if (type.includes('text/event-stream')) {
    messages = sseMessages(text)
  } else {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      if (trace) trace.failure = 'bad-response'
      throw new MeshError(-32004, `MCP response is not JSON: ${text.slice(0, ERROR_TEXT)}`)
    }
    messages = Array.isArray(value) ? value : [value]
  }
  return { messages, ...(session ? { session } : {}) }
}
