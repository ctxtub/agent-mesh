// provenance: synthetic — 假渠道、假语音与脚本大脑；助理、渠道、通知和定时任务的装配走真实插件树。

import { $clock, definePlugin, provide } from '@agent-mesh/host'
import voicePlugin from '@agent-mesh/voice-gemini'
import { $assistantBrain } from '../../packages/assistant/brain/lib/api.js'
import { hostFixture, operator, until, withFactories } from '../helpers.mjs'
import { createScriptedBrain, fakeBrainConfig } from './scripted-brain.mjs'

export const WX = { kind: 'wechat', ref: 'wx-owner', messageId: 'message1' }
export const FS = { kind: 'feishu', ref: 'chat', messageId: 'message2' }
export const ENV = { WX_KEY: 'synthetic-wechat-token', FS_SECRET: 'synthetic-feishu-secret', TEST_TOKEN: 'synthetic-model-key-0123456789abcdef' }
export const CHANNELS = {
  wechat: { enabled: true, baseUrl: 'https://example.invalid', accountId: 'wx-account', ownerUserId: WX.ref, token: 'env:WX_KEY' },
  feishu: { enabled: true, ownerOpenIds: ['ou-owner'], appId: 'cli-id', appSecret: 'env:FS_SECRET' },
}
/** 配置了个人对话的渠道表，与 directSend 一起用。 */
export const DIRECT_CHANNELS = { ...CHANNELS, feishu: { ...CHANNELS.feishu, ownerChatId: FS.ref } }

/** 同名插件换掉部分扩展实现，配合 extra 使用；只用于没有自己 apply 的扩展插件。 */
export function withExtensions({ apply, inject, provide: _, ...def }, extensions) {
  return definePlugin({ ...def, extensions: { ...def.extensions, ...extensions } })
}

const noticeChannel = (group, direct) => ({
  id: 'feishu',
  open: () => group,
  openDirect: () => direct,
  chats: () => ({ group: 'group-chat', direct: direct && FS.ref }),
})

/**
 * 装配一个带助理的节点，两个渠道都是假实例。
 * noticeSend 是发群，directSend 是发本人私聊；给了 directSend 就算配置了个人对话，会话是 FS.ref。
 * hook(动作, 渠道, ...参数) 在渠道动作生效前调用，抛错即该动作失败；status(渠道, 配置) 覆盖上报的状态。
 */
export async function assistantHost(
  t,
  {
    alias = 'test',
    assistant = {},
    automation = {},
    channels = CHANNELS,
    brain = createScriptedBrain(async () => ({ content: '好的', toolCalls: [] })),
    clock,
    hook = () => {},
    status = () => ({}),
    voice = { listUndeliveredCalls: () => [] },
    noticeSend,
    directSend,
    extra = [],
    ports = [],
    ...options
  } = {},
) {
  const events = []
  const handlers = {}
  const configs = {}
  const factory = (kind) => (config, deps) => {
    handlers[kind] = deps
    configs[kind] = config
    const act = async (name, ...args) => {
      await hook(name, kind, ...args)
      events.push([name, ...args])
    }
    events.push(['create', kind])
    hook('create', kind)
    return {
      kind,
      start() {
        events.push(['start', kind])
        hook('start', kind)
      },
      close: () => act('close', kind),
      send: (to, text) => act('send', to, text),
      typing: (to, on) => act('typing', to, on),
      sendFile: (to, path) => act('file', to, path),
      // 和真实渠道一样，只有飞书要知道什么时候处理完。
      ...(kind === 'feishu' ? { finished: (to) => events.push(['finished', to]) } : {}),
      status: () => ({ kind, enabled: true, state: 'connected', ...status(kind, config) }),
    }
  }
  const [feishu, wechat] = withFactories({ feishu: factory('feishu'), wechat: factory('wechat') })
  const f = await hostFixture(t, {
    ...options,
    env: ENV,
    config: {
      alias,
      ...(options.agents ? { agents: options.agents } : {}),
      automation: {
        enabled: true,
        assistant: { enabled: true, brain: fakeBrainConfig(), ...(channels ? { channels } : {}), ...assistant },
        ...automation,
      },
      ...options.config,
    },
    extra: [
      noticeSend || directSend ? withExtensions(feishu, { noticeChannel: noticeChannel(noticeSend, directSend) }) : feishu,
      wechat,
      withExtensions(voicePlugin, { voice: { ...voicePlugin.extensions.voice, ...voice } }),
      ...extra,
    ],
    ports: [...(brain ? [provide($assistantBrain, brain)] : []), ...(clock ? [provide($clock, clock)] : []), ...ports],
  })
  const { host, store } = f
  const call = (method, args = {}) => host.command(operator, method, args)
  return {
    ...f,
    events,
    handlers,
    configs,
    call,
    facade: host.ctx.get('meshAssistant'),
    settings: () => call('assistant.view', { panel: 'settings' }),
    /** 等对话处理完，返回对话视图。 */
    idle: () =>
      until(async () => {
        const view = await call('assistant.view')
        return !view.conversation.busy && view
      }),
    sends: () => events.filter(([name]) => name === 'send'),
    /** 各模块的过期清理跑一轮，返回删除条数。 */
    sweep(now) {
      const reportError = (error) => {
        throw error
      }
      return Object.assign({}, ...[...host.sweeps].map((run) => run({ now, limit: 500, reportError })))
    },
    audits: () => store.all('diagnostics').filter((row) => row.kind === 'assistant.command'),
  }
}
