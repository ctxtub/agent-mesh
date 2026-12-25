import { join } from 'node:path'
import type { AgentConfig, PluginManifest } from '@agent-mesh/adapter-kit'
import { distributionEnv as callerEnv, distributionHost as callerHost } from '@agent-mesh/adapter-kit/caller-distribution'
import { checkMcpCommand } from '@agent-mesh/adapter-kit/native-mcp'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import { codexHome, codexMcpConfig } from './hosts/codex-mcp-config.ts'
import { dshAcpMcpConfig, dshSettingsFile } from './hosts/dsh-bundle.ts'

export const distributionEnv = [
  ...callerEnv,
  { name: 'CODEX_HOME', description: 'Codex 用户级配置目录' },
  { name: 'DSH_HOME', description: 'DSH 用户级配置目录' },
]

const nativeHosts: Record<string, Pick<PluginManifest, 'configure' | 'mcpConfig' | 'settingsFile'>> = {
  codex: {
    configure: checkMcpCommand,
    mcpConfig: codexMcpConfig,
    settingsFile: (_agent, env) => join(codexHome(env), 'AGENTS.md'),
  },
  dsh: {
    // DSH 经 T3 ACP 接单：MCP 分发由守护直接写每 Agent 的 DSH bundle，不经宿主 CLI。
    configure(agent) {
      ensure(agent.mcpCommand === undefined, 'mcpCommand is not used by the dsh host')
    },
    mcpConfig: dshAcpMcpConfig,
    settingsFile: (_agent, env) => dshSettingsFile(env),
  },
  // 其他经 ACP 接进 T3 的宿主：只接单。它把 MCP 和说明文件放在哪里无从得知，所以不分发。
  acp: {
    configure(agent) {
      ensure(agent.mcpCommand === undefined, 'mcpCommand is not used by the acp host')
    },
    mcpConfig() {
      throw new MeshError(-32602, 'The acp host cannot be an mcp.targets agent: add agent_mesh in the host itself')
    },
    settingsFile: () => undefined,
  },
}

export function distributionHost(agent: AgentConfig) {
  return Object.hasOwn(nativeHosts, agent.host) ? nativeHosts[agent.host] : callerHost(agent)
}
