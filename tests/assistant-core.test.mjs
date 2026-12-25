// provenance: synthetic — 模型和时钟为测试替身，回执由真实 Inbox.deliverResult 写入。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { Inbox } from '../packages/collab/delegation/lib/inbox.js'
import { validateAutomation } from './config.mjs'
import { assistantHost } from './helpers/assistant-host.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const job = { title: '磁盘', brief: '查看剩余空间' }
const call = (name, args = {}) => ({ content: '', toolCalls: [{ id: 'one', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const config = (a = {}) => validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), ...a } }, { role: 'primary' }).assistant
function fixture(t, options = {}) {
  const store = new Store(':memory:')
  const inbox = new Inbox(store)
  const seen = [],
    sent = [],
    replies = [],
    errors = []
  const clock = { now: Date.parse('2026-12-18T15:00:00Z') }
  const start = clock.now
  const scope = { id: 'assistant' }
  const brain = createScriptedBrain(async (messages, tools) => {
    seen.push({ messages: structuredClone(messages), names: tools.map((x) => x.function.name) })
    return (await replies.shift()) ?? { content: '好的', toolCalls: [] }
  })
  const p = {
    ...recordPorts(store),
    stateDir: tmpRoot(),
    signal: new AbortController().signal,
    now: () => clock.now,
    config: config(options),
    report: (e) => errors.push(e),
    brain,
    send: async (args) => {
      sent.push(args)
      return {
        delegationRef: 'delegation:d' + sent.length,
        conversation: 'c' + sent.length,
        target: { nodeId: 'test', agentId: 'one' },
        disposition: 'pending',
      }
    },
    get: async () => ({ disposition: 'pending', progress: { lastActivityAt: start } }),
    ack: (id) => inbox.ack(scope, id),
  }
  const a = new Assistant(p)
  const receipt = (id, text, scope = 'assistant') =>
    inbox.deliverResult({
      id,
      scope,
      phase: 'settled',
      deliveryMode: 'manual-inbox',
      task: { status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text }] }] },
    })
  t.after(async () => {
    await a.ready
    await a.idle()
    store.close()
    assert.deepEqual(errors, [])
  })
  return { a, p, brain, store, clock, seen, sent, replies, receipt }
}
test('用户权限、上限、夜间边界、独立文件和同会话续派', async (t) => {
  const { a, p, seen, sent, replies, receipt } = fixture(t, { maxRunning: 1 })
  replies.push(call('work_create', job), call('work_create', job))
  const { turnId } = a.turn('查磁盘')
  await a.idle()
  for (const name of ['SOUL.md', 'rules.md']) assert.equal(existsSync(join(p.stateDir, 'assistant', name)), false)
  assert.equal(a.view().conversation.turns[0].id, turnId)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'auto')
  assert.match(sent[0].text, /agent_mesh_request_input/)
  assert.match(seen[2].messages.at(-1).content, /已有 1 件在跑/)
  assert.match(seen[0].messages[1].content, /"night":false/)
  assert.ok(seen[0].names.includes('work_stop'))
  assert.ok(!seen[0].names.includes('stay_quiet'))
  receipt('d1', '细节\n结论：足够')
  await a.tick()
  await a.idle()
  const w = a.view().board.done.items[0]
  assert.equal(w.conclusion, '细节\n结论：足够')
  await a.ledger
    .tools(false, () => {})
    .get('work_message')
    .run(JSON.stringify({ id: w.id, text: '再查' }))
  assert.deepEqual(sent[1], { to: 'test/one', conversation: 'c1', text: '再查', waitMs: 0 })
})
test('忙时两次投递合并，非用户轮拒绝派活、停止，用户任务结果不能静默，重启不重放', async (t) => {
  const { a, p, seen, sent, replies, receipt, store } = fixture(t)
  for (const title of ['甲', '乙']) await a.ledger.dispatch(title, '任务')
  const gate = Promise.withResolvers()
  replies.push(gate.promise, call('work_create', job), call('work_propose', job), call('stay_quiet', { reason: '无需打扰' }))
  a.turn('等一下')
  receipt('d1', '开头\n结论：完成')
  receipt('d0', '别的作用域', 'frontdesk')
  await a.tick()
  receipt('d2', '第一行\n第二行')
  await a.tick()
  gate.resolve({ content: '好', toolCalls: [] })
  await a.idle()
  const view = a.view()
  assert.equal(view.conversation.turns.length, 2)
  const last = view.conversation.turns.at(-1)
  assert.deepEqual(last.card.items.map((i) => i.text).sort(), ['完成', '第一行'].sort())
  assert.equal(last.quiet, false)
  assert.match(seen.at(-1).messages.at(-1).content, /这一轮必须回复用户/)
  assert.equal(last.reply, '好的')
  assert.equal(last.origin, 'backflow')
  assert.ok(!seen[1].names.includes('work_create') && !seen[1].names.includes('work_stop'))
  assert.equal(view.actions[0].kind, 'proposal')
  assert.equal(sent.length, 2)
  assert.equal(store.all('inbox').filter((r) => r.status === 'unread').length, 1)
  const r = store.all('inbox').find((i) => i.scope === 'assistant')
  store.put('inbox', r.id, { ...r, status: 'unread' })
  const restart = new Assistant(p)
  await restart.tick(true)
  await restart.idle()
  assert.equal(restart.view().conversation.turns.length, 2)
})
test('空闲不调用模型，卡住两次熔断，用户发言或新活动重置', async (t) => {
  const { a, p, clock, seen } = fixture(t)
  const w = await a.ledger.dispatch('任务', '说明')
  await a.tick()
  await a.idle()
  assert.equal(seen.length, 0)
  clock.now += 1200001
  for (let i = 0; i < 3; i++) {
    await a.tick()
    await a.idle()
    clock.now += 60000
  }
  assert.equal(seen.length, 2)
  assert.equal(a.ledger.work(w.id).wakeCount, 2)
  a.turn('进度')
  await a.idle()
  assert.equal(a.ledger.work(w.id).wakeCount, 0)
  await a.tick()
  await a.idle()
  assert.equal(a.ledger.work(w.id).wakeCount, 1)
  clock.now += 60000
  p.get = async () => ({ progress: { lastActivityAt: clock.now } })
  await a.tick()
  await a.idle()
  assert.equal(a.ledger.work(w.id).wakeCount, 0)
})
test('状态时间不动但转录还在前进，不算卡住', async (t) => {
  const { a, p, clock, seen } = fixture(t)
  const w = await a.ledger.dispatch('任务', '说明')
  p.steps = async () => ({ steps: [{ ts: clock.now }] })
  clock.now += 1200001
  const fresh = clock.now - 1000
  p.steps = async () => ({ steps: [{ ts: fresh }] })
  await a.tick()
  await a.idle()
  assert.equal(seen.length, 0)
  assert.equal(a.ledger.work(w.id).wakeCount, 0)
  // 对照：转录也停了，超过阈值后才提醒。
  clock.now += 1200001
  await a.tick()
  await a.idle()
  assert.equal(a.ledger.work(w.id).wakeCount, 1)
})
test('启动逐件对账，无记录和 uncertain 都只出恢复卡', async (t) => {
  const { a, p, sent } = fixture(t)
  await a.ledger.dispatch('一', '说明')
  await a.ledger.dispatch('二', '说明')
  p.get = async (ref) => {
    if (ref.endsWith('1')) throw Error('missing')
    return { disposition: 'uncertain' }
  }
  await a.tick(true)
  await a.idle()
  assert.deepEqual(
    a.view().board.pending.map((w) => w.state),
    ['unknown', 'unknown'],
  )
  assert.deepEqual(
    a.view().actions.map((x) => x.kind),
    ['recovery', 'recovery'],
  )
  assert.equal(sent.length, 2)
})
test('04:30 忙时推迟，闲后调 compact()，历史仍可分页', async (t) => {
  const { a, brain, replies, clock } = fixture(t)
  for (let i = 0; i < 51; i++) a.turn(String(i))
  await a.idle()
  const page = a.view().conversation
  assert.equal(page.turns.length, 50)
  assert.equal(a.view({ before: page.nextBefore }).conversation.turns.length, 1)
  clock.now = Date.parse('2026-12-18T20:30:00Z')
  const gate = Promise.withResolvers()
  replies.push(gate.promise)
  a.turn('忙')
  await a.tick()
  assert.equal(brain.compactCount, 0)
  assert.equal(a.history().compactedAt, undefined)
  gate.resolve({ content: '好', toolCalls: [] })
  await a.idle()
  clock.now += 5000
  await a.tick()
  await a.idle()
  assert.equal(brain.compactCount, 1)
  assert.equal(a.history().compactedAt, clock.now)
})
test('04:30 压缩失败只报告一次，当天不再每分钟重试', async (t) => {
  const { a, p, brain, clock } = fixture(t)
  const errors = []
  p.report = (e) => errors.push(e)
  a.turn('你好')
  await a.idle()
  brain.compact = async () => {
    brain.compactCount++
    throw new Error('压缩失败')
  }
  clock.now = Date.parse('2026-12-18T20:30:00Z')
  await a.tick()
  await a.idle()
  clock.now += 60000
  await a.tick()
  await a.idle()
  clock.now += 60000
  await a.tick()
  await a.idle()
  assert.equal(brain.compactCount, 1)
  assert.equal(errors.filter((e) => e?.message === '压缩失败').length, 1)
  assert.equal(a.history().compactedAt, undefined)
  assert.equal(a.history().compactAttemptAt, clock.now - 120000)
})
test('90 天只清理结束任务与已答卡片', async (t) => {
  const { store, sweep } = await assistantHost(t)
  for (const state of ['running', 'waiting', 'unknown', 'done', 'failed', 'canceled']) store.put('assistant-works', state, { state, updatedAt: 1 })
  store.put('assistant-actions', 'a', { answeredAt: 1 })
  store.put('assistant-actions', 'b', {})
  store.put('assistant-conversations', 'main', { updatedAt: 1 })
  sweep(Date.parse('2026-12-18T15:00:00Z'))
  assert.deepEqual(
    store
      .all('assistant-works')
      .map((w) => w.state)
      .sort(),
    ['running', 'unknown', 'waiting'],
  )
  assert.equal(store.all('assistant-actions').length, 1)
  assert.equal(store.all('assistant-conversations').length, 1)
})
test('命令只信认证身份，忽略伪造来源，审计不含正文', async (t) => {
  const { host: node, call, idle, audits } = await assistantHost(t)
  await assert.rejects(node.command({ agentId: 'two' }, 'assistant.view', { agentId: 'one' }), { code: -32004 })
  const host = { id: 'host', agentId: 'one', deliveryMode: 'manual-inbox' }
  await assert.rejects(node.command(host, 'assistant.view'), { code: -32004 })
  const { turnId } = await call('assistant.turn', { text: '测试正文', origin: 'backflow' })
  const view = await idle()
  assert.equal(view.conversation.turns[0].id, turnId)
  assert.equal(view.conversation.turns[0].origin, 'user')
  // 只读的 assistant.view 不写诊断，其余命令只记元数据。
  assert.ok(audits().every((x) => x.method !== 'assistant.view'))
  assert.ok(audits().some((x) => x.by === 'operator' && x.method === 'assistant.turn'))
  assert.doesNotMatch(JSON.stringify(audits()), /测试正文/)
})

