import { type CommandDef, definePlugin, every, notify, onClose, sweep } from '@agent-mesh/host'
import { buildInfo } from '@agent-mesh/infra/paths'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import type {} from '@agent-mesh/tasks'
import type {} from './api.ts'
import { getTask, listTasks, respondApproval, taskEvents, waitTask } from './commands.ts'
import { Delegations } from './delegation.ts'
import { AgentDirectory } from './directory.ts'
import { Inbox } from './inbox.ts'
import { sweepDelegations } from './io/retention.ts'
import { observeAgents, observeEvents, observeTask, observeTasks } from './observe.ts'
import { Callbacks } from './push-callbacks.ts'

export * from './api.ts'

type Loose = Record<string, any>

const pushCommand = (run: CommandDef['run']): CommandDef => ({
  guard: 'operator',
  guardMessage: 'Push configuration is operator-managed',
  run,
})

export default definePlugin({
  name: 'mesh-delegation',
  provide: ['meshDelegations', 'meshDirectory', 'meshInbox', 'meshCallbacks'],
  inject: ['meshAgentApi', 'meshDrivers'],
  storage: [
    ['delegations', 'KV 桶', '自有', '最后活动超过 30 天即删除，不区分状态', 'phase / lastActivityAt / created'],
    ['delegation-operations', 'KV 桶', '自有', '随委派，孤立项 30 天', 'delegationId / created'],
    ['contexts', 'KV 桶', '自有', '没有任务或委派引用时', 'contextKey / remoteContextId'],
    ['task-depth', 'KV 桶', '自有', '随任务', 'KV key → tasks.id'],
    ['callbacks', 'KV 桶', '自有', '随委派', 'delegationId'],
    ['inbox', 'KV 桶', '自有', '30 天', 'created'],
    ['push-receipts', 'KV 桶', '自有', '30 天', 'receivedAt'],
  ],
  commands: {
    'agents.list': { run: ({ meshDirectory }, { scope }) => meshDirectory.list(scope) },
    'models.list': {
      run: ({ meshDelegations }, { scope, args }) => meshDelegations.rpc({ target: meshDelegations.resolve(args.to), scope: scope.id }, 'mesh.models.list', {}),
    },
    'task.send': { run: ({ meshDelegations }, { scope, args }) => meshDelegations.send(scope, args) },
    'task.input': { run: ({ meshDelegations }, { scope, args }) => meshDelegations.input(scope, args) },
    'approval.respond': { run: ({ meshDelegations, meshInbox }, { scope, args }) => respondApproval(meshDelegations, meshInbox, scope, args) },
    'task.get': { run: ({ meshDelegations }, { scope, args }) => getTask(meshDelegations, scope, args) },
    'task.cancel': { run: ({ meshDelegations }, { scope, args }) => meshDelegations.cancel(scope, args.ref) },
    'task.wait': {
      run: ({ meshDelegations, mesh }, { scope, args, signal }) =>
        waitTask(meshDelegations, scope, args, signal ? AbortSignal.any([mesh.signal, signal]) : mesh.signal),
    },
    'task.list': { run: ({ meshDelegations, mesh }, { scope, args }) => listTasks(meshDelegations, mesh.store, scope, args) },
    'task.events': { run: ({ meshDelegations, mesh }, { scope, args }) => taskEvents(meshDelegations, mesh.store, scope, args) },
    'peer.tasks': {
      guard: 'operator',
      run: ({ meshDelegations }, { scope, args }) =>
        meshDelegations.rpc({ target: meshDelegations.resolve(args.to), scope: scope.id }, 'ListTasks', args.filter ?? {}),
    },
    'task.push.endpoint': { guard: 'operator', run: ({ meshCallbacks }) => meshCallbacks.endpoint() },
    'task.push.create': pushCommand(({ meshCallbacks }, { scope, args }) => meshCallbacks.create(scope, args)),
    'task.push.get': pushCommand(({ meshCallbacks }, { scope, args }) => meshCallbacks.get(scope, args)),
    'task.push.list': pushCommand(({ meshCallbacks }, { scope, args }) => meshCallbacks.list(scope, args)),
    'task.push.delete': pushCommand(({ meshCallbacks }, { scope, args }) => meshCallbacks.delete(scope, args)),
  },
  rpc: {
    'mesh.node.agents': ({ meshDirectory }, { signal }) => meshDirectory.node(signal),
  },
  observe: {
    tasks: { ownership: 'owned', replica: 'store', readStore: (_ctx, params, source) => observeTasks(params, source) },
    task: { ownership: 'owned', singleMesh: true, read: ({ meshDelegations, mesh: { store } }, params) => observeTask(meshDelegations, store, params) },
    events: { ownership: 'owned', singleMesh: true, read: ({ meshDelegations, mesh: { store } }, params) => observeEvents(meshDelegations, store, params) },
  },
  info: ({ meshDirectory, mesh }) => observeAgents(meshDirectory, mesh),
  doctor: async ({ meshDelegations, meshDirectory, mesh: { store } }, scope) => ({
    agents: (await meshDirectory.list(scope)).agents,
    uncertain: (store.all('delegations') as Loose[]).filter((d) => d.phase === 'uncertain').map((d) => meshDelegations.envelope(d)),
  }),
  apply(ctx) {
    const { mesh, meshAgentApi: agentApi, meshDrivers: drivers } = ctx
    const { config, node, store, peer } = mesh
    const inbox = new Inbox(store)
    const directory = new AgentDirectory({
      config,
      node,
      drivers,
      peer,
      build: { version: PRODUCT_VERSION, commit: buildInfo().commit },
    })
    peer.lastSeen = (target) => directory.cache.get(node.peer(target)?.[0] ?? target)?.lastSeenAt ?? null
    const delegations = new Delegations({
      config,
      node,
      store,
      safe: mesh.safe,
      diagnose: mesh.diagnose,
      drivers,
      peer,
      inbox,
      remoteTargets: () => directory.remoteRefs(),
      localRpc: (agent, owner, method, params, signal, source) => agentApi.rpc(agent, owner, method, params, signal, source),
      onFinished: (record) => notify(ctx, 'mesh/delegation-finished', { record }),
    })
    const callbacks = new Callbacks({ store, delegations, publicBaseUrl: () => mesh.publicBaseUrl })
    sweep(ctx, (run) => sweepDelegations(store, run))
    onClose(ctx, () => delegations.close())
    onClose(ctx, () => directory.close())
    ctx.provide('meshDelegations', delegations)
    ctx.provide('meshDirectory', directory)
    ctx.provide('meshInbox', inbox)
    ctx.provide('meshCallbacks', callbacks)
    ctx.on('mesh/start', () => {
      directory.start()
      delegations.repair()
      every(ctx, mesh.config.pollMs as number, () => delegations.tick())
    })
  },
})
