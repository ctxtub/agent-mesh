import type { PluginManifest } from '@agent-mesh/adapter-kit'
import { distributionEnv, distributionHost, hostNames } from '@agent-mesh/adapter-kit/caller-distribution'
import { claudeMcpConfig } from '@agent-mesh/adapter-kit/claude-distribution'
import { ensure, str } from '@agent-mesh/kernel/errors'

export const manifest: PluginManifest = {
  hostNames,
  env: distributionEnv,
  settingsFile: (agent, env) => distributionHost(agent)?.settingsFile?.(agent, env),
  mcpConfig: (agent) => (distributionHost(agent)?.mcpConfig ?? claudeMcpConfig)(agent),
  observeModels: (agent) => distributionHost(agent)?.observeModels?.(agent),
  connectorRequired: true,
  inbound: false,
  quota: {
    support: 'unsupported',
    probe: (_id, agent) =>
      Promise.resolve({ ok: false, unsupported: true, reason: agent.host ? '该调用方宿主无额度探测通道' : '调用方身份未声明 host，无额度来源' }),
  },
  configure(agent, ctx) {
    const host = distributionHost(agent)
    ensure(agent.host === undefined || host, 'Invalid caller host')
    if (agent.mcpCommand !== undefined) ensure(agent.host === 'claude-code', 'mcpCommand requires claude-code host')
    str(agent.connector, 'connector', 64)
    for (const key of ['command', 'prefixArgs', 'cwd', 'hostFile', 'env'])
      ensure(!Object.hasOwn(agent, key), `Caller-only identity does not execute tasks: ${key}`)
    host?.configure?.(agent, ctx)
  },
}