test('同步完成、迟到的回执和停止都按委派编号去重', async (t) => {
  const { a, p, receipt } = fixture(t)
  p.send = async () => ({ delegationRef: 'delegation:d1', conversation: 'c', disposition: 'completed', message: { parts: [{ text: '完成' }] } })
  await a.ledger.dispatch('立即返回', '任务')
  receipt('d1', '完成')
  await a.tick()
  await a.idle()
  assert.equal(a.view().conversation.turns.length, 1)
  assert.equal(a.view().conversation.turns[0].card.items.length, 1)
  await assert.rejects(a.ledger.stop('别人的委派'), { code: -32001 })
})

test('配置默认关闭、上限和严格字段校验', () => {
  assert.equal(validateAutomation({ enabled: true }, { role: 'primary' }).assistant, undefined)
  assert.equal(config().maxRunning, 3)
  assert.equal(config().tickMs, 5000)
  for (const invalid of [{ maxRunning: 0 }, { executor: 'host' }, { memory: { enabled: 'yes' } }, { origin: 'user' }]) assert.throws(() => config(invalid))
})

test('补充、读取最近步骤和停止只使用台账中的委派', async (t) => {
  const { a, p } = fixture(t)
  const w = await a.ledger.dispatch('一', '说明')
  const calls = []
  p.steer = async (ref, text) => {
    calls.push([ref, text])
  }
  p.steps = async (ref, count) => {
    calls.push([ref, count])
    return { steps: ['第一步'] }
  }
  p.cancel = async (ref) => {
    calls.push([ref])
    return { disposition: 'canceled' }
  }
  const tools = a.ledger.tools(true, () => {})
  const invoke = (name, args) => tools.get(name).run(JSON.stringify({ id: w.id, ...args }))
  await invoke('work_message', { text: '补充' })
  assert.deepEqual((await invoke('work_read', { steps: 1 })).steps, ['第一步'])
  await assert.rejects(invoke('work_stop', { origin: 'user' }))
  assert.deepEqual(await invoke('work_stop'), { ok: true })
  assert.equal(a.view().board.done.items[0].state, 'canceled')
  assert.deepEqual(calls, [['delegation:d1', '补充'], ['delegation:d1', 1], ['delegation:d1']])
})

