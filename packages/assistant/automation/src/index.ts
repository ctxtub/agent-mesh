import type {} from '@agent-mesh/delegation'
import { $clock, type Context, definePlugin, type Loose, onClose, sweep, usePort } from '@agent-mesh/host'
import { AUTOMATION_DISABLED_MESSAGE } from '@agent-mesh/notify'
import type {} from '@agent-mesh/shell'
import { expireRecords } from '@agent-mesh/store/retention'
import type {} from './api.ts'
import { automationSection } from './config.ts'
import { JOB_STATE_BUCKET, JOB_VERSIONS_BUCKET, JOBS_BUCKET } from './jobs.ts'
import { delegationStatus, RUNS_BUCKET } from './runner.ts'
import { AutomationService } from './scheduler.ts'

export * from './api.ts'

/** 定时任务以 operator 身份执行命令和发委派。 */
const OPERATOR = { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }
/** 写操作记录的修改人。 */
const actor = (mesh: Context['mesh']) => `${mesh.node.name}/@operator`

export default definePlugin({
  name: 'mesh-automation',
  config: [automationSection],
  provide: ['meshAutomation'],
  inject: ['meshShell', 'meshDelegations', 'meshNotify'],
  enabled: (config) => config.automation?.enabled === true,
  disabledMessage: AUTOMATION_DISABLED_MESSAGE,
  storage: [
    [JOBS_BUCKET, 'KV 桶', '自有', '单文档 current，写入时覆盖', '主节点；key current'],
    [JOB_VERSIONS_BUCKET, 'KV 桶', '自有', '全部保留', '主节点；key 为版本号'],
    [JOB_STATE_BUCKET, 'KV 桶', '自有', '随任务定义', '主节点；key 为任务 id'],
    [RUNS_BUCKET, 'KV 桶', '自有', '默认 90 天（automation.runs.retentionDays），未结束的不删', 'finishedAt'],
  ],
  commands: {
    'job.list': { run: ({ meshAutomation }, { scope }) => meshAutomation.list(scope.operator === true) },
    'job.show': { run: ({ meshAutomation }, { scope, args }) => meshAutomation.show(args.id, scope.operator === true) },
    'job.history': { run: ({ meshAutomation }) => meshAutomation.jobs.history() },
    'job.runs': { run: ({ meshAutomation }, { scope, args }) => meshAutomation.runs(args, scope.operator === true) },
    'job.set': { guard: 'operator', run: ({ meshAutomation, mesh }, { args }) => meshAutomation.jobs.set(args.jobs, { by: actor(mesh), note: args.note }) },
    'job.enable': { guard: 'operator', run: ({ meshAutomation, mesh }, { args }) => meshAutomation.jobs.enable(args.id, { by: actor(mesh) }) },
    'job.disable': { guard: 'operator', run: ({ meshAutomation, mesh }, { args }) => meshAutomation.jobs.disable(args.id, { by: actor(mesh) }) },
    'job.rollback': { guard: 'operator', run: ({ meshAutomation, mesh }, { args }) => meshAutomation.jobs.rollback(args.version, { by: actor(mesh) }) },
    'job.run': { guard: 'operator', run: ({ meshAutomation }, { args }) => meshAutomation.run(args) },
  },
  observe: {
    automation: {
      ownership: 'owned',
      hostView: true,
      whenDisabled: { enabled: false },
      read: ({ meshAutomation }, params) => meshAutomation.observe(params.hostView !== true),
    },
  },
  apply(ctx) {
    const { mesh, meshShell: shell, meshDelegations: delegations, meshNotify: notify } = ctx
    const config = mesh.config.automation!
    const { store, safe, diagnose } = mesh
    const automation = new AutomationService({
      store,
      config,
      notify,
      exec: (args, signal) => shell.exec(OPERATOR, args, signal),
      delegateSend: (args) => delegations.send(OPERATOR, args) as Promise<Loose>,
      delegateStatus: (ref) => {
        const record = delegations.record(ref)
        return record ? delegationStatus(record, safe) : null
      },
      diagnose,
      ...usePort(ctx, $clock),
    })
    sweep(ctx, ({ now, limit }) => expireRecords(store, RUNS_BUCKET, "json_extract(value,'$.finishedAt')", now - config.runs.retentionDays * 86400000, limit))
    // 停机一开始就停止触发并中止在途运行，不等排在前面的模块清理完；没跑完的留给下次启动判断。
    mesh.signal.addEventListener('abort', () => void automation.close(), { once: true })
    onClose(ctx, () => automation.close())
    ctx.provide('meshAutomation', automation)
    ctx.on('mesh/start', () => automation.start())
  },
})
