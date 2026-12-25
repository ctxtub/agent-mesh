/** 公网入口背后真正处理请求的两种后端：守护，和节点副本里不用认证的 HTTP MCP。 */
import type { IncomingHttpHeaders } from 'node:http'
import { fetchOutbound } from '@agent-mesh/infra/http'
import { reasonOf } from '@agent-mesh/kernel/errors'
import { type MeshCommand, MeshTools, rpcError } from './tools.ts'

type Loose = Record<string, any>
type Chunk = string | Uint8Array

/** 长调用期间隔多久发一行注释。中途的代理大约 100 秒收不到内容就会断开。 */
const BEAT_MS = 25_000

export interface Reply {
  status: number
  headers: Record<string, string>
  body: Iterable<Chunk> | AsyncIterable<Chunk>
}

export interface Exchange {
  /** 已确认是 JSON-RPC 请求或通知。 */
  message: Loose
  /** 正文原样，转发时用。 */
  body: Uint8Array<ArrayBuffer>
  headers: IncomingHttpHeaders
  /** 停机时中断。客户端断开不算。 */
  signal: AbortSignal
  /** 失败原因，写进审计。 */
  fail(reason: string): void
}

export interface McpBackend {
  /** 请求正文的上限，单位字节。 */
  bodyMax: number
  /** 传的是私人内容，审计里不留原文。 */
  personal: boolean
  handle(exchange: Exchange): Promise<Reply>
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  body: [JSON.stringify(body)],
})
export const rejected = (status: number, code: number, message: string, headers?: Record<string, string>) =>
  json(status, { jsonrpc: '2.0', id: null, error: { code, message } }, headers)

const EVENT_STREAM = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }
const event = (message: unknown) => `event: message\ndata: ${JSON.stringify(message)}\n\n`

/** 立刻开始回事件流，等结果期间按时发一行注释。 */
async function* events(answer: Promise<unknown>, beatMs: number): AsyncGenerator<string> {
  const done = answer.then((message) => ({ message }))
  for (;;) {
    yield ':\n\n'
    let timer: NodeJS.Timeout | undefined
    const beat = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, beatMs, undefined)
    })
    const first = await Promise.race([done, beat])
    clearTimeout(timer)
    if (!first) continue
    yield event(first.message)
    return
  }
}

export function meshBackend(command: MeshCommand, beatMs = BEAT_MS): McpBackend {
  const tools = new MeshTools(command)
  return {
    bodyMax: 1024 * 1024,
    personal: false,
    async handle({ message: { id, method, params }, headers, signal }) {
      // 只会旧协议。新协议的客户端收到这个错误会退回 initialize。
      if (`${headers['mcp-protocol-version'] ?? ''}` >= '2026') return rejected(400, -32000, 'Unsupported protocol version; start with initialize')
      if (id === undefined) return { status: 202, headers: {}, body: [] }
      const answer = tools.handle(method, params, signal).then(
        (result) => ({ jsonrpc: '2.0', id, result }),
        (error) => ({ jsonrpc: '2.0', id, error: rpcError(error) }),
      )
      return method === 'tools/call' ? { status: 200, headers: EVENT_STREAM, body: events(answer, beatMs) } : json(200, await answer)
    },
  }
}

/** 只带 MCP 要用的请求头，登录凭证和 cookie 不传给上游。 */
const forwarded = (headers: IncomingHttpHeaders) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => name === 'accept' || name === 'content-type' || name.startsWith('mcp-'))) as Record<
    string,
    string
  >

/** 请求和回应原样转发。target 每次请求现取，库里改了地址不用重启。 */
export function relayBackend(name: string, target: () => { url: string; timeoutMs: number }): McpBackend {
  return {
    bodyMax: 2 * 1024 * 1024,
    personal: true,
    async handle({ message: { id, method }, body, headers, signal, fail }) {
      /** 上游没给出回应时替它答一句。原因只写错误码，内网地址不外传。 */
      const explain = (error: unknown) => {
        const { name: kind, code, cause } = (error ?? {}) as Loose
        const timedOut = kind === 'TimeoutError'
        fail(signal.aborted ? 'interrupted' : timedOut ? 'timeout' : 'unreachable')
        process.stderr.write(`[mcp-public] ${name}: ${reasonOf(error)}${cause ? ` (${reasonOf(cause)})` : ''}\n`)
        const detail = cause?.code ?? (typeof code === 'string' ? code : undefined)
        const text = signal.aborted
          ? reasonOf(signal.reason)
          : timedOut
            ? `${name} 没有在时限内回应，操作可能已经执行，先查一下再决定要不要重试。`
            : `${name} 暂时连不上${detail ? `（${detail}）` : ''}，稍后再试。`
        return method === 'tools/call'
          ? { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } }
          : { jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: text } }
      }
      let upstream: Response
      try {
        const { url, timeoutMs } = target()
        upstream = await fetchOutbound(url, { method: 'POST', headers: forwarded(headers), body, timeoutMs, signal })
      } catch (error) {
        return json(id === undefined ? 502 : 200, explain(error))
      }
      const type = upstream.headers.get('content-type') ?? ''
      const session = upstream.headers.get('mcp-session-id')
      const streamed = type.includes('text/event-stream')
      async function* content(): AsyncGenerator<Chunk> {
        try {
          if (upstream.body) yield* upstream.body
        } catch (error) {
          const reply = explain(error)
          // 事件流可以接着补一条；别的格式已经发出去一半，只能断开。
          if (!streamed) throw error
          yield `\n\n${event(reply)}`
        }
      }
      return {
        status: upstream.status,
        headers: { ...(streamed ? EVENT_STREAM : {}), ...(type ? { 'content-type': type } : {}), ...(session ? { 'mcp-session-id': session } : {}) },
        body: content(),
      }
    },
  }
}
