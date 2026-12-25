import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ensure } from '@agent-mesh/kernel/errors'
import { antigravityMcpConfig, antigravityModelCatalog, configureAntigravity } from './antigravity-distribution.ts'
import { claudeMcpConfig } from './claude-distribution.ts'
import type { AgentConfig, PluginManifest } from './manifest.ts'
import { checkMcpCommand } from './native-mcp.ts'

export const distributionEnv = [{ name: 'CLAUDE_CONFIG_DIR', description: 'Claude Code 用户级配置目录' }]

/** 编号 mcp 是从 claude.ai 接入的身份。 */
export const hostNames = { 'claude-code': 'Claude Code', claude: 'Claude Code', antigravity: 'Antigravity', mcp: 'claude.ai' }

const hosts: Record<string, Pick<PluginManifest, 'configure' | 'mcpConfig' | 'settingsFile' | 'observeModels'>> = {
  'claude-code': {
    configure: checkMcpCommand,
    mcpConfig: claudeMcpConfig,
    settingsFile: (_agent, env = process.env) => resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'CLAUDE.md'),
  },
  antigravity: {
    configure(agent) {
      ensure(agent.mcpCommand === undefined, 'mcpCommand requires claude-code host')
      configureAntigravity(agent)
    },
    observeModels: antigravityModelCatalog,
    mcpConfig: antigravityMcpConfig,
    settingsFile: (agent) => join(agent.profile, 'AGENTS.md'),
  },
}

export function distributionHost(agent: AgentConfig) {
  return typeof agent.host === 'string' && Object.hasOwn(hosts, agent.host) ? hosts[agent.host] : undefined
}
