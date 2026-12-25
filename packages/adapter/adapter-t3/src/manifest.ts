import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { PluginManifest } from '@agent-mesh/adapter-kit'
import { ensure, str } from '@agent-mesh/kernel/errors'
import { beginLogin, credentialSummary, finishLogin, readCredential } from './auth.ts'
import { hostCredentials } from './credentials.ts'
import { distributionEnv, distributionHost } from './distribution.ts'
import { T3Driver } from './driver.ts'
import { activeGeneration, newHealth, probeEnvironment, recordFailure, type Target } from './health.ts'
import { runtimeModes, T3Error } from './mcp-client.ts'
import { probeQuota, quotaCategories } from './models.ts'
import { verifyPendingRuns } from './reconcile.ts'
import { createUsageSchedule, usageRefreshConfig } from './usage-schedule.ts'
import { usageTokenCli } from './usage-token.ts'

export const manifest: PluginManifest = {
  Driver: T3Driver,
  hostNames: { codex: 'Codex', dsh: 'DSH' },
  env: distributionEnv,
  mcpConfig: (agent) => distributionHost(agent)!.mcpConfig!(agent),
  settingsFile: (agent, env) => distributionHost(agent)!.settingsFile?.(agent, env),
  modelProvider: 'forbidden',
  quota: { support: 'probeable', probe: probeQuota },
  quotaRefresh: createUsageSchedule,
  modelQuotaScope: (model, agent) => {
    const categories = quotaCategories(agent?.host, model.id)
    return categories ? { categories } : null
  },
  connectorRequired: true,
  configure(agent, ctx) {
    const host = distributionHost(agent)
    ensure(host, `Unsupported T3 host: ${agent.host}`)
    str(agent.connector, 'connector', 64)
    if (agent.t3CachesDir !== undefined) ensure(isAbsolute(str(agent.t3CachesDir, 't3CachesDir', 4096)), 'T3 cache directory must be absolute')
    for (const key of ['t3InstanceId', 't3ProjectId'] as const) ensure(/^[\w-][\w.:-]*$/.test(str(agent[key], key, 256)), `Invalid ${key}`)
    ensure(runtimeModes.includes(agent.runtimeMode), 'Invalid T3 runtimeMode')
    ensure(!Object.hasOwn(agent, 'cwd'), 'T3 working directory comes from the configured project')
    host!.configure?.(agent, ctx)
  },
  config: [{ key: 't3UsageRefresh', parse: usageRefreshConfig }],
  configureEnvironment(agents) {
    ensure(new Set(agents.map((agent) => agent.t3ProjectId)).size === 1, 'T3 Agents on this environment must use the same project')
    ensure(new Set(agents.map((agent) => agent.t3InstanceId)).size === agents.length, 'T3 Agent instances must be unique on this environment')
  },
  statePaths: [
    { name: 'credentials/t3/', kind: '目录', ownership: '自有', owner: 'mesh-adapter-t3', retention: '按子项规则', basis: '本机授权' },
    { name: 'credentials/t3/oauth.json', kind: '文件', ownership: '自有', owner: 'mesh-adapter-t3', retention: '换证替换，撤销后移除', basis: '本机授权代次' },
    {
      name: 'credentials/t3/pending.json',
      kind: '文件',
      ownership: '自有',
      owner: 'mesh-adapter-t3',
      retention: '十分钟有效，回填时移除或由新登录替换',
      basis: '本机待完成授权',
    },
    {
      name: 'credentials/t3/usage-refresh.json',
      kind: '文件',
      ownership: '自有',
      owner: 'mesh-adapter-t3',
      retention: '续签替换，撤销后移除',
      basis: '本机额度刷新凭证',
    },
    {
      name: 'credentials/t3/usage-refresh.lock',
      kind: '文件',
      ownership: '自有',
      owner: 'mesh-adapter-t3',
      retention: '随凭证目录保留',
      basis: '额度凭证操作互斥',
    },
    { name: 'credentials/t3/rotation.lock', kind: '文件', ownership: '自有', owner: 'mesh-adapter-t3', retention: '随凭证目录保留', basis: '换证互斥' },
  ],
  credentials: hostCredentials,
  cli: {
    help: 'agent-mesh t3 auth login --config FILE (--origin ORIGIN | --callback URL)\nagent-mesh t3 auth status --config FILE\nagent-mesh t3 usage-token issue [--ttl 90d] [--force] [--dev] [--config FILE]\nagent-mesh t3 usage-token status|revoke [--config FILE]',
    options: { switches: ['force', 'dev'], values: ['origin', 'callback', 'ttl'] },
    defaultConfig: (args) => (args[0] === 'usage-token' ? join(homedir(), '.config', 'agent-mesh', 'mesh.json') : undefined),
    async run(args, { stateDir, config, agents, flags }) {
      const action = args[1]
      if (args.length === 2 && args[0] === 'usage-token') {
        const { command } = usageRefreshConfig(config.t3UsageRefresh)
        return usageTokenCli(action, { stateDir, command, signal: AbortSignal.timeout(60_000) }, flags)
      }
      ensure(args.length === 2 && args[0] === 'auth' && (action === 'login' || action === 'status'), 'Use agent-mesh t3 auth login|status --config FILE')
      const allowed = action === 'login' ? ['config', 'json', 'origin', 'callback'] : ['config', 'json']
      ensure(
        Object.keys(flags).every((key) => allowed.includes(key)),
        'Unexpected option for environment-scoped T3 auth',
      )
      if (action === 'login')
        ensure((typeof flags.origin === 'string') !== (typeof flags.callback === 'string'), 'T3 auth login requires either --origin or --callback')
      ensure(agents.length > 0, 'Configure at least one local T3 Agent for authorization and health checks')
      const targets = agents as Target[]
      const controller = new AbortController()
      const stop = () => controller.abort()
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        if (action === 'login') {
          if (typeof flags.origin === 'string') {
            const url = await beginLogin({ origin: flags.origin, stateDir, signal: controller.signal })
            console.log(url)
            console.log('在浏览器打开链接并批准。跳转到回环地址后，立即用 --callback 回填地址栏中的完整 URL。')
            return 0
          }
          if (typeof flags.callback !== 'string') throw new T3Error('credential', 'T3 auth login requires --callback URL')
          const result = await finishLogin({
            callback: flags.callback,
            stateDir,
            signal: controller.signal,
            probe: async (candidate, signal) => {
              const health = newHealth(targets)
              const mode = await probeEnvironment(candidate, targets, health, signal)
              if (Object.values(health.instances).some((result) => result !== 'ok'))
                throw new T3Error('instance', 'T3 authorization health check failed for configured instances or modes')
              return mode
            },
            canRetire: (old, next, signal) =>
              verifyPendingRuns(stateDir, old.generation, next, Object.fromEntries(agents.map((agent) => [agent.id, agent as Target])), signal),
          })
          console.log(JSON.stringify(result))
          return 0
        }
        const health = newHealth(targets)
        const checkedAt = new Date().toISOString()
        let credential: ReturnType<typeof readCredential>
        try {
          credential = readCredential(stateDir)
          if (!credential) throw new T3Error('credential', 'T3 authorization missing')
          const mode = await probeEnvironment(credential, targets, health, controller.signal, activeGeneration(stateDir, credential.generation))
          if (mode !== credential.mode) throw new T3Error('credential', 'T3 authorization mode changed')
        } catch (error) {
          recordFailure(health, error)
        }
        console.log(
          JSON.stringify({
            usable: health.credential === 'ok' ? true : health.credential === 'unchecked' ? null : false,
            ...(credential
              ? { ...credentialSummary(credential), previousAuthorizationRetained: Boolean(credential.retired) }
              : { mode: null, authOrigin: null, expiresAt: null, daysRemaining: null }),
            lastHealth: { checkedAt, ...health },
          }),
        )
        return 0
      } finally {
        process.removeListener('SIGINT', stop)
        process.removeListener('SIGTERM', stop)
      }
    },
  },
}
