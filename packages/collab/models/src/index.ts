import type {} from '@agent-mesh/delegation'
import { definePlugin, every, onClose, usePort } from '@agent-mesh/host'
import type {} from '@agent-mesh/tasks'
import { $refreshClock } from './api.ts'
import { channelSection } from './config.ts'
import { ModelsService } from './service.ts'

export * from './api.ts'

export default definePlugin({
  name: 'mesh-models',
  config: [channelSection],
  provide: ['meshModels'],
  inject: ['meshDrivers', 'meshDelegations', 'meshDirectory'],
  storage: [['models-dev.json', '文件', '缓存', '刷新替换', 'fetchedAt']],
  commands: {
    'channel.list': { guard: 'operator', run: ({ meshModels }) => meshModels.channelList() },
    'channel.sync': {
      guard: 'operator',
      run: async ({ meshModels }) => {
        await Promise.all([meshModels.syncChannel(), meshModels.syncRemote()])
        return meshModels.channelList()
      },
    },
    'quota.list': { guard: 'operator', run: ({ meshModels }) => meshModels.quotaList() },
  },
  observe: {
    channels: { ownership: 'owned', replica: { intervalMs: 60000 }, read: async ({ meshModels }) => ({ quotas: await meshModels.localQuotas() }) },
    models: { ownership: 'owned', replica: { intervalMs: 300000 }, read: ({ meshModels }) => meshModels.snapshot() },
  },
  info: ({ meshModels }) => ({ authorizations: meshModels.authorizations() }),
  apply(ctx) {
    const { mesh, meshDrivers: drivers, meshDelegations: delegations, meshDirectory: directory } = ctx
    const models = new ModelsService({
      config: mesh.config,
      node: mesh.node,
      drivers,
      directory,
      delegations,
      hosts: mesh.hosts,
      quotaRows: Object.fromEntries(mesh.hosts.names().map((name) => [name, mesh.hosts.get(name).quota ?? {}])),
      clock: usePort(ctx, $refreshClock),
      observe: (key, section) => mesh.observation.peerSnapshot(key, section),
      signal: mesh.signal,
      diagnose: mesh.diagnose,
    })
    directory.setCooldowns((id) => models.quota.cooldownsOf(mesh.node.ref(id)))
    delegations.setCooldowns((ref, reason) => models.quota.recordCooldown(ref, undefined, reason))
    ctx.on('mesh/task-finished', ({ taskId, agent, state }) => {
      if (!mesh.store.task(taskId)) return
      models.refreshQuota(agent)
      if (state === 'completed') models.quota.clearFaults(mesh.node.ref(agent))
    })
    ctx.on('mesh/delegation-finished', ({ record }) => models.refreshRemoteQuota(record.label))
    onClose(ctx, () => models.close())
    ctx.provide('meshModels', models)
    ctx.on('mesh/start', () => {
      models.start()
      every(ctx, mesh.config.pollMs as number, () => models.refreshDue())
    })
  },
})
