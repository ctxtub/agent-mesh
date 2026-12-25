import type {} from '@agent-mesh/delegation'
import { definePlugin, onClose, usePort } from '@agent-mesh/host'
import type {} from '@agent-mesh/models'
import type {} from '@agent-mesh/tasks'
import { $decisionFetch, $policyClock } from './api.ts'
import { schedulerSection } from './config.ts'
import { DISPATCH_RETAIN } from './scheduler.ts'
import { DispatchService } from './service.ts'

export * from './api.ts'

export default definePlugin({
  name: 'mesh-dispatch',
  config: [schedulerSection],
  provide: ['meshDispatch'],
  inject: ['meshEngine', 'meshDelegations', 'meshDirectory', 'meshModels'],
  storage: [
    ['dispatch', 'KV 桶', '自有', `最近 ${DISPATCH_RETAIN} 条，写入时淘汰`, 'at / key'],
    ['scheduler-policy', 'KV 桶', '共享', '单文档 current，写入时覆盖', '主节点；key current'],
    ['scheduler-policy-cache', 'KV 桶', '缓存', '同步到新版本时替换', '从节点；key current'],
    ['scheduler-policy-versions', 'KV 桶', '共享', '全部保留', '主节点；key 为版本号'],
  ],
  commands: {
    'scheduler.policy': { run: ({ meshDispatch }, { scope }) => meshDispatch.forCaller(scope) },
    'policy.show': { run: ({ meshDispatch }) => meshDispatch.show() },
    'policy.history': { run: ({ meshDispatch }) => meshDispatch.history() },
    'policy.set': { guard: 'operator', run: ({ meshDispatch }, { args }) => meshDispatch.set(args) },
    'policy.rollback': { guard: 'operator', run: ({ meshDispatch }, { args }) => meshDispatch.rollback(args) },
  },
  rpc: {
    'mesh.scheduler.policy.read': ({ meshDispatch }, { params }) => meshDispatch.policy.read(params),
  },
  observe: {
    dispatch: { ownership: 'owned', replica: 'store', readStore: ({ meshDispatch }, params, source) => meshDispatch.records(params, source) },
    policy: { ownership: 'shared', read: ({ meshDispatch }) => meshDispatch.describe() },
  },
  apply(ctx) {
    const { mesh, meshEngine: engine, meshDelegations: delegations, meshDirectory: directory, meshModels: models } = ctx
    const dispatch = new DispatchService({
      config: mesh.config,
      store: mesh.store,
      node: mesh.node,
      peer: mesh.peer,
      observation: mesh.observation,
      hosts: mesh.hosts,
      engine,
      delegations,
      directory,
      models,
      decisionFetch: usePort(ctx, $decisionFetch),
      policyClock: usePort(ctx, $policyClock),
      signal: mesh.signal,
      diagnose: mesh.diagnose,
    })
    if (dispatch.scheduler) delegations.setAutoDispatch(dispatch.scheduler)
    ctx.on('mesh/task-finished', ({ taskId, state }) => {
      if (state === 'failed') dispatch.judgeFailedTask(taskId)
    })
    onClose(ctx, () => dispatch.policy.close())
    ctx.provide('meshDispatch', dispatch)
    ctx.on('mesh/start', () => dispatch.policy.start())
  },
})
