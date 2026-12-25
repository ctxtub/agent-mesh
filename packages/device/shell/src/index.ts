import { definePlugin, type Loose, onClose, sweep } from '@agent-mesh/host'
import { budgetMark, pageByBytesFromEnd } from '@agent-mesh/host/paging'
import { ensure, integer } from '@agent-mesh/kernel/errors'
import type {} from './api.ts'
import { shellSection } from './config.ts'
import { checkShellPrincipals } from './io/principals.ts'
import { checkMeshSshdListener } from './io/sshd.ts'
import { systemShell } from './io/system.ts'
import { RECORDS_KEEP, readRecords, ShellRecords } from './records.ts'
import { ShellService } from './service.ts'

export * from './api.ts'

export default definePlugin({
  name: 'mesh-shell',
  config: [shellSection],
  provide: ['meshShell'],
  storage: [
    ['shell-records', 'KV 桶', '自有', `最近 ${RECORDS_KEEP} 条，写入时覆盖`, 'n'],
    ['shell-live', 'KV 桶', '自有', '单文档 current，写入时覆盖', '在线会话'],
    ['shell/', '目录', '自有', '按子项规则', '子项'],
    ['shell/audit/', '目录', '自有', '默认 90 天', 'UTC 日期文件名'],
    ['shell/sessions/', '目录', '自有', '会话生命周期', 'phase / 过期与结束时间'],
    ['shell/mux/', '目录', '自有', '共用连接断开时', '连接编号 / 启动时清空'],
    ['shell/tmp/', '目录', '自有', '签发临时目录用后清理', '签发操作结束'],
    ['shell/ca', '文件', '自有', '长期保留', 'CA 私钥'],
    ['shell/ca.pub', '文件', '自有', '随 CA', 'CA 公钥'],
  ],
  commands: {
    // 执行和传文件对 Agent 开放：发起侧由宿主自己的审批把关，目标侧按 shell.grants 授权。
    'shell.exec': {
      run: ({ meshShell }, { scope, args, signal }) => {
        // operator 的超时上限由 ShellService 自己校验。
        if (scope.operator !== true) integer(args.timeoutMs, 60000, 1000, 600000)
        ensure(args.timings === undefined || typeof args.timings === 'boolean', 'timings must be a boolean')
        return meshShell.exec(scope, args, signal)
      },
    },
    'shell.transfer': { run: ({ meshShell }, { scope, args, signal }) => meshShell.transfer(scope, args, signal) },
    'shell.open': { guard: 'operator', run: ({ meshShell }, { scope, args }) => meshShell.open(scope, args) },
    'shell.sessions': { guard: 'operator', run: ({ meshShell }) => meshShell.sessions() },
    'shell.kill': { guard: 'operator', run: ({ meshShell }, { scope, args }) => meshShell.kill(scope, args.sessionId) },
  },
  rpc: {
    'mesh.shell.certify': ({ meshShell }, { owner, params, meta }) => meshShell.certify(owner, params, meta),
    'mesh.shell.kill': ({ meshShell }, { owner, params, meta }) => meshShell.killRpc(owner, params, meta),
  },
  observe: {
    shell: {
      ownership: 'owned',
      replica: 'store',
      readStore: ({ mesh, meshShell }, params, { store }) => {
        const limit = integer(params.limit, 50, 1, RECORDS_KEEP)
        if (store === mesh.store) meshShell.records?.sync()
        const { sessions, audit: recent } = readRecords(store, limit)
        const { items: audit, truncated } = pageByBytesFromEnd<Loose>(recent)
        return { sessions, audit, ...(truncated ? { auditTruncated: budgetMark(audit.length) } : {}) }
      },
    },
  },
  async doctor({ mesh, meshShell }) {
    try {
      const conf = meshShell.shellConfig()
      return { shell: { principals: checkShellPrincipals(conf, { nodeId: mesh.config.nodeId }), sshd: await checkMeshSshdListener(conf) } }
    } catch (error) {
      return { shell: { status: 'unverifiable', reason: `shell check failed: ${(error as Error)?.message ?? String(error)}` } }
    }
  },
  apply(ctx) {
    const { mesh } = ctx
    const { config, peer, configPath, safe, diagnose } = mesh
    const { ports, auditLog } = systemShell({ config, peer, configPath, safe, diagnose })
    const shell = new ShellService(ports)
    if (auditLog) shell.records = new ShellRecords(mesh.store, auditLog, () => shell.sessions().sessions)
    const retentionDays = (config.shell as Loose | undefined)?.audit?.retentionDays ?? 90
    if (auditLog) sweep(ctx, ({ now, limit }) => ({ 'shell/audit': auditLog.sweep(retentionDays, now, limit) }))
    onClose(ctx, () => shell.close())
    ctx.provide('meshShell', shell)
    ctx.on('mesh/start', () => shell.start())
  },
})
