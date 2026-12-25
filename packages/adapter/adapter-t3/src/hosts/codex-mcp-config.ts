import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type { AgentConfig } from '@agent-mesh/adapter-kit'
import { nativeCommand, normalizeEntry, transports } from '@agent-mesh/adapter-kit/native-mcp'
import type { McpConfig } from '@agent-mesh/contracts/mcp-config'
import { ensure } from '@agent-mesh/kernel/errors'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'

const WRITE_TIMEOUT_MS = 10_000

type Reply = { id?: number; method?: string; error?: { message?: string }; result?: { status?: string } }

/** 先握手再写一个键，收到确认才算写成。 */
async function writeValue(server: ChildProcessByStdio<Writable, Readable, null>, keyPath: string, value: unknown) {
  const send = (message: object) => server.stdin.write(`${JSON.stringify(message)}\n`)
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-mesh', version: PRODUCT_VERSION } } })
  for await (const line of createInterface({ input: server.stdout })) {
    const reply = JSON.parse(line) as Reply
    if (reply.method || !reply.id) continue
    if (reply.error) throw new Error(reply.error.message || 'Codex configuration request failed')
    if (reply.id === 1) {
      send({ method: 'initialized' })
      send({ id: 2, method: 'config/value/write', params: { keyPath, value, mergeStrategy: 'replace' } })
    } else {
      ensure(reply.result?.status === 'ok', 'Codex configuration write was not confirmed')
      return
    }
  }
  throw new Error('Codex exited before confirming the configuration write')
}

/** HTTP 条目经 app-server 写：`codex mcp add --url` 会当场发起网页授权，在守护里没有人能点同意。 */
async function writeHttpServer(command: string, name: string, url: string) {
  ensure(/^[\w-]+$/.test(name), 'Invalid Codex MCP server name')
  const server = spawn(command, ['app-server', '--listen', 'stdio://'], {
    cwd: homedir(),
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    killSignal: 'SIGKILL',
  })
  // 进程先退出时写入会报 EPIPE，真正的原因由 error 事件或读不到回复给出。
  server.stdin.on('error', () => {})
  const failed = once(server, 'error').then(([error]) => Promise.reject(error))
  try {
    await Promise.race([writeValue(server, `mcp_servers.${name}`, { url }), failed])
  } finally {
    server.stdin.end()
    server.kill()
    if (server.pid && server.exitCode === null && server.signalCode === null) await once(server, 'exit').catch(() => {})
  }
}

/** 配置由 Codex 自己的命令读写，不直接改它的 TOML。 */
export function codexMcpConfig(agent: AgentConfig): McpConfig {
  const command = agent.mcpCommand ?? 'codex'
  const run = nativeCommand(command, { cwd: homedir() })
  return {
    transports,
    command,
    async list() {
      const rows = JSON.parse(await run('list', '--json')) as { name: string; [key: string]: any }[]
      return new Map(
        rows.map(({ name, transport, auth_status: _auth, disabled_reason: _reason, enabled, ...rest }) => [
          name,
          normalizeEntry({ ...transport, ...rest, ...(enabled === false ? { enabled } : {}) }),
        ]),
      )
    },
    async apply(name, entry) {
      if (entry.transport === 'http') await writeHttpServer(command, name, entry.url)
      else await run('add', name, '--', entry.command, ...entry.args)
    },
    async remove(name) {
      await run('remove', name)
    },
  }
}

export function codexHome(env = process.env) {
  return resolve(env.CODEX_HOME?.trim() || join(homedir(), '.codex'))
}
