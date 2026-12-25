import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { parseEnv } from 'node:util'
import { ensure, MeshError, object, reasonOf } from '@agent-mesh/kernel/errors'
import { defaultNodeDir, readNodeDefinition, readNodeEnv, validName } from './package.ts'
import { expandStdio } from './stdio-env.ts'

type Loose = Record<string, any>

export async function runMcp(nameArg: unknown, nodeDir = defaultNodeDir()): Promise<number> {
  const name = validName(nameArg)
  ensure(typeof nodeDir === 'string' && isAbsolute(nodeDir), 'mcp-run requires an absolute --node-dir')
  const definition = readNodeDefinition(nodeDir, name)
  ensure(definition.transport === 'stdio', 'mcp-run requires a stdio MCP')
  if (definition.transport !== 'stdio') return 1
  const { args, env } = expandStdio(definition, parseEnv(readNodeEnv(nodeDir, name)))
  const child = spawn(definition.command, args, { env, stdio: ['pipe', 'inherit', 'inherit'] })
  let escalation: NodeJS.Timeout | undefined
  const stop = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (escalation || child.exitCode !== null || child.signalCode !== null) return
    child.kill(signal)
    escalation = setTimeout(() => child.kill('SIGKILL'), 1500)
    escalation.unref()
  }
  const onEnd = () => stop()
  const onInt = () => stop('SIGINT')
  const onTerm = () => stop()
  const onHup = () => stop('SIGHUP')
  process.stdin.once('end', onEnd)
  process.stdin.once('close', onEnd)
  process.stdin.once('error', onEnd)
  process.once('SIGINT', onInt)
  process.once('SIGTERM', onTerm)
  process.once('SIGHUP', onHup)
  child.stdin.on('error', () => process.stdin.unpipe(child.stdin))
  process.stdin.pipe(child.stdin)
  if (process.stdin.readableEnded || process.stdin.destroyed) stop()
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => resolve(code ?? (escalation ? 0 : 1)))
    })
  } finally {
    clearTimeout(escalation)
    process.stdin.unpipe(child.stdin)
    process.stdin.pause()
    process.stdin.off('end', onEnd).off('close', onEnd).off('error', onEnd)
    process.off('SIGINT', onInt).off('SIGTERM', onTerm).off('SIGHUP', onHup)
  }
}

/** 节点副本里不用认证的 HTTP MCP：地址和单次请求的时限。公网入口每次请求现读。 */
export function readHttpTarget(nameArg: unknown, nodeDir = defaultNodeDir()): { url: string; timeoutMs: number } {
  const definition = readNodeDefinition(nodeDir, validName(nameArg))
  if (definition.transport !== 'http' || definition.auth !== 'none') throw new MeshError(-32602, `${definition.name} is not an HTTP MCP without authentication`)
  return { url: definition.url, timeoutMs: (definition.timeoutSeconds ?? 60) * 1000 }
}

export type RelayCall = (
  args: {
    name: string
    message: unknown
    session?: string
    protocolVersion?: string
  },
  signal?: AbortSignal,
) => Promise<{ messages?: unknown[]; session?: string }>

const MAX_LINE = 1024 * 1024

/**
 * 认证类 http MCP 的宿主侧入口：stdin/stdout 按行收发 JSON-RPC，每条消息经守护的
 * mcp.relay 交给主节点转发；宿主进程里不出现任何上游令牌。
 * initialize 完成前其余消息排队，拿到会话号后并发转发。宿主取消的请求立即中断，不再回复。
 */
export async function runMcpRelay(
  nameArg: unknown,
  call: RelayCall,
  io: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<number> {
  const name = validName(nameArg)
  const input = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  let session: string | undefined
  let protocolVersion: string | undefined
  let ready: Promise<void> | undefined
  const pending = new Set<Promise<void>>()
  /** 还没回复的请求，键是请求 id。 */
  const requests = new Map<unknown, AbortController>()
  const write = (message: unknown) => {
    output.write(`${JSON.stringify(message)}\n`)
  }
  const forward = async (message: Loose, request?: AbortController) => {
    try {
      request?.signal.throwIfAborted()
      const result = await call({ name, message, ...(session ? { session } : {}), ...(protocolVersion ? { protocolVersion } : {}) }, request?.signal)
      if (request?.signal.aborted) return
      if (result?.session) session = result.session
      for (const item of result?.messages ?? []) {
        const reply = item as Loose
        if (message.method === 'initialize' && reply?.id === message.id) protocolVersion = reply?.result?.protocolVersion ?? protocolVersion
        write(item)
      }
    } catch (error) {
      if (request && !request.signal.aborted) write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: reasonOf(error) } })
    } finally {
      if (request && requests.get(message.id) === request) requests.delete(message.id)
    }
  }
  const handle = (line: string) => {
    if (!line.trim()) return
    let message: Loose
    try {
      message = JSON.parse(line)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    if (message?.method === 'notifications/cancelled') {
      requests.get(message.params?.requestId)?.abort()
      // 旧协议里断开不算取消，还要把通知发给上游；新协议以断开为准，没有这条通知。
      if (!protocolVersion) return
    }
    const request = object(message) && 'method' in message && message.id !== undefined ? new AbortController() : undefined
    if (request) requests.set(message.id, request)
    let task: Promise<void>
    if (message?.method === 'initialize') task = ready = forward(message, request)
    else {
      const gate = ready
      task = gate ? gate.then(() => forward(message, request)) : forward(message, request)
    }
    pending.add(task)
    task.finally(() => pending.delete(task))
  }
  let buffer = ''
  await new Promise<void>((resolve) => {
    input.setEncoding?.('utf8')
    input.on('data', (chunk: string | Buffer) => {
      buffer += chunk.toString()
      if (buffer.length > MAX_LINE && !buffer.includes('\n')) {
        write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } })
        buffer = ''
        return
      }
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
      }
    })
    input.once('end', () => resolve())
    input.once('close', () => resolve())
    input.once('error', () => resolve())
  })
  if (buffer.trim()) handle(buffer)
  while (pending.size) await Promise.allSettled([...pending])
  return 0
}
