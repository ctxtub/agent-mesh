import { type Context, definePlugin, every, guardCommands, notify, onClose, sweep, usePort } from '@agent-mesh/host'
import { LocalAgentApi } from './agent-api.ts'
import { $driverOverrides, $recoveryQueryMs, $transcriptCaps } from './api.ts'
import { Engine, finishedState } from './engine.ts'
import { sweepTasks } from './io/retention.ts'
import { TranscriptLog } from './io/transcript-log.ts'
import { observeTranscript } from './observe.ts'
import { PushService } from './push.ts'
import { Sessions } from './sessions.ts'

export * from './api.ts'

type Loose = Record<string, any>

/** 对账不确定的执行。 */
const RECONCILE_INTERVAL_MS = 300000

export default definePlugin({
  name: 'mesh-tasks',
  provide: ['meshEngine', 'meshDrivers', 'meshPush', 'meshAgentApi', 'meshSessions'],
  storage: [
    ['tasks', '表', '自有', '最后活动超过 30 天即删除，不区分状态', 'state / updated'],
    ['messages', '表', '自有', '随任务', 'task → tasks.id'],
    ['attempts', 'KV 桶', '自有', '随任务', 'taskId'],
    ['controls', 'KV 桶', '自有', '随任务', 'KV key → attempts.key'],
    ['approvals', 'KV 桶', '自有', '随任务', 'taskId'],
    ['bindings', 'KV 桶', '自有', '没有任务引用时', 'tasks.binding → KV key'],
    ['input-holds', 'KV 桶', '自有', '随任务', 'KV key → tasks.id'],
    ['push', 'KV 桶', '自有', '随任务', 'taskId'],
    ['outbox', 'KV 桶', '自有', '30 天或随任务，保护在途投递', 'delivered / failed / created / status / taskId'],
    ['transcripts/', '目录', '自有', '随任务', 'nodeId / taskId'],
  ],
  commands: {
    'task.request_input': { run: ({ meshSessions }, { scope, args }) => meshSessions.requestInput(scope, args) },
    'session.info': { run: ({ meshSessions }, { scope }) => meshSessions.info(scope) },
  },
  observe: {
    transcript: {
      ownership: 'owned',
      singleMesh: true,
      read: ({ meshEngine, mesh }, params) => observeTranscript(meshEngine, mesh.store, mesh.node.nodeId, params),
    },
  },
  info: ({ meshEngine }) => ({ counts: { active: meshEngine.active.size } }),
  doctor: ({ meshEngine, mesh: { store } }) => ({
    active: meshEngine.active.size,
    unknownExecutions: (store.all('attempts') as Loose[])
      .filter((a) => a.phase === 'unknown' || a.cleanupErrors?.length)
      .map((a) => ({ taskId: a.taskId, executionId: a.id, pid: a.pid, ...(a.cleanupErrors ? { cleanupErrors: a.cleanupErrors } : {}) })),
    failedNotifications: (store.all('outbox') as Loose[])
      .filter((o) => ['failed', 'dead-letter'].includes(o.status))
      .map((o) => ({ id: o.id, taskId: o.taskId, configId: o.configId, attempts: o.attempts, error: o.error })),
  }),
  apply(ctx) {
    const { mesh } = ctx
    const { config, node, store, hosts, safe, diagnose } = mesh
    const drivers = createDrivers(ctx)
    const transcriptLog = config.stateDir ? new TranscriptLog({ stateDir: config.stateDir, nodeId: node.nodeId, store, diagnose }) : null
    const push = new PushService({ config, store, safe, owned: (agent, owner, taskId) => engine.owned(agent, owner, taskId) })
    const engine: Engine = new Engine(config, store, drivers, {
      policyOf: (agent) => pluginOf(ctx, agent),
      recoveryQueryMs: usePort(ctx, $recoveryQueryMs),
      transcriptCaps: usePort(ctx, $transcriptCaps),
      signal: mesh.signal,
      transcriptLog,
      safe,
      diagnose,
      tools: mesh.command,
      onEvent: (taskId, event, sequence) => {
        push.enqueue(taskId, sequence)
        const state = finishedState(event)
        const agent = state && store.task(taskId)?.agent
        if (agent) notify(ctx, 'mesh/task-finished', { taskId, agent, state })
      },
    })
    bindDrivers(ctx, drivers, engine)
    const sessions = new Sessions({ config, node, store, drivers, engine, hosts, identities: mesh.identities })
    const agentApi = new LocalAgentApi({ config, node, store, drivers, engine, push, publicBaseUrl: () => mesh.publicBaseUrl })
    guardCommands(ctx, (scope, method) => sessions.guard(scope, method))
    sweep(ctx, ({ now, limit, reportError }) =>
      sweepTasks(store, { now, limit, reportError, ...(transcriptLog ? { removeTranscript: (id) => transcriptLog.remove(id) } : {}) }),
    )
    onClose(ctx, () => engine.close())
    ctx.provide('meshEngine', engine)
    ctx.provide('meshDrivers', drivers)
    ctx.provide('meshPush', push)
    ctx.provide('meshAgentApi', agentApi)
    ctx.provide('meshSessions', sessions)
    ctx.on('mesh/start', () => {
      engine.recover()
      every(ctx, config.pollMs as number, () => engine.kick())
      every(ctx, config.pollMs as number, () => push.tick(mesh.signal))
      every(ctx, RECONCILE_INTERVAL_MS, () => engine.sweep())
      void engine.sweep().catch(mesh.diagnose)
    })
  },
})

/** 只接受调用、不接单的宿主（inbound: false）没有驱动。 */
function createDrivers(ctx: Context): Map<string, any> {
  const { config, hosts } = ctx.mesh
  const overrides = usePort(ctx, $driverOverrides)
  const drivers = new Map<string, any>()
  for (const [id, agent] of Object.entries(config.agents)) {
    const host = hosts.get(agent.plugin)
    if (host.inbound === false) continue
    drivers.set(id, overrides?.get(id) ?? new host.Driver({ ...agent, id, stateDir: config.stateDir }))
  }
  return drivers
}

/** 没有配置的 Agent（只可能来自测试直接注入的驱动）没有插件声明。 */
function pluginOf(ctx: Context, agent: string): Loose {
  const plugin = ctx.mesh.config.agents[agent]?.plugin
  return plugin === undefined ? {} : ctx.mesh.hosts.get(plugin)
}

function bindDrivers(ctx: Context, drivers: ReadonlyMap<string, any>, engine: Engine): void {
  for (const [id, driver] of drivers)
    driver.bind?.({ diagnose: ctx.mesh.diagnose, ...(typeof driver.reconcile === 'function' ? { reconcile: () => engine.reconcile(id) } : {}) })
}
