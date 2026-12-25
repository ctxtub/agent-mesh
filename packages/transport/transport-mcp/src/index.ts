/** MCP 服务端。serveMcp 给本机宿主用，走 stdio，按行分帧；servePublicMcp 给公网入口用，走 HTTP。 */
import { StringDecoder } from 'node:string_decoder'
import { ensure, object } from '@agent-mesh/kernel/errors'
import { type MeshCommand, MeshTools, rpcError } from './tools.ts'

export { type McpBackend, meshBackend, relayBackend } from './backend.ts'
export { servePublicMcp } from './public.ts'

const FRAME_MAX = 1024 * 1024

export async function serveMcp(command: MeshCommand, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  const tools = new MeshTools(command)
  const decoder = new StringDecoder('utf8')
  /** 还没回复的请求，键是请求 id。 */
  const requests = new Map<unknown, AbortController>()
  const calls = new Set<Promise<void>>()
  let phase = 0,
    buffer = ''
  const write = (data: unknown) => output.write(`${JSON.stringify(data)}\n`)
  async function handle(line: string) {
    let r: any
    let request: AbortController | undefined
    try {
      r = JSON.parse(line)
      ensure(object(r) && r.jsonrpc === '2.0' && typeof r.method === 'string', 'Invalid request')
      if (r.method === 'notifications/initialized') {
        ensure(phase === 1, 'Initialize first')
        phase = 2
        return
      }
      if (r.method === 'notifications/cancelled') return requests.get(r.params?.requestId)?.abort()
      if (r.id === undefined) return
      ensure(!requests.has(r.id), 'Duplicate request id')
      request = new AbortController()
      requests.set(r.id, request)
      if (r.method === 'initialize') {
        ensure(phase === 0, 'Already initialized')
        phase = 1
      } else ensure(phase === 2 || r.method === 'ping', 'MCP initialization is not complete')
      const result = await tools.handle(r.method, r.params, request.signal)
      if (!request.signal.aborted) write({ jsonrpc: '2.0', id: r.id, result })
    } catch (error) {
      if (r?.id !== undefined && !request?.signal.aborted) write({ jsonrpc: '2.0', id: r.id, error: rpcError(error) })
    } finally {
      if (request) requests.delete(r.id)
    }
  }
  await new Promise<void>((resolve, reject) => {
    input.on('data', (chunk) => {
      buffer += decoder.write(chunk)
      if (Buffer.byteLength(buffer) > FRAME_MAX) {
        input.destroy()
        reject(new Error('MCP frame exceeds size limit'))
        return
      }
      for (;;) {
        const i = buffer.indexOf('\n')
        if (i < 0) break
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        if (line.trim()) {
          const call = handle(line)
          calls.add(call)
          call.finally(() => calls.delete(call))
        }
      }
    })
    input.once('end', resolve)
    input.once('error', reject)
  })
  await Promise.allSettled([...calls])
}
