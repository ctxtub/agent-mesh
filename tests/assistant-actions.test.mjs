// provenance: synthetic — 真实 Inbox，委派与审批为测试替身。
import assert from 'node:assert/strict'
import test from 'node:test'
import { channelDeclarations } from '@agent-mesh/base'
import { CONTROL_TOOL, inputQuestions, validateToolArgs } from '@agent-mesh/contracts/commands'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { ChannelQuestions } from '../packages/assistant/assistant/lib/channel-questions.js'
import { Ledger } from '../packages/assistant/assistant/lib/ledger.js'
import { Inbox } from '../packages/collab/delegation/lib/inbox.js'
import { validateAutomation } from './config.mjs'
import { assistantHost } from './helpers/assistant-host.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { FixtureDriver, until } from './helpers.mjs'

const opts = [
  { id: 'a', label: '甲' },
  { id: 'b', label: '乙' },
]
const single = { id: 'which', kind: 'single', prompt: '选哪个', options: opts, recommended: 'b' }
const all = [
  single,
  { ...single, id: 'many', kind: 'multi' },
  { id: 'why', kind: 'text', prompt: '原因' },
  { id: 'permission', kind: 'approval', prompt: '允许检查？' },
]
const valid = { which: 'a', many: ['b', 'a'], why: '测试', permission: { approve: false, reason: '不需要' } }
function fixture(t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const inbox = new Inbox(store)
  const calls = [],
    sent = []
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant
  const p = {
    ...recordPorts(store),
    config,
    now: Date.now,
    ack: (id) => inbox.ack({ id: 'assistant' }, id),
    send: async (args) => {
      sent.push(args)
      return {
        delegationRef: 'delegation:d' + sent.length,
        conversation: args.conversation ?? 'original',
        target: { nodeId: 'test', agentId: 'one' },
        disposition: 'pending',
      }
    },
    input: async (ref, text) => {
      calls.push([ref, text])
      return { disposition: 'pending' }
    },
    approve: async (...args) => {
      calls.push(args)
    },
  }
  const l = new Ledger(p)
  const deliver = (state, metadata = {}, timestamp = '2026-12-18T01:00:00Z') => {
    const record = {
      id: 'd1',
      scope: 'assistant',
      deliveryMode: 'manual-inbox',
      phase: state === S.AUTH_REQUIRED ? 'auth-paused' : state === S.INPUT_REQUIRED ? 'input-paused' : 'settled',
      task: { id: 'task', status: { state, timestamp, message: { parts: [{ text: state === S.COMPLETED ? '结论：已完成' : '请说明' }] } }, metadata },
    }
    store.put('delegations', record.id, record)
    inbox.deliverResult(record)
    l.inbox()
    return record
  }
  return { l, p, store, deliver, calls, sent }
}
test('严格提问契约，只给 question 时当作一道文字题', () => {
  const check = (args) => validateToolArgs(CONTROL_TOOL, args)
  check({ questions: all })
  check({ question: '哪个版本' })
  assert.deepEqual(inputQuestions({ question: '哪个版本' }), [{ id: 'question', kind: 'text', prompt: '哪个版本' }])
  for (const args of [
    {},
    { question: ' ' },
    { question: '? ', questions: all },
    { questions: [] },
    { questions: [...all, single] },
    { questions: [single, single] },
    ...[
      { ...single, options: [] },
      { ...single, options: opts.slice(0, 1) },
      { ...single, options: [opts[0], opts[0]] },
      { ...single, options: Array(9).fill(opts[0]) },
      { ...single, kind: 'text' },
      { ...single, kind: 'approval' },
      { ...single, prompt: ' ' },
      { ...single, other: 1 },
      { ...single, recommended: 'c' },
    ].map((q) => ({ questions: [q] })),
  ])
    assert.throws(() => check(args))
})
test('等待只建一张卡，严格校验、先消费，下一次回流带答案', async (t) => {
  const { l, p, deliver, calls, store } = fixture(t)
  const w = await l.dispatch('检查', '检查')
  const r = deliver(S.INPUT_REQUIRED, { mesh: { questions: all } })
  l.observe(l.work(w.id), { task: r.task, disposition: 'input-required' })
  assert.equal(l.actions().length, 1)
  assert.equal(l.work(w.id).state, 'waiting')
  assert.deepEqual(l.work(w.id).events, [])
  const { id } = l.actions()[0]
  for (const patch of [
    { which: 'c' },
    { which: ['a'] },
    { many: [] },
    { many: ['b', 'b'] },
    { many: ['z'] },
    { why: ' ' },
    { why: '1'.repeat(4001) },
    { permission: true },
    { permission: { approve: 'yes' } },
    { other: 1 },
  ])
    await assert.rejects(l.answer(id, { ...valid, ...patch }))
  await assert.rejects(l.answer(id, {}))
  const gate = Promise.withResolvers()
  const original = p.input
  p.input = async (...args) => {
    await gate.promise
    return original(...args)
  }
  const pending = l.answer(id, valid)
  assert.equal(store.get('assistant-actions', id).answeredBy, 'user')
  await assert.rejects(l.answer(id, valid))
  gate.resolve()
  await pending
  assert.deepEqual(calls, [['delegation:d1', '选哪个 → 甲\n选哪个 → 乙、甲\n原因 → 测试\n允许检查？ → 拒绝（不需要）']])
  assert.equal(l.work(w.id).state, 'running')
  l.observe(l.work(w.id), { task: r.task, disposition: 'input-required' })
  assert.equal(l.actions().length, 0)
  deliver(S.COMPLETED, {}, '2026-12-18T02:00:00Z')
  assert.match(l.work(w.id).events[0].text, /用户答复[\s\S]*已完成/)
})
test('答复转发失败不重放', async (t) => {
  const { l, p, deliver } = fixture(t)
  const w = await l.dispatch('查', '查')
  deliver(S.INPUT_REQUIRED)
  let attempts = 0
  p.input = async () => {
    attempts++
    throw Error('offline')
  }
  const a = l.actions()[0]
  assert.equal(a.questions[0].prompt, '请说明')
  for (let i = 0; i < 2; i++) await assert.rejects(l.answer(a.id, { question: '测试' }))
  assert.equal(attempts, 1)
  assert.match(l.work(w.id).timeline.at(-1).text, /失败/)
})
test('提议和恢复仅按拍板动作执行，恢复沿用原会话', async (t) => {
  const { l, sent } = fixture(t)
  for (const decision of ['不办', '去办']) await l.answer(l.action('proposal', '标题', '交办').id, { decision })
  assert.equal(sent.length, 1)
  const w = l.all()[0]
  assert.equal(w.origin, 'user')
  l.finish(w, 'unknown', '未知')
  await l.answer(l.actions()[0].id, { decision: '继续' })
  assert.equal(sent[1].conversation, 'original')
  assert.equal(sent[1].to, 'test/one')
  assert.match(sent[1].text, /先核对/)
  l.finish(l.work(w.id), 'unknown', '未知')
  await l.answer(l.actions()[0].id, { decision: '放弃' })
  assert.equal(l.work(w.id).state, 'canceled')
  assert.equal(sent.length, 2)
})
const approval = (message) => ({
  approval: {
    schemaVersion: 'mesh.approval/1',
    id: 'auth',
    kind: 'fixture.tool',
    message,
    resource: { type: 'tool', id: 'fixture-tool' },
    risk: { level: 'unknown' },
    grant: { scope: 'once' },
    choices: ['approve', 'decline'],
    host: { requestId: 'fixture-request' },
  },
})
test('审批卡直接给用户，用户作答后按答复转发', async (t) => {
  for (const [impact, approve, decision] of [
    ['允许检查？', false, 'decline'],
    ['允许检查？', true, 'approve'],
    ['删除用户数据', false, 'decline'],
    ['重启线上服务', true, 'approve'],
  ]) {
    const { l, deliver, calls } = fixture(t)
    const w = await l.dispatch('查询', '查询')
    deliver(S.AUTH_REQUIRED, approval(impact))
    const a = l.actions()
    assert.equal(a.length, 1)
    assert.equal(a[0].kind, 'approval')
    assert.equal(calls.length, 0)
    assert.equal(l.work(w.id).state, 'waiting')
    await l.answer(a[0].id, { approval: { approve } })
    assert.equal(l.p.store.get('assistant-actions', a[0].id).answeredBy, 'user')
    assert.match(l.work(w.id).timeline.at(-1).text, /用户答复/)
    assert.deepEqual(calls, [['delegation:d1', 'auth', decision]])
    assert.equal(l.work(w.id).state, 'running')
    assert.equal(l.actions().length, 0)
  }
})
test('真实命令链处理结构化审批题，等待不调主模型，回答后同任务回流', async (t) => {
  const jobs = []
  const driver = new FixtureDriver(async (j) => {
    jobs.push({ text: j.text, id: j.taskId })
    if (jobs.length === 1) await j.call('task.request_input', { questions: [all[3]] })
    return { state: 'completed', text: '结论：核对完成' }
  })
  let count = 0
  const brain = createScriptedBrain(async () =>
    ++count === 1
      ? {
          content: '',
          toolCalls: [{ type: 'function', id: 'one', function: { name: 'work_create', arguments: JSON.stringify({ title: '检查', brief: '检查磁盘' }) } }],
        }
      : { content: '知道了', toolCalls: [] },
  )
  const { host, call } = await assistantHost(t, {
    assistant: { executor: 'test/one', tickMs: 1000 },
    channels: null,
    brain,
    drivers: new Map([['one', driver]]),
  })
  await host.start()
  const command = (method, args) => call('assistant.' + method, args)
  await command('turn', { text: '检查' })
  const a = await until(async () => {
    const v = await command('view')
    return !v.conversation.busy && v.actions[0]
  })
  assert.equal(count, 2)
  assert.equal(a.kind, 'question')
  assert.equal(a.questions[0].kind, 'approval')
  await command('answer', { actionId: a.id, answers: { permission: { approve: true } } })
  const result = await until(async () => {
    const v = await command('view')
    return v.conversation.turns.find((t) => t.card?.items?.length)
  })
  const reminders = (await command('view')).conversation.turns.filter((t) => t.id === 'decision-' + a.id)
  assert.equal(reminders.length, 1)
  assert.match(reminders[0].reply, /允许检查/)
  assert.equal(jobs[0].id, jobs[1].id)
  assert.equal(jobs[1].text, '允许检查？ → 同意')
  assert.match(result.card.items[0].text, /用户答复[\s\S]*核对完成/)
})

