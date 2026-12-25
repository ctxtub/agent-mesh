import type {} from '@agent-mesh/delegation'
import { definePlugin, every, onClose, sweep } from '@agent-mesh/host'
import { originOf } from '@agent-mesh/host/scopes'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { fetchOutbound, readBody } from '@agent-mesh/infra/http'
import { buildTime, MESH_BIN } from '@agent-mesh/infra/paths'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import type {} from '@agent-mesh/notify'
import { expireInstallAudit } from '@agent-mesh/store/retention'
import type {} from './api.ts'
import { librarySections } from './config.ts'
import { McpCallLog } from './io/call-log.ts'
import { MCP_RPC_READ, MCP_RPC_RELAY, McpLibrary } from './mcp/library.ts'
import { LIBRARY_SECTIONS, readSettings } from './observe.ts'
import { SETTINGS_RPC_READ, SettingsLibrary } from './settings/library.ts'
import { brief, briefList, withoutRepeatedDoc } from './shared/brief.ts'
import { untilStopped } from './shared/primary.ts'
import { SKILL_RPC_READ, SkillLibrary } from './skill/index.ts'

export * from './api.ts'

export default definePlugin({
  name: 'mesh-library',
  config: librarySections,
  provide: ['meshSkills', 'meshMcps', 'meshSettings'],
  inject: ['meshDirectory', 'meshNotify'],
  storage: [
    ['skill_audit', '表', '共享 / 自有', '库变更全留，安装记录 90 天', '库变更归主节点，安装审计归各节点，安装记录按 at 清理'],
    ['settings_audit', '表', '共享 / 自有', '库变更全留，安装记录 90 天', '库变更归主节点，安装审计归各节点，安装记录按 at 清理'],
    ['mcp_audit', '表', '共享 / 自有', '库变更全留，安装记录 90 天', '库变更归主节点，安装审计归各节点，安装记录按 at 清理'],
    ['mcp-tools', 'KV 桶', '缓存', '随版本保留，删除包时清除', '主节点；名称@版本'],
    ['settings-installations', 'KV 桶', '自有', '随宿主安装', '本节点；说明文件路径'],
    ['mcp-installations', 'KV 桶', '自有', '随宿主安装', '本节点；agent ID / MCP 名称'],
    ['mcp-distribution-failures', 'KV 桶', '自有', '装上或移除时清除', '本节点；目标/名称'],
    ['credentials/mcp/', '目录', '自有', '登录写入，注销移除；待完成登录十分钟有效', '主节点 MCP 令牌'],
    ['skills/', '目录', '共享', '保留全部版本', '显式删除技能'],
    ['settings/', '目录', '共享', '保留全部版本', '显式删除全局设定'],
    ['mcps/', '目录', '共享', '保留全部版本', '显式删除 MCP'],
    ['mcp-calls/', '目录', '自有', '默认 30 天', 'UTC 日期文件名'],
  ],
  commands: {
    'mcp.list': { run: async ({ meshMcps }, { args }) => briefList(await meshMcps.list(), args.details) },
    'mcp.read': { run: async ({ meshMcps }, { args }) => brief(await meshMcps.read(args.ref, args.version), args.details) },
    'mcp.update': { run: ({ meshMcps, mesh }, { scope, args }) => meshMcps.update(args, originOf(scope, mesh.node)) },
    'mcp.rollback': { run: ({ meshMcps, mesh }, { scope, args }) => meshMcps.rollback(args, originOf(scope, mesh.node)) },
    'mcp.sync': { run: ({ meshMcps }) => meshMcps.distributeAll() },
    'mcp.reinstall': { run: ({ meshMcps }, { args }) => meshMcps.reinstall(args.name, args.target) },
    // 只有带宿主身份的 mcp-run 能转发；登录与注销限 operator。
    'mcp.relay': { run: ({ meshMcps }, { scope, args, signal }) => meshMcps.relay(args, scope.agentId, signal) },
    'mcp.login': { guard: 'operator', run: ({ meshMcps, mesh }, { scope, args, signal }) => meshMcps.login(args, originOf(scope, mesh.node), signal) },
    'mcp.logout': { guard: 'operator', run: ({ meshMcps, mesh }, { scope, args, signal }) => meshMcps.logout(args, originOf(scope, mesh.node), signal) },
    'settings.read': { run: ({ meshSettings, mesh }, { scope, args }) => readSettings(meshSettings, mesh, scope, args) },
    'settings.update': { run: ({ meshSettings, mesh }, { scope, args }) => meshSettings.update(args, originOf(scope, mesh.node)) },
    'settings.rollback': { run: ({ meshSettings, mesh }, { scope, args }) => meshSettings.rollback(args.version, originOf(scope, mesh.node)) },
    'settings.sync': { run: ({ meshSettings }) => meshSettings.distribution.sync() },
    'settings.reinstall': { run: ({ meshSettings }, { args }) => meshSettings.distribution.sync(args.target, true) },
    'skill.list': { run: async ({ meshSkills }, { args }) => briefList(await meshSkills.list(), args.details) },
    'skill.read': {
      run: async ({ meshSkills }, { args }) => withoutRepeatedDoc(brief(await meshSkills.read(args.ref, args.version), args.details)),
    },
    'skill.update': { run: ({ meshSkills, mesh }, { scope, args }) => meshSkills.update(args, originOf(scope, mesh.node)) },
    'skill.rollback': { run: ({ meshSkills, mesh }, { scope, args }) => meshSkills.rollback(args, originOf(scope, mesh.node)) },
    'skill.sync': { run: ({ meshSkills }) => meshSkills.distributeAll() },
    'skill.reinstall': { run: ({ meshSkills }, { args }) => meshSkills.reinstall(args.name, args.target) },
  },
  rpc: {
    [SKILL_RPC_READ]: ({ meshSkills }, { params }) => meshSkills.serve(params),
    [MCP_RPC_READ]: ({ meshMcps }, { params }) => meshMcps.serve(params),
    [MCP_RPC_RELAY]: ({ meshMcps }, { owner, params, signal }) => meshMcps.relayFromPeer(owner, params, signal),
    [SETTINGS_RPC_READ]: ({ meshSettings }, { params }) => meshSettings.serve(params),
  },
  observe: LIBRARY_SECTIONS,
  apply(ctx) {
    const { mesh, meshDirectory: directory, meshNotify: notify } = ctx
    const { config, store, identities } = mesh
    const peer = untilStopped(mesh.peer, mesh.signal)
    const knownTargets = () => directory.skillTargets()
    const callLog =
      config.stateDir && !mesh.node.primary
        ? new McpCallLog({ stateDir: config.stateDir }, () => mesh.diagnose({ message: 'MCP call log write failed' }))
        : undefined
    /** 宿主插件给出的本机路径或配置；没有这个 Agent 或插件不支持时为 undefined。 */
    const fromPlugin = (id: string, method: 'mcpConfig' | 'settingsFile') => {
      const agent = config.agents[id]
      return agent && mesh.hosts.get(agent.plugin)[method]?.(agent)
    }
    const hostFile = (id: string) => (config.agents[id] ? identities?.files.get(id)?.path : undefined)

    const skills = new SkillLibrary(config, store, peer, { knownTargets })
    const mcps = new McpLibrary(
      config,
      store,
      peer,
      MESH_BIN,
      (id) => fromPlugin(id, 'mcpConfig'),
      knownTargets,
      PRODUCT_VERSION,
      hostFile,
      buildTime(),
      {
        fetch: fetchOutbound,
        readBody,
        writePrivate: (path, data) => atomicWrite(path, data, { mode: 0o600 }),
        notifyUser: async (notice) => (notify.tell(notice) ? ['收件箱', ...notify.outward].join('、') : undefined),
      },
      hostFile,
      callLog,
    )
    const settings = new SettingsLibrary(config, store, peer, (id) => fromPlugin(id, 'settingsFile'), knownTargets, atomicWrite)

    if (callLog) sweep(ctx, ({ now, limit }) => ({ 'mcp-calls': callLog.sweep(config.mcp?.callLog?.retentionDays ?? 30, now, limit) }))
    sweep(ctx, ({ now, limit }) => expireInstallAudit(store, 'skill_audit', ['distribute', 'undistribute'], now, limit))
    sweep(ctx, ({ now, limit }) => expireInstallAudit(store, 'mcp_audit', ['distribute', 'undistribute'], now, limit))
    sweep(ctx, ({ now, limit }) => expireInstallAudit(store, 'settings_audit', ['distribute', 'undistribute', 'drift', 'reinstall'], now, limit))
    onClose(ctx, () => settings.distribution.close())
    onClose(ctx, () => mcps.close())
    ctx.provide('meshSkills', skills)
    ctx.provide('meshMcps', mcps)
    ctx.provide('meshSettings', settings)
    ctx.on('mesh/start', () => {
      // 收紧技能库里已有 .env 的权限；失败不影响启动。
      try {
        skills.repairSecretFiles()
      } catch {}
      every(ctx, mesh.config.pollMs as number, async () => {
        for (const library of [skills, mcps, settings])
          try {
            await library.tick()
          } catch (error) {
            mesh.diagnose(error)
          }
      })
    })
  },
})
