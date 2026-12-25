// provenance: synthetic — 假渠道、脚本大脑与假语音端口，不连接真实模型、渠道或记忆库。
import assert from 'node:assert/strict'
import test from 'node:test'
import brainPlugin from '@agent-mesh/brain'
import { definePlugin } from '@agent-mesh/host'
import { sleep } from '@agent-mesh/kernel/crypto'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { AssistantVoice } from '../packages/assistant/assistant/lib/voice-bridge.js'
import { AutomationService } from '../packages/assistant/automation/lib/scheduler.js'
import { assistantHost, ENV, WX } from './helpers/assistant-host.mjs'
import { until } from './helpers.mjs'

/** 把各部件的启动与关闭和渠道动作记进同一张顺序表；重复关闭只记第一次。 */
function trace(t) {
  const order = []
  const add = (entry) => {
    if (!order.includes(entry)) order.push(entry)
  }
  const spy = (name, method, target) => {
    const original = target[method]
    t.mock.method(target, method, function (...args) {
      add(`${method} ${name}`)
      return original.apply(this, args)
    })
  }
  for (const [name, type] of [
    ['automation', AutomationService],
    ['voice', AssistantVoice],
    ['assistant', Assistant],
  ])
    for (const method of ['start', 'close']) spy(name, method, type.prototype)
  return { order, spy, hook: (action, kind) => add(`${action} ${kind}`) }
}
const secrets = (f) => f.host.secrets.list()
const DISABLED = { code: -32004, message: 'Assistant disabled' }

for (const [label, automation] of [
  ['未开启自动化', { enabled: false, assistant: undefined }],
  ['开启自动化但未配置助理', { assistant: undefined }],
]) {
  test(`${label}：不创建渠道、大脑和语音`, async (t) => {
    let listed = 0
    const f = await assistantHost(t, { automation, brain: null, voice: { listUndeliveredCalls: () => void listed++ } })
    await f.host.start()
    await assert.rejects(f.call('assistant.view'), DISABLED)
    await assert.rejects(f.call('assistant.voice.open'), DISABLED)
    await f.close()
    assert.deepEqual(f.events, [])
    assert.equal(listed, 0)
    assert.deepEqual(secrets(f), [])
  })
}

test('只配渠道：关闭先等留言回执发完，再关渠道并清除密钥', async (t) => {
  const sending = Promise.withResolvers()
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  const f = await assistantHost(t, {
    assistant: { enabled: false, brain: undefined },
    hook: (action) => {
      if (action !== 'send') return
      sending.resolve()
      return gate.promise
    },
  })
  await f.host.start()
  await assert.rejects(f.call('assistant.view'), DISABLED)
  f.handlers.wechat.onMessage({ text: '留言', channel: WX })
  await sending.promise
  const closing = f.close()
  await sleep(50)
  assert.ok(!f.events.some(([action]) => action === 'close'))
  assert.equal(secrets(f).length, 2)
  gate.resolve()
  await closing
  assert.deepEqual(
    f.events.slice(-3).map(([action, target]) => [action, target.kind ?? target]),
    [
      ['send', 'wechat'],
      ['close', 'feishu'],
      ['close', 'wechat'],
    ],
  )
  assert.deepEqual(secrets(f), [])
})

test('全部启用：启动顺序、按需读取的记忆服务与关闭顺序', async (t) => {
  const { order, spy, hook } = trace(t)
  const f = await assistantHost(t, { assistant: { patrol: { enabled: false }, memory: { enabled: true } }, hook })
  spy('brain', 'close', f.ctx.meshBrain)
  // 装配之后再替换，确认记忆在用到时才读 MCP 库。
  const read = t.mock.method(f.ctx.meshMcps, 'read', async () => ({}))
  assert.deepEqual(order, ['create feishu', 'create wechat'])
  order.length = 0
  await f.host.start()
  assert.deepEqual(order, ['start automation', 'start assistant', 'start voice', 'start feishu', 'start wechat'])
  const settings = await f.settings()
  assert.equal(settings.channels.length, 2)
  assert.equal(settings.voice.inCall, false)
  await f.call('assistant.turn', { text: '你好' })
  await f.idle()
  await until(() => read.mock.callCount())
  assert.equal(read.mock.calls[0].arguments[0], 'hindsight')
  assert.deepEqual(secrets(f).sort(), [ENV.FS_SECRET, ENV.WX_KEY].sort())
  order.length = 0
  await f.close()
  // 定时任务随停机信号立即停止触发；大脑在助理收尾和渠道关闭之后才释放。
  assert.deepEqual(order, ['close automation', 'close voice', 'close assistant', 'close feishu', 'close wechat', 'close brain'])
  assert.deepEqual(secrets(f), [])
})

const failingVoice = {
  listUndeliveredCalls() {
    throw new Error('voice start failed')
  },
}

test('启动中途失败后关闭：已创建的资源被释放', async (t) => {
  const { order, hook } = trace(t)
  const f = await assistantHost(t, { assistant: { patrol: { enabled: false } }, voice: failingVoice, hook })
  await assert.rejects(f.host.start())
  assert.ok(!f.events.some(([action]) => action === 'start'))
  order.length = 0
  await f.close()
  assert.deepEqual(order, ['close automation', 'close voice', 'close assistant', 'close feishu', 'close wechat'])
  assert.deepEqual(secrets(f), [])
})

test('启动失败时抛出的错误说明原因', async (t) => {
  const f = await assistantHost(t, { assistant: { patrol: { enabled: false } }, voice: failingVoice })
  await assert.rejects(f.host.start(), /voice start failed/)
})

test('装配中途失败：错误原样抛出，已挂载的能力被卸载', async (t) => {
  const { order, hook } = trace(t)
  const { apply, inject, ...def } = brainPlugin
  const broken = definePlugin({
    ...def,
    apply(ctx) {
      ctx.provide('meshBrain', {
        open() {
          throw new Error('assembly failed')
        },
      })
    },
  })
  await assert.rejects(assistantHost(t, { extra: [broken], hook }), /assembly failed/)
  assert.deepEqual(order.slice(0, 5), ['create feishu', 'create wechat', 'close feishu', 'close wechat', 'close automation'])
})
