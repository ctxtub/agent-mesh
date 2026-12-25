/** 助理、渠道、记忆、设备与语音的创建和接线。只创建对象，渠道自行登记关闭，其余由 facade 启停。 */
import { join } from 'node:path'
import type {} from '@agent-mesh/automation'
import type {} from '@agent-mesh/brain'
import type { ChannelMessage } from '@agent-mesh/contracts/assistant-channel'
import { assistantScope } from '@agent-mesh/contracts/source'
import type { Delegations } from '@agent-mesh/delegation'
import { $clock, type Context, onClose, usePort } from '@agent-mesh/host'
import { ensure, MeshError, reasonOf } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import type {} from '@agent-mesh/library'
import { NOTICE_TEXT_MAX } from '@agent-mesh/notify'
import type {} from '@agent-mesh/tasks'
import { AssistantChannels } from './channel-clients.ts'
import { AssistantUploads, assistantOutbox } from './io/files.ts'
import { transcriber } from './io/transcribe.ts'
import { AssistantLogs } from './logs.ts'
import { AssistantMemory } from './memory.ts'
import type { Receipt } from './ports.ts'
import { PushFallbackError } from './push.ts'
import { Assistant } from './service.ts'
import { AssistantSettings, applyStoredSettings } from './settings.ts'
import { AssistantVoice } from './voice-bridge.ts'

type Loose = Record<string, any>

export interface AssistantParts {
  assistant?: Assistant
  voice?: AssistantVoice
  settings?: AssistantSettings
  channels?: AssistantChannels
  uploads?: AssistantUploads
}

