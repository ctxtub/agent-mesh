import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentConfig } from './manifest.ts'
import { jsonMcpConfig, nativeCommand } from './native-mcp.ts'

/** 守护 PATH 不含宿主 CLI 时，使用显式的 MCP 维护命令。 */
export function claudeMcpConfig(agent: AgentConfig = {}) {
  const command = agent.mcpCommand ?? 'claude'
  const run = nativeCommand(command, { cwd: homedir() })
  const home = process.env.CLAUDE_CONFIG_DIR || homedir()
  return jsonMcpConfig(
    join(home, '.claude.json'),
    command,
    (name, { transport, timeoutSeconds, ...entry }) =>
      run('add-json', '-s', 'user', name, JSON.stringify({ type: transport, ...entry, ...(timeoutSeconds ? { timeout: timeoutSeconds * 1000 } : {}) })),
    (name) => run('remove', '-s', 'user', name),
  )
}
