/** 不连守护就能执行的子命令：启动守护、控制台、配置检查、本机安装，以及宿主和 sshd 调用的入口。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { type MeshConfig, mcpPublic } from '@agent-mesh/infra/config'
import { envFileFor, loadEnvFile } from '@agent-mesh/infra/env-file'
import { connect, type RpcPeer } from '@agent-mesh/infra/ipc'
import { SKILLS_ROOT } from '@agent-mesh/infra/paths'
import { ensure, integer } from '@agent-mesh/kernel/errors'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import type { Flags } from './args.ts'
import { createBridgeCommand, credentials, hostConnection } from './session.ts'

type Out = (line: string) => void

const WEB_SHUTDOWN_MS = 5000
const PUBLIC_MCP_SHUTDOWN_MS = 10_000
const readConfig = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

/** 监听 SIGINT/SIGTERM 并执行优雅关闭；仅当 timeoutMs 为正数时启用超时强制退出兜底。 */
export function waitForShutdown(label: string, close: () => Promise<void>, timeoutMs: number | null = null): Promise<void> {
  return new Promise<void>((resolve) => {
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      const fallback =
        timeoutMs !== null && timeoutMs > 0
          ? setTimeout(() => {
              process.stderr.write(`[agent-mesh ${label}] ${new Date().toISOString()} shutdown timed out after ${timeoutMs}ms; forcing exit\n`)
              process.exit(0)
            }, timeoutMs)
          : null
      fallback?.unref?.()
      void Promise.resolve()
        .then(() => close())
        .catch((error) => {
          process.stderr.write(`[agent-mesh ${label}] ${new Date().toISOString()} shutdown error: ${(error as Error)?.message ?? String(error)}\n`)
        })
        .finally(() => {
          if (fallback !== null) clearTimeout(fallback)
          resolve()
        })
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
}

export async function start(config: string, out: Out): Promise<number> {
  loadEnvFile(envFileFor(config))
  const { MeshNode } = await import('./daemon.ts')
  const node = await new MeshNode(readConfig(config), { configPath: resolve(config) }).start()
  out(JSON.stringify({ ready: true, nodeId: node.config.nodeId, socket: node.socket, url: node.http.url }))
  await waitForShutdown('start', () => node.close())
  return 0
}

export async function checkConfig(config: string, out: Out): Promise<number> {
  const { checkConfigFile } = await import('./daemon.ts')
  const report = checkConfigFile(resolve(config))
  out(JSON.stringify(report))
  return report.ok ? 0 : 1
}

export async function web(f: Flags, out: Out): Promise<number> {
  loadEnvFile(envFileFor(f.config))
  const { MeshNode } = await import('./daemon.ts')
  const port = integer(f.port === undefined ? undefined : Number(f.port), 9910, 0, 65535)
  // 只借装配根校验配置，不启动。
  const { config } = new MeshNode(readConfig(f.config))
  // 公网入口的地址、证书与访问名单全部取自 console.public。
  const publicEntry = f.public === true ? config.console?.public : undefined
  ensure(f.public !== true || publicEntry, 'web --public requires console.public in the configuration')
  ensure(f.public !== true || f.port === undefined, 'web --public takes its port from console.public.listen; do not pass --port')
  const { serveWebConsole } = await import('@agent-mesh/web')
  const observer = await serveWebConsole({ config: config as MeshConfig, port, ...(publicEntry ? { publicEntry } : {}) })
  out(JSON.stringify({ ready: true, url: observer.url, socket: observer.socket, ...(publicEntry ? { public: true } : {}) }))
  await waitForShutdown('web', () => observer.close(), WEB_SHUTDOWN_MS)
  return 0
}

/** 宿主启动 MCP 的入口。带宿主身份时经 mcp.relay 由主节点带凭据转发。 */
export async function mcpRun(name: string, f: Flags): Promise<number> {
  const { runMcp, runMcpRelay } = await import('@agent-mesh/library/runner')
  if (f['host-file'] === undefined) return runMcp(name, f['node-dir'])
  ensure(!f['admin-file'], 'mcp-run relay requires a host identity, not operator credentials')
  const id = credentials(f)
  let peer: RpcPeer | undefined
  const command = createBridgeCommand(
    async () => {
      if (!peer || peer.closed) peer = await connect(id.socket, id.auth)
      return peer
    },
    { role: id.auth.role, agentId: id.agentId },
  )
  try {
    return await runMcpRelay(name, (args, signal) => command('mcp.relay', args, 140_000, signal))
  } finally {
    peer?.close()
  }
}

/** MCP 的公网入口，一个进程服务一个。只读 mesh.json 里自己那一段，不加载守护。 */
export async function servePublic(name: string, f: Flags, out: Out): Promise<number> {
  const { mcp } = readConfig(f.config)
  const entries = mcpPublic(mcp?.public ?? {})
  ensure(Object.hasOwn(entries, name), `mcp.public.${name} is not configured`)
  const entry = entries[name]
  const { meshBackend, relayBackend, servePublicMcp } = await import('@agent-mesh/transport-mcp')
  const { readHttpTarget } = await import('@agent-mesh/library/runner')
  // 有请求才连守护，守护没起来也不退出。
  const host = entry.hostFile ? hostConnection({ 'host-file': entry.hostFile, socket: f.socket }, 'mcp-public') : undefined
  const server = await servePublicMcp({ entry, backend: host ? meshBackend(host.command) : relayBackend(name, () => readHttpTarget(name, mcp.nodeDir)) })
  out(JSON.stringify({ ready: true, name, url: entry.url, listen: entry.listen }))
  await waitForShutdown('mcp-public', () => server.close(), PUBLIC_MCP_SHUTDOWN_MS)
  host?.close()
  return 0
}

/** 目标机 sshd 的 ForceCommand 入口：不连守护、不需要凭据。 */
export async function shellGate(f: Flags): Promise<number> {
  ensure(typeof f['state-dir'] === 'string' && isAbsolute(f['state-dir']), 'shell-gate requires --state-dir DIR')
  const { runShellGate } = await import('@agent-mesh/shell/gate')
  return runShellGate({ stateDir: f['state-dir'], session: f.session })
}

export function installSkill(directory: string | undefined, out: Out): number {
  ensure(isAbsolute(directory ?? ''), 'Skill directory must be absolute')
  const dir = join(directory as string, 'agent-mesh')
  const target = join(dir, 'SKILL.md')
  mkdirSync(dir, { recursive: true })
  const text = readFileSync(join(SKILLS_ROOT, 'agent-mesh', 'SKILL.md'), 'utf8')
  ensure(!existsSync(target) || readFileSync(target, 'utf8') === text, 'Different Skill already installed; remove it explicitly before upgrade')
  if (!existsSync(target)) writeFileSync(target, text, { flag: 'wx' })
  out(JSON.stringify({ installed: target, version: PRODUCT_VERSION }))
  return 0
}
