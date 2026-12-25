import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type { McpConfig, McpEntry } from '@agent-mesh/contracts/mcp-config'
import { ensure, str } from '@agent-mesh/kernel/errors'
import type { AgentConfig } from './manifest.ts'

export const transports = ['stdio', 'http'] as const
type Loose = Record<string, any>

/** `mcpCommand` 是分发 MCP 时调用的宿主命令：写绝对路径，或 PATH 里能找到的命令名。 */
export function checkMcpCommand(agent: AgentConfig) {
  if (agent.mcpCommand === undefined) return
  const command = str(agent.mcpCommand, 'mcpCommand', 4096)
  ensure(isAbsolute(command) || /^[^/\\\s]+$/.test(command), 'mcpCommand requires an absolute path or command name')
}

export function nativeCommand(command: string, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return async (...args: string[]): Promise<string> => {
    try {
      return (await promisify(execFile)(command, ['mcp', ...args], { ...options, timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 })).stdout
    } catch (error) {
      const { stderr, stdout } = error as { stderr?: string; stdout?: string }
      const output = [stderr?.trim(), stdout?.trim()].filter(Boolean).join('\n')
      if (output) throw new Error(output, { cause: error })
      throw error
    }
  }
}

async function jsonConfig(path: string): Promise<Loose> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/** 保留有语义的额外字段用于漂移检测，去掉宿主自动填充的空字段。 */
export function normalizeEntry(value: Loose): unknown {
  const { type, transport, command, args, url, ...rest } = value
  const extras = Object.fromEntries(
    Object.entries(rest).filter(([, val]) => val !== undefined && val !== null && !(typeof val === 'object' && Object.keys(val).length === 0)),
  )
  const kind = transport ?? type ?? (command ? 'stdio' : undefined)
  if (kind === 'stdio') return { transport: 'stdio', command, args: args ?? [], ...extras }
  if (kind === 'http' || kind === 'streamable_http' || kind === 'streamable-http') return { transport: 'http', url, ...extras }
  return value
}

export function jsonMcpConfig(
  path: string,
  command: string,
  add: (name: string, entry: McpEntry) => Promise<unknown>,
  remove: (name: string) => Promise<unknown>,
): McpConfig {
  const list = async () => new Map(Object.entries((await jsonConfig(path)).mcpServers ?? {}).map(([name, value]) => [name, normalizeEntry(value as Loose)]))
  return {
    transports,
    command,
    list,
    async apply(name, entry) {
      if ((await list()).has(name)) await remove(name)
      await add(name, entry)
    },
    async remove(name) {
      await remove(name)
    },
  }
}