test('无渠道卡可从控制台对话查询和明确答复，跨渠道、无效和重复答复不执行', async (t) => {
  const { l, deliver, calls } = fixture(t)
  const w = await l.dispatch('发布', '检查')
  deliver(S.INPUT_REQUIRED, { mesh: { questions: [all[3]] } })
  const dialog = new ChannelQuestions(l)
  const code = l.actions()[0].id.slice(0, 10)
  assert.match(await dialog.dialog('查看待决策'), /允许检查/)
  assert.equal(await dialog.dialog('同意'), undefined)
  assert.match(await dialog.dialog('答复 ' + code + ' 同意', { kind: 'wechat', ref: 'other' }), /未找到/)
  assert.match(await dialog.dialog('答复 ' + code + ' 同意吗'), /无效/)
  assert.equal(calls.length, 0)
  const owner = { kind: 'wechat', ref: 'owner' }
  l.p.declarations = channelDeclarations
  l.p.config.channels = { wechat: { enabled: true, ownerUserId: owner.ref } }
  assert.match(await dialog.dialog('目前有啥待审批的吗', owner), /允许检查/)
  assert.match(await dialog.dialog('查看待决策', { kind: 'wechat', ref: 'other' }), /没有/)
  assert.match(await dialog.dialog('答复 ' + code + ' 同意', owner), /已提交/)
  assert.equal(l.work(w.id).state, 'running')
  assert.match(await dialog.dialog('答复 ' + code + ' 同意'), /已处理/)
  assert.equal(calls.length, 1)
})
