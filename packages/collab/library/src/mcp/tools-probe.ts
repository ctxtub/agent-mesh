import { type ChildProcess, spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { reasonOf } from '@agent-mesh/kernel/errors'
import { type Exchange, httpSession, initialize, MAX_RESPONSE_BYTES, matchingReply, PROTOCOL_VERSION, type Reply, type Request } from './http-session.ts'
import type { Definition } from './package.ts'
import { baseEnv, expandStdio } from './stdio-env.ts'

const MAX_TOOLS_BYTES = 256 * 1024
const MAX_PAGES = 20

type Tool = { name: string; title?: string; description?: string; inputSchema?: unknown }
async function listTools(version: string, exchange: Exchange): Promise<Tool[]> {
  return readTools(await initialize(version, exchange))
}

async function readTools(request: Request): Promise<Tool[]> {
  const tools: Tool[] = []
  let cursor: string | undefined
  let bytes = 2
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = (await request('tools/list', cursor === undefined ? undefined : { cursor })) as { tools?: Tool[]; nextCursor?: string } | undefined
    if (!Array.isArray(result?.tools)) throw new Error('Invalid tools/list result')
    for (const { name, title, description, inputSchema } of result.tools) {
      if (typeof name !== 'string') throw new Error('Invalid tools/list tool name')
      const tool = {
        name,
        ...(typeof title === 'string' ? { title } : {}),
        ...(typeof description === 'string' ? { description } : {}),
        ...(inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema) ? { inputSchema } : {}),
      }
      bytes += Buffer.byteLength(JSON.stringify(tool)) + Number(tools.length > 0)
      if (bytes > MAX_TOOLS_BYTES) throw new Error('Tool list exceeds 256 KB')
      tools.push(tool)
    }
    cursor = result.nextCursor
    if (cursor === undefined) return tools
    if (typeof cursor !== 'string') throw new Error('Invalid tools/list nextCursor')
  }
  throw new Error('Tool list exceeds 20 pages')
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (!child.pid) return false
  try {
    if (process.platform === 'win32') return child.kill(signal)
    process.kill(-child.pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

async function stopGroup(child: ChildProcess, exited: Promise<void>, escalateMs: number) {
  if (!signalGroup(child, 'SIGTERM')) return
  const escalation = new AbortController()
  try {
    await Promise.race([
      exited.then(() => (signalGroup(child, 0) ? new Promise<void>(() => {}) : undefined)),
      delay(escalateMs, undefined, { signal: escalation.signal }).then(async () => {
        signalGroup(child, 'SIGKILL')
        await exited
      }),
    ])
  } finally {
    escalation.abort()
  }
}

async function probeStdio(
  definition: Extract<Definition, { transport: 'stdio' }>,
  values: ReturnType<typeof parseEnv>,
  version: string,
  signal: AbortSignal,
  escalateMs: number,
) {
  const { args, env } = expandStdio(definition, values, baseEnv())
  signal.throwIfAborted()
  const child = spawn(definition.command, args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  let failure: Error | undefined
  let pending: { id: number; resolve: (reply: Reply) => void; reject: (error: Error) => void } | undefined
  const fail = (error: Error) => {
    failure ??= error
    pending?.reject(failure)
  }
  let stderr = Buffer.alloc(0)
  child.stderr.on('data', (buf: Buffer) => {
    stderr = Buffer.concat([stderr, buf.subarray(-2048)]).subarray(-2048)
  })
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.once('close', (code, bySignal) => fail(new Error(`MCP process exited (${bySignal ?? code})`)))
  let bytes = 0
  child.stdout.on('data', (buf: Buffer) => {
    bytes += buf.length
    if (bytes > MAX_RESPONSE_BYTES) fail(new Error('MCP stdout exceeds 2 MB'))
  })
  lines.on('error', fail)
  lines.on('line', (line) => {
    const reply = matchingReply(line, pending?.id)
    if (reply) pending?.resolve(reply)
  })
  const aborted = addAbortListener(signal, () => fail(signal.reason))
  try {
    try {
      const tools = await listTools(version, async (message) => {
        if (failure) throw failure
        signal.throwIfAborted()
        const frame = `${JSON.stringify(message)}\n`
        if (message.id === undefined) {
          child.stdin.write(frame)
          return undefined
        }
        return new Promise<Reply>((resolve, reject) => {
          pending = { id: message.id!, resolve, reject }
          child.stdin.write(frame)
        }).finally(() => {
          pending = undefined
        })
      })
      signal.throwIfAborted()
      return tools
    } finally {
      aborted[Symbol.dispose]()
      lines.close()
      await stopGroup(child, exited, escalateMs)
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
  } catch (error) {
    const output = stderr.toString('utf8')
    throw new Error(output ? `${reasonOf(error)}\n${output}` : reasonOf(error))
  }
}

function redactSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    for (const secret of secrets) value = (value as string).replaceAll(secret, '[REDACTED]')
    return value
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactSecrets(key, secrets), redactSecrets(item, secrets)]))
  }
  return value
}

