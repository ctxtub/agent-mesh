import type {} from '@agent-mesh/automation'
import type {} from '@agent-mesh/brain'
import { ASSISTANT_COMMANDS, ASSISTANT_METHODS } from '@agent-mesh/contracts/assistant-commands'
import type {} from '@agent-mesh/delegation'
import { type CommandDef, definePlugin, onClose, sweep } from '@agent-mesh/host'
import type {} from '@agent-mesh/library'
import type {} from '@agent-mesh/notify'
import { expireRecords, RETENTION_MS } from '@agent-mesh/store/retention'
import type {} from '@agent-mesh/tasks'
import type {} from './api.ts'
import { assembleAssistant } from './assembly.ts'
import { assistantSections } from './config.ts'
import { AssistantFacade } from './facade.ts'
import { sweepAssistantMedia } from './io/files.ts'

export * from './api.ts'

const ENDED_RETENTION_MS = 90 * 86400000

/** 助理的状态和密钥都在主节点：其他节点转发过去执行，语音桥只给主节点本机的控制台用。 */
const commands = Object.fromEntries(
  ASSISTANT_METHODS.map((method): [string, CommandDef] => [
    method,
    {
      guard: 'operator',
      guardMessage: 'Assistant access denied',
      ...(ASSISTANT_COMMANDS[method].surface === 'local' ? { local: true } : { primary: true }),
      run: ({ meshAssistant }, call) => meshAssistant.command(call),
    },
  ]),
)

export default definePlugin({
  name: 'mesh-assistant',
  config: assistantSections,
  provide: ['meshAssistant'],
  inject: ['meshAutomation', 'meshBrain', 'meshDelegations', 'meshDirectory', 'meshEngine', 'meshInbox', 'meshMcps', 'meshNotify', 'meshSkills'],
  enabled: (config) => config.automation?.enabled === true,
  disabledMessage: 'Assistant disabled',
  storage: [
    ['assistant-conversations', 'KV 桶', '自有', '全部保留', 'main / last-contact / 各会话的 question:、decision:、delivered:、interjected:'],
    ['assistant-process', 'KV 桶', '自有', '30 天', 'at；轮次的处理过程，每轮至多 256 KiB'],
    ['assistant-works', 'KV 桶', '自有', '结束后 90 天', 'state / updatedAt'],
    ['assistant-actions', 'KV 桶', '自有', '结束后 90 天', 'answeredAt'],
    ['assistant-todos', 'KV 桶', '自有', '结束后 90 天，最多 300 条，写入时清理', 'closedAt'],
    ['assistant-notes', 'KV 桶', '自有', '结束后 90 天，最多 300 条，写入时清理', 'removedAt / expiresAt'],
    ['assistant-inbox', 'KV 桶', '自有', '随通知', 'automation-notices / id'],
    ['assistant-patrol', 'KV 桶', '自有', '单文档，最近 60 次巡查', 'state'],
    ['assistant-logs', 'KV 桶', '自有', '30 天', '主节点；at / level'],
    ['assistant-settings', 'KV 桶', '自有', '长期保留，修改记录最近 100 次', '主节点；current / history'],
    ['assistant/', '目录', '自有', '长期保留', '用户自定义的 SOUL.md / rules.md，没有自定义时不存在'],
    ['assistant/channels/', '目录', '自有', '长期保留', '渠道状态，目录 0700、文件 0600'],
    ['assistant/voice/', '目录', '自有', '长期保留', '通话记录与投递标记，目录 0700、文件 0600'],
    ['assistant/media/', '目录', '自有', '30 天', '渠道、web（网页附件）、outbox（执行方交回的文件）、sent（助理发出的文件）/ 北京日期，目录 0700、文件 0600'],
  ],
  commands,
  apply(ctx) {
    const { mesh } = ctx
    const { store } = mesh
    const facade = new AssistantFacade(ctx, assembleAssistant(ctx))
    const { assistant } = facade
    if (assistant) ctx.meshAutomation.setAssistant(async (args) => assistant.schedule(args))
    sweep(ctx, ({ now, limit, reportError }) => {
      const counts = {
        // 只清理已结束的任务；进行中和待核对的没有到期时间。
        ...expireRecords(
          store,
          'assistant-works',
          "CASE WHEN json_extract(value,'$.state') IN ('done','failed','canceled') THEN json_extract(value,'$.updatedAt') END",
          now - ENDED_RETENTION_MS,
          limit,
        ),
        ...expireRecords(store, 'assistant-actions', "json_extract(value,'$.answeredAt')", now - ENDED_RETENTION_MS, limit),
        ...expireRecords(store, 'assistant-process', "json_extract(value,'$.at')", now - RETENTION_MS, limit),
        ...expireRecords(store, 'assistant-logs', "json_extract(value,'$.at')", now - RETENTION_MS, limit),
      }
      try {
        return { ...counts, 'assistant/media': sweepAssistantMedia(mesh.config.stateDir, now, limit) }
      } catch (error) {
        reportError(error)
        return counts
      }
    })
    onClose(ctx, () => facade.close())
    ctx.provide('meshAssistant', facade)
    ctx.on('mesh/start', () => facade.start())
  },
})