test('拒绝缺失 brain，网页轮和后台轮不能互相冒充', async (t) => {
  assert.throws(() => validateAutomation({ enabled: true, assistant: { enabled: true } }, { role: 'primary' }), /brain/)
  const { call, idle } = await assistantHost(t)
  await call('assistant.turn', { text: '你好', origin: 'system' })
  const [turn] = (await idle()).conversation.turns
  assert.equal(turn.origin, 'user')
  assert.equal(turn.reply, '好的')
})
test('用户和回流都有待办便签工具，摘要在 turnState 前', async (t) => {
  const { a, seen } = fixture(t)
  for (const user of [true, false]) {
    const tools = a.ledger.tools(user, () => {})
    for (const kind of ['todo', 'note']) for (const op of ['add', 'update', 'list', 'read']) assert.ok(tools.has(kind + '_' + op))
  }
  await a.memo
    .tools('user')
    .get('note_add')
    .run(JSON.stringify({ title: '背景' }))
  a.turn('你好')
  await a.idle()
  const content = seen[0].messages[1].content
  assert.match(content, /<memo>.*背景.*<\/memo>\s*<turnState>/s)
})

test('排队的本人消息优先，前后台各自保序，失败轮在交接里标明处理失败', async (t) => {
  const { a, brain, p } = fixture(t)
  const calls = [],
    errors = []
  p.report = (e) => errors.push(e)
  brain.setHasHistory(true)
  brain.turn = async (args) => {
    calls.push(args)
    if (calls.length === 1) throw Error('offline')
    return '收到'
  }
  for (const id of ['甲', '乙']) a.schedule({ jobId: id, title: id, text: id, runId: id })
  a.turn('失败消息')
  a.turn('新的问题')
  await a.idle()
  assert.equal(errors.length, 1)
  assert.deepEqual(
    calls.map((c) => c.background),
    [false, false, true, true],
  )
  assert.match(calls[1].input, /新的问题$/)
  assert.match(calls[1].recoveryHistory, /用户（系统当时出错，没有办理；用户说的内容和更正仍以这句为准）：失败消息/)
  assert.match(calls[2].input, /甲<\/schedule>$/)
  assert.match(calls[3].input, /乙<\/schedule>$/)
  assert.equal(a.history().failures, 0)
  assert.ok(a.history().lastFailureAt)
  assert.ok(a.history().lastSuccessAt)
})
