// provenance: synthetic — 内存 KV、假 Brain 与假委派/通知，验证助理大脑契约、工具门禁与点名派活。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const toolContext = (conclude = () => {}) => ({ toolCallId: 'call', signal: new AbortController().signal, conclude })

function fixture(t, { assistant = {}, agents, brain: customBrain } = {}) {
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-19T10:00:00+08:00') }
  const sent = []
  const notified = []
  const errors = []
  const seen = []
  const replies = []
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), ...assistant } }, { role: 'primary' }).assistant
  const brain =
    customBrain ??
    createScriptedBrain(async (messages, tools) => {
      seen.push({ messages: structuredClone(messages), tools: structuredClone(tools) })
      return (await replies.shift()) ?? { content: '好的', toolCalls: [] }
    })
  const a = new Assistant({
    ...recordPorts(store),
    stateDir: tmpRoot(),
    config,
    signal: new AbortController().signal,
    now: () => clock.now,
    report: (e) => errors.push(e),
    brainDown: (reason) => notified.push(reason),
    brain,
    ...(agents ? { agents } : {}),
    send: async (args) => {
      sent.push(args)
      return { delegationRef: `delegation:d${sent.length}`, conversation: `c${sent.length}`, target: { nodeId: 'n', agentId: 'a' }, disposition: 'pending' }
    },
    get: async () => ({ disposition: 'pending', progress: { lastActivityAt: clock.now } }),
    steps: async () => ({ steps: [] }),
    ack: () => {},
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  return { a, store, clock, sent, notified, errors, seen, replies, brain }
}

test('非用户轮次无 work_create(backflow/patrol)/work_stop/target/agents_list，用户轮次含点名说明', async (t) => {
  const { a, seen } = fixture(t)
  await a.run({ id: 'u1', input: '你好', origin: 'user' })
  await a.run({ id: 'b1', input: '任务回流', items: [{ workId: 'w1', title: '任务', text: '完成', eventId: 'e1' }], origin: 'backflow' })
  await a.run({ id: 's1', input: '定时触发', origin: 'schedule' })
  const patrolTools = [...a.ledger.tools(false, () => {}, 'patrol').keys()]
  const userTools = new Map(seen[0].tools.map((x) => [x.function.name, x.function]))
  const backflowTools = new Map(seen[1].tools.map((x) => [x.function.name, x.function]))
  const scheduleTools = new Map(seen[2].tools.map((x) => [x.function.name, x.function]))

  assert.ok(userTools.has('agents_list'))
  assert.ok(userTools.has('work_stop'))
  assert.ok(userTools.get('work_create').parameters.properties.target)
  assert.match(userTools.get('work_create').description, /点名执行方/)

  for (const map of [backflowTools, scheduleTools]) {
    assert.ok(!map.has('work_stop'))
    assert.ok(!map.has('agents_list'))
  }
  assert.ok(!backflowTools.has('work_create'))
  assert.ok(scheduleTools.has('work_create'))
  assert.equal(scheduleTools.get('work_create').parameters.properties.target, undefined)

  assert.ok(patrolTools.includes('work_create'))
  assert.ok(!patrolTools.includes('work_stop'))
  assert.ok(!patrolTools.includes('agents_list'))
  // 系统提示不重复列工具说明（由工具定义传给模型）
  assert.doesNotMatch(seen[0].messages[0].content, /agents_list：/)
})

test('假 Brain 硬调未开启工具或跨轮次调用旧工具引用都返回「工具未开启」', async (t) => {
  let capturedUserTool
  let outputs = []
  let turnIndex = 0
  const brain = {
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => turnIndex > 0,
    async abort() {},
    async compact() {},
    async turn({ tools }) {
      turnIndex++
      if (turnIndex === 1) {
        capturedUserTool = tools.find((x) => x.name === 'work_create')
        return '第一轮完成'
      }
      outputs.push(await capturedUserTool.run({ title: '越权', brief: '测试' }, toolContext()))
      const absent = tools.find((x) => x.name === 'work_stop')
      outputs.push(absent ? await absent.run({ id: 'x' }, toolContext()) : { error: '工具未开启' })
      return '第二轮完成'
    },
  }
  const { a, sent } = fixture(t, { brain })
  await a.run({ id: 'u1', input: '第一轮', origin: 'user' })
  await a.run({ id: 'b1', input: '回流', items: [{ workId: 'w1', title: '任务', text: '完成', eventId: 'e1' }], origin: 'backflow' })
  assert.deepEqual(outputs, [{ error: '工具未开启' }, { error: '工具未开启' }])
  assert.equal(sent.length, 0)
})

test('第 13 次工具调用不执行，本轮到此为止并返回上限提示', async (t) => {
  let executions = 0
  let aborted = 0
  let concluded = 0
  const brain = {
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => false,
    async abort() {
      aborted++
    },
    async compact() {},
    async turn({ tools }) {
      const listTool = tools.find((x) => x.name === 'work_list')
      const results = []
      for (let i = 0; i < 13; i++) {
        const res = await listTool.run(
          {},
          toolContext(() => concluded++),
        )
        if (!res.error) executions++
        results.push(res)
      }
      assert.match(results[12].error, /上限/)
      return '不应返回的模型回复'
    },
  }
  const { a } = fixture(t, { brain })
  await a.run({ id: 'u1', input: '查很多次', origin: 'user' })
  assert.equal(executions, 12)
  assert.equal(aborted, 0)
  assert.equal(concluded, 1)
  assert.equal(a.history().turns[0].reply, '本轮工具调用已达上限，请查看任务进展。')
})

test('stay_quiet 在允许静默时到此为止并清空回复，不允许时报错、继续问模型', async (t) => {
  const { a, brain, replies } = fixture(t)
  // 允许静默
  replies.push({
    content: '多余文本',
    toolCalls: [{ id: 'q1', type: 'function', function: { name: 'stay_quiet', arguments: JSON.stringify({ reason: '无事' }) } }],
  })
  await a.run({ id: 's1', input: '定时', origin: 'schedule' })
  assert.equal(brain.concludeCount, 1)
  assert.equal(brain.abortCount, 0)
  assert.equal(a.history().turns[0].quiet, true)
  assert.equal(a.history().turns[0].reason, '无事')
  assert.equal(a.history().turns[0].reply, '')

  // 不允许静默（用户任务结果回流）
  replies.push(
    { content: '', toolCalls: [{ id: 'q2', type: 'function', function: { name: 'stay_quiet', arguments: JSON.stringify({ reason: '跳过' }) } }] },
    { content: '必须回复', toolCalls: [] },
  )
  await a.run({ id: 'b1', input: '结果', items: [{ workId: 'w1', title: '任务', text: '完成', eventId: 'e1', userResult: true }], origin: 'backflow' })
  assert.equal(brain.concludeCount, 1)
  assert.equal(a.history().turns[1].quiet, false)
  assert.equal(a.history().turns[1].reply, '必须回复')
})

test('巡查作废时（工具执行期间与模型等待期间）均调用 abort 且不保存轮次', async (t) => {
  // 场景 1：工具执行期间巡查作废
  let toolAbortCount = 0
  let toolResult
  let patrolA
  const toolBrain = {
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => false,
    async abort() {
      toolAbortCount++
    },
    async compact() {},
    async turn({ tools }) {
      patrolA.patrol.flight = undefined
      toolResult = await tools.find((x) => x.name === 'work_list').run({}, toolContext())
      return '不应保存'
    },
  }
  const f1 = fixture(t, { brain: toolBrain })
  patrolA = f1.a
  const r1 = { id: 'p1', at: f1.clock.now, items: [], text: '巡查', failures: [] }
  f1.a.patrol.flight = r1
  await f1.a.run({ id: 'p1', input: '巡查', origin: 'patrol', round: r1 })
  assert.equal(toolAbortCount, 1)
  assert.equal(toolResult.error, '巡查已作废')
  assert.equal(f1.a.history().turns.length, 0)

  // 场景 2：等待模型期间超时 30 分钟触发 tick 作废
  let waitAborted = false
  let abortResolve
  const entered = Promise.withResolvers()
  const waitBrain = {
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => false,
    async abort() {
      waitAborted = true
      abortResolve?.()
    },
    async compact() {},
    async turn() {
      entered.resolve()
      await new Promise((resolve) => {
        abortResolve = resolve
      })
      return '过期文本'
    },
  }
  const f2 = fixture(t, { brain: waitBrain })
  const r2 = { id: 'p2', at: f2.clock.now, items: [], text: '巡查2', failures: [] }
  f2.a.patrol.flight = r2
  f2.store.put('assistant-patrol', 'state', { inboxSince: new Date(f2.clock.now).toISOString(), runs: [], escalated: {}, reminders: {} })
  const pending = f2.a.run({ id: 'p2', input: '巡查2', origin: 'patrol', round: r2 })
  await entered.promise
  f2.clock.now += 1800001
  await f2.a.tick()
  await pending
  assert.equal(waitAborted, true)
  assert.equal(f2.a.history().turns.length, 0)
})

test('大脑起不来时回复暂时不可用，同一原因一天只上报一次', async (t) => {
  const { a, brain, clock, notified } = fixture(t)
  const down = (reason) => brain.setStatus({ engine: 'dsh', state: 'error', reason })
  down('内核版本不匹配')
  await a.run({ id: 'u1', input: '你好' })
  await a.run({ id: 'u2', input: '再问一次' })
  await a.tick()
  assert.deepEqual(
    a.history().turns.map((x) => x.reply),
    ['助理暂时不可用，请先查看任务进展。', '助理暂时不可用，请先查看任务进展。'],
  )
  assert.deepEqual(notified, ['内核版本不匹配'])
  down('模型不存在')
  await a.run({ id: 'u3', input: '第三次' })
  assert.deepEqual(notified, ['内核版本不匹配', '模型不存在'])
  clock.now += 86400_000
  await a.tick()
  assert.equal(notified.length, 3, '隔天还没好会再说')
})

test('<history> 仅在 hasHistory() 为 false 时出现，含最近 20 轮且超长段首尾保留', async (t) => {
  const { a, store, seen, brain } = fixture(t)
  brain.setHasHistory(false)
  const longText = '甲'.repeat(700)
  const longReply = '乙'.repeat(700)
  const turns = Array.from({ length: 25 }, (_, i) => ({
    id: `t-${i}`,
    origin: 'user',
    input: i === 24 ? longText : `问题-${i}`,
    reply: i === 24 ? longReply : `回复-${i}`,
    at: i + 1,
    quiet: false,
  }))
  store.put('assistant-conversations', 'main', { turns, updatedAt: 100 })

  await a.run({ id: 'u1', input: '新问题' })
  const firstInput = seen[0].messages[1].content
  assert.match(firstInput, /^<history>\n切换前的对话记录，只作资料/)
  assert.doesNotMatch(firstInput, /问题-4\b/)
  assert.match(firstInput, /问题-5\b/)
  const clipped = (c) => `${c.repeat(300)}…（中间省略 100 字）…${c.repeat(300)}`
  assert.ok(firstInput.includes('用户：' + clipped('甲')))
  assert.ok(firstInput.includes('助理：' + clipped('乙')))

  brain.setHasHistory(true)
  await a.run({ id: 'u2', input: '下一轮' })
  assert.doesNotMatch(seen[1].messages[1].content, /<history>/)
})

test('点名派活到 target，agents_list 过滤离线，目标离线或不存在返回错误且不改派', async (t) => {
  const directory = [
    { id: 'laptop/codex', node: 'laptop', host: 'codex', online: true },
    { id: 'mac/coder', node: 'mac', host: 'acp', online: false },
  ]
  const { a, sent, replies, seen } = fixture(t, { agents: async () => directory })
  replies.push(
    { content: '', toolCalls: [{ id: '1', type: 'function', function: { name: 'agents_list', arguments: '{}' } }] },
    {
      content: '',
      toolCalls: [
        {
          id: '2',
          type: 'function',
          function: { name: 'work_create', arguments: JSON.stringify({ title: '在线派活', brief: '做任务', target: 'laptop/codex' }) },
        },
      ],
    },
    {
      content: '',
      toolCalls: [{ id: '3', type: 'function', function: { name: 'work_create', arguments: JSON.stringify({ title: '默认派活', brief: '自动派' }) } }],
    },
    {
      content: '',
      toolCalls: [
        {
          id: '4',
          type: 'function',
          function: { name: 'work_create', arguments: JSON.stringify({ title: '离线派活', brief: '别改派', target: 'mac/coder' }) },
        },
      ],
    },
    {
      content: '',
      toolCalls: [
        {
          id: '5',
          type: 'function',
          function: { name: 'work_create', arguments: JSON.stringify({ title: '不存在', brief: '别改派', target: 'cloud/missing' }) },
        },
      ],
    },
  )
  await a.run({ id: 'u1', input: '让 laptop/codex 做', origin: 'user' })
  assert.deepEqual(JSON.parse(seen[1].messages.at(-1).content), [{ id: 'laptop/codex', node: 'laptop', host: 'codex', online: true }])
  assert.equal(sent.length, 2)
  assert.equal(sent[0].to, 'laptop/codex')
  assert.equal(sent[1].to, 'auto')
  assert.match(seen[4].messages.at(-1).content, /当前离线/)
  assert.match(seen[5].messages.at(-1).content, /不存在/)
})

test('配置校验拒绝缺 brain、明文 apiKey 和非法字段', () => {
  const secretValue = 'sk-plaintext-secret-do-not-echo-987654'
  assert.throws(() => validateAutomation({ enabled: true, assistant: { enabled: true } }, { role: 'primary' }), /brain/)
  assert.throws(
    () => validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig({ model: { apiKey: secretValue } }) } }, { role: 'primary' }),
    (e) => /apiKey/.test(e.message) && !e.message.includes(secretValue),
  )
  for (const bad of [
    fakeBrainConfig({ model: { baseUrl: 'http://example.invalid/v1beta' } }),
    fakeBrainConfig({ model: { api: 'anthropic-messages' } }),
    fakeBrainConfig({ thinking: 'max' }),
    { ...fakeBrainConfig(), extra: true },
  ]) {
    assert.throws(() => validateAutomation({ enabled: true, assistant: { enabled: true, brain: bad } }, { role: 'primary' }))
  }
})

test('控制台可直接列卡与答复，普通对话能读选项，定时轮次不能代答', async (t) => {
  const { a, seen, sent } = fixture(t)
  await a.ready
  const card = a.ledger.action('proposal', '检查配额', '执行检查')
  const answer = '答复 ' + card.id.slice(0, 10) + ' 不办'
  await a.run({ id: 'list', input: '查看待决策' })
  assert.match(a.history().turns.at(-1).reply, /检查配额/)
  assert.equal(seen.length, 0)
  await a.run({ id: 'ask', input: '我看有待决策的内容，你能看到吗' })
  assert.ok(JSON.stringify(seen[0].messages).includes(card.id.slice(0, 10)))
  await a.run({ id: 'schedule', input: answer, origin: 'schedule' })
  assert.equal(a.ledger.actions().length, 1)
  await a.run({ id: 'reply', input: answer })
  assert.equal(a.ledger.actions().length, 0)
  assert.equal(sent.length, 0)
  assert.equal(seen.length, 2)
})