export type RelayExchange = (message: unknown, session?: string, protocolVersion?: string) => Promise<{ messages: unknown[]; session?: string }>

/** 认证类 MCP 的工具清单：在主节点经同一条认证转发路径探测。 */
export async function probeRelayed(
  relay: RelayExchange,
  { version, signal: parent, timeoutMs = 30000 }: { version: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<ToolsProbeResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`MCP tools probe timed out after ${timeoutMs} ms`)), timeoutMs)
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  let session: string | undefined
  let protocolVersion: string | undefined
  try {
    const tools = await listTools(version, async (message) => {
      signal.throwIfAborted()
      const result = await relay(message, session, protocolVersion)
      session = result.session ?? session
      const reply = result.messages.find((item) => (item as Reply | undefined)?.id === message.id) as Reply | undefined
      if (message.method === 'initialize') {
        protocolVersion = (reply?.result as { protocolVersion?: string } | undefined)?.protocolVersion ?? PROTOCOL_VERSION
      }
      return message.id === undefined ? undefined : reply
    })
    if (Buffer.byteLength(JSON.stringify(tools)) > MAX_TOOLS_BYTES) throw new Error('Tool list exceeds 256 KB')
    return { tools }
  } catch (error) {
    return { error: reasonOf(error) }
  } finally {
    clearTimeout(timer)
  }
}

export type ToolsProbeResult = { tools: Tool[]; error?: never } | { error: string; tools?: never }

export async function probeTools(
  definition: Definition,
  secretText: string,
  {
    version,
    signal: parent,
    timeoutMs = 30000,
    escalateMs = 1500,
  }: { version: string; signal?: AbortSignal; timeoutMs?: number /** SIGTERM 后升级到 SIGKILL 的等待；缺省 1.5 秒，测试注入小值。 */; escalateMs?: number },
): Promise<ToolsProbeResult> {
  const values = parseEnv(secretText)
  const secrets = [...new Set(Object.values(values).filter((value): value is string => typeof value === 'string' && value.length > 0))].sort(
    (a, b) => b.length - a.length,
  )
  // JSON-RPC 错误里的字符串可能带 JSON 转义，匹配两种形态。
  const variants = [...new Set(secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]))].sort((a, b) => b.length - a.length)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`MCP tools probe timed out after ${timeoutMs} ms`)), timeoutMs)
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  try {
    signal.throwIfAborted()
    const tools =
      definition.transport === 'stdio'
        ? await probeStdio(definition, values, version, signal, escalateMs)
        : await httpSession(definition.url, version, signal, readTools)
    // 保留工具条目字段名，仅对 MCP 返回的内容脱敏。
    const safe = tools.map((tool) => Object.fromEntries(Object.entries(tool).map(([key, value]) => [key, redactSecrets(value, variants)])) as Tool)
    if (Buffer.byteLength(JSON.stringify(safe)) > MAX_TOOLS_BYTES) throw new Error('Tool list exceeds 256 KB')
    return { tools: safe }
  } catch (error) {
    return { error: redactSecrets(reasonOf(error), variants) as string }
  } finally {
    clearTimeout(timer)
  }
}