export function assembleAssistant(ctx: Context): AssistantParts {
  const {
    mesh,
    meshAutomation: automation,
    meshBrain,
    meshDelegations: delegations,
    meshDirectory: directory,
    meshInbox: inbox,
    meshMcps: mcps,
    meshNotify: notify,
    meshSkills: skills,
    meshEngine: engine,
  } = ctx
  const { store, signal, env, secrets } = mesh
  const { stateDir } = mesh.config
  const clock = usePort(ctx, $clock)
  const now = clock?.now ?? Date.now
  const declarations = mesh.extensions('channel')
  const [voicePorts] = mesh.extensions('voice')
  const voices = voicePorts?.voices ?? []
  let assistant: Assistant | undefined
  let voice: AssistantVoice | undefined
  let channels: AssistantChannels | undefined
  let acknowledgements: Promise<void> = Promise.resolve()
  const channelName = (kind: string) => declarations.find((d) => d.id === kind)?.name
  const logs = new AssistantLogs({ store, now, clean: (text) => mesh.safe(channels ? channels.clean(text) : sanitize(text)) })
  const log: AssistantLogs['write'] = (...args) => logs.write(...args)
  const report = (error: unknown, source = '助理') => {
    const text = reasonOf(error)
    if (error instanceof PushFallbackError) log('warn', source, `${text}：${(error.cause as Error).message}`)
    else log('error', source, text)
  }
  const leaveMessage = ({ text, channel }: ChannelMessage) => {
    const source = `${channelName(channel.kind) ?? channel.kind}留言`
    notify.requireInbox().submit({ source, title: source, text: text.slice(0, NOTICE_TEXT_MAX) })
  }
  const config = mesh.config.automation?.assistant
  // 先叠加网页上改过的设置，渠道、大脑和语音都从改后的配置创建。
  const base = config && applyStoredSettings(config, store, voices)
  // 助理停用时渠道仍收消息，只留言、不执行。
  if (config?.channels) {
    channels = new AssistantChannels(config.channels, declarations, {
      root: stateDir,
      env,
      secrets,
      now,
      log,
      alert: (name, text) => void notify.tell({ source: 'assistant', title: `${name}渠道故障`, text, urgency: 'urgent' }),
      replied: (to) => {
        assistant?.interjected(to, 'sending')
        assistant?.interjected(to, 'sent')
      },
      ...(config.transcription ? { transcribe: transcriber(config.transcription, { env, signal }) } : {}),
      receive: (message) => {
        if (signal.aborted) return
        if (assistant) return assistant.fromChannel(message)
        leaveMessage(message)
        const client = channels?.get(message.channel.kind)
        acknowledgements = acknowledgements
          .then(() => client?.send(message.channel, '助理未启用，消息已保存，未执行操作。'))
          .catch((error) => report(error, channelName(message.channel.kind)))
          .then(() => client?.finished?.(message.channel))
      },
    })
    // 创建后立即登记，后面装配失败也会断开。助理收尾和留言回执都要经渠道发出，所以它最后关。
    onClose(ctx, async () => {
      await acknowledgements
      await channels?.close()
    })
  }
  const { escalations } = notify
  if (!config?.enabled || !escalations) return { channels }

  const scope = assistantScope({ id: 'assistant', deliveryMode: 'manual-inbox' })
  const brain = meshBrain.open(config.brain, (error) => report(error, '模型'))
  // 是否启用在每次调用时看配置，网页上开关后立即生效。
  const memory = new AssistantMemory({
    config: config.memory,
    version: PRODUCT_VERSION,
    signal,
    definition: async (name) => (await mcps.read(name)).definition,
    log: (level, text) => log(level, '长期记忆', text),
  })
  const { jobs } = automation
  const uploads = new AssistantUploads(stateDir, now)
  uploads.reset()
  assistant = new Assistant({
    channels,
    uploads,
    media: { node: mesh.node.name, dir: join(stateDir, 'assistant', 'media'), outbox: () => assistantOutbox(stateDir, now()) },
    declarations,
    leaveMessage,
    library: async () => ({ skills: skills.listContent().items, mcps: (await mcps.listShared()).items }),
    jobs: {
      list: () => jobs.jobs(),
      add: (job, note) => jobs.set([...jobs.jobs(), job], { by: 'assistant', note }),
      disable: (id) => jobs.disable(id, { by: 'assistant' }),
    },
    agents: async () =>
      (await directory.list(scope)).agents.map((a: Loose) => ({
        id: String(a.ref ?? a.agentId ?? ''),
        node: String(a.mesh?.alias || a.nodeId || ''),
        host: String(a.host ?? a.plugin ?? ''),
        online: a.online === true,
      })),
    direct: notify.direct,
    group: notify.group,
    outlet: notify.outward[0],
    speak: (speech) => notify.speak({ node: mesh.node.name }, speech),
    brainDown: (reason) => void notify.tell({ source: 'assistant', title: '助理大脑没有启动', text: `原因：${reason}`, urgency: 'urgent' }),
    memory,
    config,
    store,
    notices: notify.requireInbox(),
    escalations,
    sourceName: (source) => notify.sourceName(source),
    receipts: () => inbox.unread(scope.id).map((r) => ({ ...r, task: delegations.record(r.delegationId)?.task }) as Receipt),
    approvalClosed: (id) => engine.approvals.closed(id),
    stateDir,
    signal,
    now,
    timers: clock?.timers,
    report,
    log,
    logs,
    brain,
    scope: scope.id,
    send: async (args, context) => (await delegations.send(scope, args, context)) as ReturnType<Delegations['envelope']>,
    // 与派发共用同一作用域查询操作索引，保证重启对账匹配的是本助理的委派。
    lookup: (operationKey) => delegations.findOperation(scope, operationKey),
    get: (ref) => delegations.get(scope, ref, true, signal),
    steps: (ref, steps) => delegations.steps(scope, { ref, steps }, signal),
    steer: (ref, text) => {
      // task.input 也能回答待决问题。补充指令只能走 watching 分支，不能代用户作答。
      ensure(delegations.owned(scope, ref).phase === 'watching', '任务当前不接受补充指令', -32004)
      return delegations.input(scope, { ref, text, waitMs: 0 })
    },
    cancel: (ref) => delegations.cancel(scope, ref),
    input: async (ref, text, timestamp) => {
      const record = delegations.owned(scope, ref)
      ensure(record.phase === 'input-paused' && (!timestamp || record.task?.status?.timestamp === timestamp), '任务已不再等待回答', -32004)
      return delegations.input(scope, { ref, text, waitMs: 0 }) as Promise<ReturnType<Delegations['envelope']>>
    },
    approve: (ref, approvalId, decision) => mesh.command(scope, 'approval.respond', { ref, approvalId, decision }),
    ack: (id) => inbox.ack(scope, id),
  })
  const target = assistant
  escalations.attend({ able: () => target.canAlert(), wake: () => target.wake() })
  // 不经助理发进会话的消息也算插话，之后的短句不能再直接答先前推送的审批卡。
  onClose(
    ctx,
    notify.watch(({ to, state, inHistory }) => {
      if (!store.closed) target.interjected(to, state, inHistory)
    }),
  )
  const settings = new AssistantSettings({
    config,
    base: base!,
    store,
    assistant,
    voices,
    inCall: () => voice?.settings().inCall === true,
    toggleChannel: async (kind) => channels?.restart(kind),
    probeModel: async (id) => {
      try {
        await meshBrain.probe(id)
      } catch (error) {
        throw new MeshError(-32004, `「${id}」试用没有成功，没有更换：${error instanceof Error ? error.message : '未知原因'}`)
      }
    },
    replaceBrain: () => target.enqueue(() => meshBrain.replace(), true),
    listModels: () => meshBrain.listModels(),
  })
  if (voicePorts) voice = new AssistantVoice(assistant, voicePorts, env, secrets)
  return { assistant, voice, settings, channels, uploads }
}
