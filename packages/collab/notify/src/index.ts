import { $clock, definePlugin, every, type NoticeSend, sweep, usePort } from '@agent-mesh/host'
import { writeDiagnostic } from '@agent-mesh/infra/diagnostics'
import { ensure } from '@agent-mesh/kernel/errors'
import { expireRecords } from '@agent-mesh/store/retention'
import type {} from './api.ts'
import { notifySections } from './config.ts'
import { checkDisk, DISK_CHECK_MS, freeBytes } from './disk.ts'
import { SYSTEM_SOURCE } from './message.ts'
import { NOTICES_BUCKET } from './notices.ts'
import { NOTIFY_RPC } from './notify.ts'
import { type NoticeChat, NotifyService, type NotifyServicePorts } from './service.ts'

export * from './api.ts'

/** 多久看一次有没有该兜底的急事。 */
const SWEEP_MS = 5000

export default definePlugin({
  name: 'mesh-notify',
  config: notifySections,
  provide: ['meshNotify'],
  storage: [[NOTICES_BUCKET, 'KV 桶', '自有', '默认 30 天（automation.notices.retentionDays）', 'created']],
  commands: {
    'notify.send': {
      run: ({ meshNotify, mesh }, { scope, args, signal }) => meshNotify.send({ node: mesh.node.name, agent: scope.agentId }, args, signal),
    },
    'notice.list': { run: ({ meshNotify }, { args }) => meshNotify.requireInbox().list(args) },
    'notice.read': { run: ({ meshNotify }, { scope, args }) => meshNotify.requireInbox().read(args.id, { operator: scope.operator === true }) },
    'notice.ack': { guard: 'operator', run: ({ meshNotify }, { args }) => meshNotify.requireInbox().ack(args.id) },
    'notice.post': { guard: 'operator', run: ({ meshNotify }, { args }) => meshNotify.post(args) },
  },
  rpc: {
    // 远端宿主名由对端守护从它自己的调用方身份取得。
    [NOTIFY_RPC]: ({ meshNotify, mesh }, { owner, params, signal }) =>
      meshNotify.send({ node: mesh.node.peer(owner)?.[1].alias || owner, agent: params?.agent, fromPeer: true }, params?.args, signal),
  },
  apply(ctx) {
    const { mesh } = ctx
    const config = mesh.config.automation
    const senders = new Map<string, NoticeSend>()
    const chats = new Map<string, NoticeChat>()
    let direct: NotifyServicePorts['direct']
    if (config?.enabled)
      for (const { id, open, openDirect, chats: chatsOf } of mesh.extensions('noticeChannel')) {
        const refs = chatsOf?.(mesh.config) ?? {}
        const group = open(mesh.config, mesh.env)
        if (group) senders.set(id, group)
        if (group && refs.group) chats.set(id, { kind: id, ref: refs.group })
        const send = openDirect?.(mesh.config, mesh.env)
        if (!send) continue
        ensure(!direct, `Duplicate direct notice channel: ${id}`)
        direct = { send, ...(refs.direct ? { chat: { kind: id, ref: refs.direct } } : {}) }
      }
    const hostNames: Record<string, string> = Object.assign(
      { mesh: SYSTEM_SOURCE, assistant: '助理' },
      ...mesh.extensions('adapter').map(({ manifest }) => manifest.hostNames),
    )
    const notify = new NotifyService({
      store: mesh.store,
      config,
      senders,
      chats,
      direct,
      names: {
        node: (name) => mesh.node.label(name),
        host: (agent, node) => {
          const host = mesh.node.isLocal(node) ? String(mesh.config.agents[agent]?.host ?? agent) : agent
          return hostNames[host] ?? hostNames[agent] ?? agent
        },
      },
      primary: mesh.node.primary,
      peer: mesh.peer,
      audit: (record) => writeDiagnostic(mesh.store, record),
      report: mesh.diagnose,
      now: usePort(ctx, $clock)?.now,
    })
    if (config?.enabled)
      sweep(ctx, ({ now, limit }) =>
        expireRecords(mesh.store, NOTICES_BUCKET, "json_extract(value,'$.created')", now - config.notices.retentionDays * 86400000, limit),
      )
    ctx.provide('meshNotify', notify)
    const { escalations } = notify
    if (escalations)
      ctx.on('mesh/start', () => {
        escalations.start()
        every(ctx, SWEEP_MS, () => escalations.sweep())
      })
    // 从节点的通知由主节点写入收件箱，主节点自己要启用通知才有地方可写。
    if (mesh.node.primary || (config?.enabled && config.notify))
      ctx.on('mesh/start', () => {
        const node = mesh.node.name
        every(ctx, DISK_CHECK_MS, () =>
          checkDisk({
            store: mesh.store,
            node: mesh.node.label(),
            free: () => freeBytes(mesh.config.stateDir as string),
            send: (args) => notify.send({ node, agent: 'mesh' }, args, mesh.signal),
          }),
        )
      })
  },
})
