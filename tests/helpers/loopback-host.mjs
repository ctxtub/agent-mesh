// provenance: synthetic — 回环渠道、脚本大脑与假宿主驱动；助理、委派、任务与审批走真实插件，周期工作由测试推进。
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { CAPABILITIES, configSections, extensionsWith } from '@agent-mesh/base'
import { $clock, definePlugin, provide } from '@agent-mesh/host'
import { Host } from '@agent-mesh/host/host'
import { channelSection } from '@agent-mesh/infra/config/channel-fields'
import { SecretRegistry } from '@agent-mesh/infra/secrets'
import { Store } from '@agent-mesh/store'
import { $assistantBrain } from '../../packages/assistant/brain/lib/api.js'
import { $driverOverrides } from '../../packages/collab/tasks/lib/api.js'
import { validateConfig } from '../config.mjs'
import { loopbackChannel } from '../fixtures/channels/loopback/channel.mjs'
import { createLoopbackServer } from '../fixtures/channels/loopback/index.mjs'
import { fixturePlugins, operator, pluginResolver, TOKEN, tmpRoot, until } from '../helpers.mjs'
import { modelMetaConfig } from '../model-meta.mjs'
import { createScriptedBrain, fakeBrainConfig } from './scripted-brain.mjs'

export const OWNER = 'loop-owner-private-id'
export const LOOP_KEY = 'synthetic-loopback-key'
const env = { LOOP_KEY, TEST_TOKEN: TOKEN }
export const approval = {
  schemaVersion: 'mesh.approval/1',
  kind: 'fixture.tool',
  message: '允许发布吗',
  resource: { type: 'tool', id: 'fixture-tool' },
  risk: { level: 'unknown' },
  grant: { scope: 'once' },
  choices: ['approve', 'decline'],
  host: { requestId: 'fixture-request' },
}

/** 本人只经回环渠道与助理对话的主节点。start 可以重复调用，等于守护重启。 */
export function loopbackHost(t, { identity = { nodeId: 'node-test', alias: 'test' }, executor, driver }) {
  const server = createLoopbackServer()
  const channel = loopbackChannel(server)
  const plugin = definePlugin({ name: 'mesh-channel-loopback', config: [channelSection(channel)], extensions: { channel } })
  const directory = tmpRoot()
  const clock = { now: Date.now() }
  const pending = new Set()
  const timers = {
    set: (fn) => {
      const handle = { fn }
      pending.add(handle)
      return handle
    },
    clear: (handle) => pending.delete(handle),
  }
  // 每步：输入含 when 时依次调用 calls 里的工具，最后回 reply；没有匹配的步骤只回「好的」。
  const script = []
  const prompts = []
  let reply
  const brain = createScriptedBrain(async (messages, tools) => {
    if (messages.length > 2) return { content: reply, toolCalls: [] }
    const text = messages[1].content
    const i = script.findIndex((step) => text.includes(step.when))
    const step = i < 0 ? {} : script.splice(i, 1)[0]
    prompts.push({ text, tools: tools.map((tool) => tool.function.name) })
    reply = step.reply ?? '好的'
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({
      id: `call-${prompts.length}-${n}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    }))
    return { content: toolCalls.length ? '' : reply, toolCalls }
  })

  let host
  const stop = async () => {
    await host?.close()
    host?.store.close()
    host = undefined
  }
  const start = async ({ enabled = true } = {}) => {
    await stop()
    const config = validateConfig(
      {
        schemaVersion: 'mesh.config/2',
        ...identity,
        stateDir: join(directory, 'state'),
        pollMs: 30,
        agents: { one: { plugin: 'fake', cwd: tmpRoot(), connector: 'one' } },
        channel: { modelMeta: modelMetaConfig },
        automation: {
          enabled: true,
          assistant: {
            enabled: true,
            executor,
            brain: fakeBrainConfig(),
            // 时钟从真实时间起步，安静时段取空区间，免得夜里跑测试时不推送。
            patrol: { enabled: false, quietHours: '00:00-00:01' },
            channels: { loopback: { enabled, owner: OWNER, key: 'env:LOOP_KEY' } },
          },
        },
      },
      env,
      { plugins: pluginResolver(), sections: [...configSections, ...plugin.config] },
    )
    host = await Host.create({
      config,
      store: new Store(config.db),
      env,
      secrets: new SecretRegistry(config),
      hosts: { get: pluginResolver(), names: () => Object.keys(fixturePlugins) },
      plugins: [...extensionsWith(fixturePlugins), plugin, ...CAPABILITIES],
      ports: [provide($driverOverrides, new Map([['one', driver]])), provide($assistantBrain, brain), provide($clock, { now: () => clock.now, timers })],
    })
    await host.start()
    return host
  }
  t.after(async () => {
    await stop()
    rmSync(directory, { recursive: true, force: true })
  })

  /** 触发已登记的定时器直到条件成立：守护的周期工作由测试推进。 */
  const pump = (condition) =>
    until(async () => {
      const value = await condition()
      if (value) return value
      for (const handle of [...pending]) {
        pending.delete(handle)
        handle.fn()
      }
    })
  const deliver = (id, text, from = OWNER) => {
    clock.now += 1000
    server.deliver({ id, from, text })
  }
  /** 投递一条本人消息，等到回给这条消息的回复发出。 */
  const say = async (id, text) => {
    const from = server.sent.length
    deliver(id, text)
    const sent = await until(() => server.sent.slice(from).find((e) => e.type === 'text' && e.replyTo === id))
    return sent.text
  }
  const store = () => host.store
  const command = (method, args) => host.command(operator, method, args)
  const works = () => store().all('assistant-works')
  const cards = () =>
    store()
      .all('assistant-actions')
      .filter((card) => card.answeredAt == null)
  /** 等审批卡推到渠道并记下送达，之后的答复才算数。 */
  const pushedCard = async (from) => {
    await pump(() => server.sent.slice(from).some((e) => e.type === 'text' && e.text.includes(approval.message)))
    await pump(() =>
      store()
        .all('assistant-conversations')
        .some((v) => v.sentAt !== undefined),
    )
    return cards()[0]
  }
  /** 派出一件需审批的任务，返回推到渠道的卡。 */
  const dispatched = async (id, title) => {
    const from = server.sent.length
    script.push({ when: title, calls: [['work_create', { title, brief: '需审批' }]], reply: `已派${title}` })
    await say(id, title)
    return pushedCard(from)
  }
  /** 等全部任务完成且回流轮次处理完，避免关闭时仍有在途轮次。 */
  const done = () => pump(() => works().every((v) => v.state === 'done' && !v.events?.length))
  return { server, script, prompts, start, stop, pump, deliver, say, command, works, cards, pushedCard, dispatched, done, store, host: () => host }
}
