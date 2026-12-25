/** 与本机守护的连接：读凭据、发命令，以及宿主 MCP 桥。 */
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { deviceRoot } from '@agent-mesh/infra/config'
import { connect, type RpcPeer } from '@agent-mesh/infra/ipc'
import { sleep } from '@agent-mesh/kernel/crypto'
import { ensure } from '@agent-mesh/kernel/errors'
import { serveMcp } from '@agent-mesh/transport-mcp'
import type { Flags } from './args.ts'

/** 外投的长正文分段逐条发送，命令要等到发完。 */
export const NOTIFY_TIMEOUT_MS = 155_000

export function credentials(flags: Flags = {}) {
  const file = flags['admin-file'] ?? flags['host-file'] ?? (process.env.AGENT_MESH_HOST_FILE || undefined)
  ensure(file && isAbsolute(file), 'Agent Mesh identity is not configured; set AGENT_MESH_HOST_FILE or pass --host-file / --admin-file')
  const stat = lstatSync(file)
  ensure(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Credential file must be a private regular file')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  return {
    socket: flags.socket ?? (data.socket || process.env.MESH_SOCKET || join(deviceRoot(), 'control.sock')),
    auth: {
      role: flags['admin-file'] ? 'operator' : 'host',
      ...(flags['admin-file'] ? {} : { id: data.connectorId }),
      token: data.token,
    },
    agentId: data.agentId,
    credentialFile: resolve(file),
    connectorId: data.connectorId,
  }
}

export type Credentials = ReturnType<typeof credentials>

type CommandPeer = { request(method: string, params: Record<string, unknown>, timeoutMs?: number | null, signal?: AbortSignal): Promise<unknown> }
export type Command = (method: string, args?: Flags, timeoutMs?: number, signal?: AbortSignal) => Promise<any>

function executionContext(env: NodeJS.ProcessEnv = process.env): Flags {
  const executionId = env.AGENT_MESH_EXECUTION_ID
  const epoch = env.AGENT_MESH_EXECUTION_EPOCH?.trim()
  if (!executionId || !epoch || !Number.isSafeInteger(Number(epoch))) return {}
  return { executionId, epoch: Number(epoch) }
}

/** 宿主身份的命令带上本次执行，由守护核对。 */
export function createBridgeCommand(getPeer: () => Promise<CommandPeer> | CommandPeer, auth: { role: string; agentId?: string }): Command {
  return async (method, args = {}, timeoutMs = 70000, signal) => {
    const peer = await getPeer()
    const budget = method === 'notify.send' ? Math.max(timeoutMs, NOTIFY_TIMEOUT_MS) : timeoutMs
    if (auth.role !== 'host') return peer.request('command', { method, args }, budget, signal)
    return peer.request('host.command', { agentId: auth.agentId, ...executionContext(), method, args }, budget, signal)
  }
}

/**
 * 以宿主身份连守护，MCP 的两个入口共用。守护重启后旧连接永久失效，只有新的调用会重连；
 * 已经发出、因断线失败的请求原样报错，避免重复派发。
 */
export function hostConnection(flags: Flags, label: string) {
  const identity = credentials(flags)
  ensure(identity.auth.role !== 'operator', 'MCP requires a host connection, not operator credentials')
  let current: RpcPeer | undefined
  let opening: Promise<RpcPeer> | undefined
  const open = async (): Promise<RpcPeer> => {
    if (current) process.stderr.write(`[agent-mesh ${label}] ${new Date().toISOString()} ipc peer lost; reconnecting\n`)
    for (let attempt = 0, backoff = 200; ; attempt++, backoff = Math.min(backoff * 2, 800)) {
      try {
        const fresh = credentials(flags)
        ensure(fresh.agentId === identity.agentId && fresh.connectorId === identity.connectorId, 'MCP host identity changed')
        current = await connect(fresh.socket, fresh.auth)
        return current
      } catch (error) {
        if (attempt >= 2) throw error
        await sleep(backoff)
      }
    }
  }
  const peer = async (): Promise<RpcPeer> => {
    if (current && !current.closed) return current
    opening ??= open().finally(() => {
      opening = undefined
    })
    return opening
  }
  return { peer, command: createBridgeCommand(peer, { role: identity.auth.role, agentId: identity.agentId }), close: () => current?.close() }
}

/** 宿主的 MCP 桥。一启动就连守护，连不上直接退出，由宿主报出来。 */
export async function serveHostMcp(flags: Flags): Promise<number> {
  const host = hostConnection(flags, 'mcp')
  try {
    await host.peer()
    await serveMcp(host.command)
  } finally {
    host.close()
  }
  return 0
}
