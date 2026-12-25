export const PROTOCOL_VERSION = '2025-06-18'
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
type Message = { jsonrpc: '2.0'; method: string; id?: number; params?: object }
export type Reply = { id: number; result?: unknown; error?: unknown }
export type Exchange = (message: Message) => Promise<Reply | undefined>

export function matchingReply(line: string, id: number | undefined): Reply | undefined {
  if (id === undefined) return undefined
  let value: Reply
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  return value?.id === id ? value : undefined
}

export type Request = (method: string, params?: object) => Promise<unknown>
export async function initialize(version: string, exchange: Exchange) {
  let id = 0
  const request = async (method: string, params?: object) => {
    const reply = await exchange({ jsonrpc: '2.0', id: ++id, method, params })
    if (!reply) throw new Error(`Missing JSON-RPC response for ${method}`)
    if (reply.error !== undefined) throw new Error(JSON.stringify(reply.error))
    return reply.result
  }
  await request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'agent-mesh', version },
  })
  await exchange({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return request
}
async function httpReply(response: Response, id: number | undefined): Promise<Reply | undefined> {
  const reader = response.body?.getReader()
  if (!reader) {
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trimEnd())
    return undefined
  }
  const decoder = new TextDecoder()
  const sse = response.headers.get('content-type')?.includes('text/event-stream')
  let bytes = 0
  let text = ''
  try {
    if (!response.ok) {
      while (bytes < 512) {
        const { done, value } = await reader.read()
        if (done) break
        const part = value.subarray(0, 512 - bytes)
        bytes += part.length
        text += decoder.decode(part, { stream: true })
      }
      const status = `HTTP ${response.status} ${response.statusText}`.trimEnd()
      const body = text + decoder.decode()
      throw new Error(body ? `${status}: ${body}` : status)
    }
    if (id === undefined) return undefined
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('MCP HTTP response exceeds 2 MB')
      text += decoder.decode(value, { stream: true })
      if (!sse) continue
      for (;;) {
        const boundary = /(?:\r?\n){2}/.exec(text)
        if (!boundary) break
        const data = text
          .slice(0, boundary.index)
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n')
        text = text.slice(boundary.index + boundary[0].length)
        const reply = matchingReply(data, id)
        if (reply) return reply
      }
    }
    return matchingReply(text + decoder.decode(), id)
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export async function httpSession<T>(url: string, version: string, signal: AbortSignal, run: (request: Request) => Promise<T>) {
  const headers = new Headers({ accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
  try {
    const request = await initialize(version, async (message) => {
      const response = await fetch(url, { method: 'POST', redirect: 'error', headers, body: JSON.stringify(message), signal })
      const session = response.headers.get('mcp-session-id')
      if (session) headers.set('mcp-session-id', session)
      const reply = await httpReply(response, message.id)
      if (message.method === 'initialize') {
        const negotiated = (reply?.result as { protocolVersion?: string } | undefined)?.protocolVersion
        headers.set('mcp-protocol-version', negotiated ?? PROTOCOL_VERSION)
      }
      return reply
    })
    return await run(request)
  } finally {
    if (headers.has('mcp-session-id')) {
      try {
        const response = await fetch(url, { method: 'DELETE', redirect: 'error', headers, signal: AbortSignal.timeout(1000) })
        void response.body?.cancel().catch(() => {})
      } catch {}
    }
  }
}
