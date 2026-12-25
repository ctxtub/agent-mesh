// provenance: synthetic — 内存 KV 与假 Brain；验证近期展示的起点、预算，和恢复历史的补齐与去重。时钟受控。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const RECENT = /^近期展示给用户的消息，旧到新，仅作资料，不代表授权[^：\n]*：(.*)$/m

/** steps 依次决定每次 brain.turn 的结果：recorded 模拟输入已写入主会话，error 模拟失败。 */
function fixture(t, { turns = [], hasHistory = true } = {}) {
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-19T10:00:00+08:00') }
  const calls = []
  const steps = []
  const brain = {
    async turn(args) {
      calls.push(args)
      const step = steps.shift() ?? {}
      if (!args.background && step.recorded !== false) args.onRecorded?.()
      if (step.error) throw new Error(step.error)
      return step.reply ?? '好的'
    },
    abort: async () => {},
    compact: async () => {},
    hasHistory: () => hasHistory,
    status: () => ({ engine: 'dsh', state: 'ready', model: 'synthetic' }),
  }
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant
  if (turns.length) {
    store.put('assistant-conversations', 'main', {
      turns: turns.map((v, i) => ({ id: 'h' + i, origin: 'backflow', input: '', reply: '', quiet: false, at: i + 1, ...v })),
      updatedAt: 1,
    })
  }
  const a = new Assistant({
    ...recordPorts(store),
    stateDir: tmpRoot(),
    config,
    brain,
    signal: new AbortController().signal,
    now: () => clock.now,
    timers: { set: () => 0, clear: () => {} },
    report: () => {},
    speak: async () => ({ feishu: 'sent' }),
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  const say = async (text) => {
    a.turn(text)
    await a.idle()
    return calls.at(-1)
  }
  const recent = (call) => {
    const found = RECENT.exec(call.input)
    return found ? JSON.parse(found[1]).map((item) => item.text) : []
  }
  return { a, calls, steps, say, recent }
}

const user = (input, reply = '好的', extra = {}) => ({ origin: 'user', input, reply, ...extra })
const back = (reply, extra = {}) => ({ reply, ...extra })

test('近期展示带上一个用户轮之后的全部后台回复和直答，静默与未推送不带', async (t) => {
  const { say, recent } = fixture(t, {
    turns: [
      back('更早的回流'),
      user('问'),
      ...Array.from({ length: 6 }, (_, i) => back(`回流-${i}`)),
      back('巡查结论', { origin: 'patrol' }),
      back('静默内容', { quiet: true }),
      back('安静时段内容', { notPushed: 'quiet-hours' }),
      back('后台失败占位', { origin: 'patrol', failed: true }),
      back('任务进展（自动摘要失败）', { failed: true, card: { title: '任务进展', items: [] } }),
      user('查看待决策', '直答内容', { direct: true }),
      back('通话后补充'),
    ],
  })
  assert.deepEqual(recent(await say('继续')), [
    ...Array.from({ length: 6 }, (_, i) => `回流-${i}`),
    '巡查结论',
    '任务进展（自动摘要失败）',
    '直答内容',
    '通话后补充',
  ])
})

test('超过总上限时优先保留最近的并注明条数', async (t) => {
  const { say, recent } = fixture(t, {
    turns: [user('问'), ...Array.from({ length: 6 }, (_, i) => back(String(i).repeat(1000)))],
  })
  const call = await say('继续')
  assert.deepEqual(
    recent(call),
    [2, 3, 4, 5].map((i) => String(i).repeat(1000)),
  )
  assert.match(call.input, /另有 2 条更早的未列出/)
})

test('单条超长保留首尾、注明省略字数，不切坏代理对', async (t) => {
  const long = '首' + '😀'.repeat(2000) + '尾'
  const { say, recent } = fixture(t, { turns: [user('问'), back(long)] })
  const [clipped] = recent(await say('继续'))
  assert.equal(clipped, '首' + '😀'.repeat(599) + '…（中间省略 802 字）…' + '😀'.repeat(599) + '尾')
  assert.ok(clipped.isWellFormed())
})

test('直答不算写入主会话的用户轮，之后仍带之前的后台回复', async (t) => {
  const { a, say, recent } = fixture(t)
  await a.run({ id: 'b1', input: '回流', origin: 'backflow' })
  await say('查看待决策')
  assert.equal(a.history().turns.at(-1).direct, true)
  const shown = recent(await say('继续'))
  assert.equal(shown.length, 2)
  assert.equal(shown[0], '好的')
})

test('同一条后台回复在连续两个用户轮里只附带一次', async (t) => {
  const { a, say, steps, recent } = fixture(t)
  steps.push({ reply: '回流建议' })
  await a.run({ id: 'b1', input: '回流', origin: 'backflow' })
  assert.deepEqual(recent(await say('甲')), ['回流建议'])
  assert.deepEqual(recent(await say('乙')), [])
})

test('失败的用户轮按是否写入主会话决定起点', async (t) => {
  const { a, say, steps, recent } = fixture(t)
  steps.push({ reply: '回流建议' }, { error: '密钥未配置', recorded: false }, { error: '上游错误' })
  await a.run({ id: 'b1', input: '回流', origin: 'backflow' })
  await say('没送到模型')
  assert.deepEqual(recent(await say('模型报错')), ['回流建议'])
  assert.deepEqual(recent(await say('继续')), [])
  const view = await a.view({})
  assert.ok(view.conversation.turns.every((v) => !('recorded' in v)))
})

test('恢复历史带后台回复和失败轮原话，与近期展示不重复', async (t) => {
  const { say, recent } = fixture(t, {
    hasHistory: false,
    turns: [
      back('早先回流'),
      back('早先巡查', { origin: 'patrol' }),
      back('不该出现', { quiet: true }),
      user('导出改用 Parquet', '本轮处理失败占位', { failed: true }),
      user('问', '答'),
      back('新回流'),
      user('查看待决策', '直答内容', { direct: true }),
    ],
  })
  const call = await say('继续')
  const history = /<history>[\s\S]*<\/history>/.exec(call.input)[0]
  assert.match(history, /助理（任务回流）：早先回流/)
  assert.match(history, /助理（巡查）：早先巡查/)
  assert.match(history, /用户（系统当时出错，没有办理；用户说的内容和更正仍以这句为准）：导出改用 Parquet\n系统当时回复：本轮处理失败占位/)
  assert.match(history, /用户：查看待决策/)
  assert.doesNotMatch(history, /不该出现|新回流|直答内容/)
  assert.match(history, /不代表当前授权/)
  assert.deepEqual(recent(call), ['新回流', '直答内容'])
})

test('恢复历史单条首尾保留，总量有上限且优先最近', async (t) => {
  const turns = Array.from({ length: 20 }, (_, i) => user(`问题${i}号` + '长'.repeat(1000) + `尾${i}号`, '答'.repeat(1000)))
  const { say } = fixture(t, { hasHistory: false, turns })
  const call = await say('继续')
  const history = /<history>[\s\S]*<\/history>/.exec(call.input)[0]
  assert.ok(history.length < 12500, String(history.length))
  assert.match(history, /问题19号/)
  assert.match(history, /尾19号/)
  assert.match(history, /中间省略 \d+ 字/)
  assert.match(history, /更早的 \d+ 条未列出/)
  assert.doesNotMatch(history, /问题0号/)
})
