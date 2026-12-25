// provenance: synthetic — 推送的文字题由模型判断是不是在回答。假模型只模拟调用或不调用，不代表真实模型的理解能力。
import assert from 'node:assert/strict'
import test from 'node:test'
import { CHANNELS, harness } from './helpers/approval-harness.mjs'

const TEXT = [{ id: 'q1', kind: 'text', prompt: '版本号？' }]
const MIXED = [
  {
    id: 'q1',
    kind: 'single',
    prompt: '怎么发？',
    options: [
      { id: 'a', label: '灰度' },
      { id: 'b', label: '全量' },
    ],
  },
  { id: 'q2', kind: 'text', prompt: '版本号？' },
  { id: 'q3', kind: 'text', prompt: '什么时间？' },
]

/** 派出的任务依次提出给定的题组，卡片推到渠道。 */
function world(t, ...sets) {
  const h = harness(t)
  let n = 0
  h.p.send = async () => {
    const id = ++n
    return {
      delegationRef: 'delegation:' + id,
      conversation: 'c' + id,
      disposition: 'input-required',
      task: {
        id: 't' + id,
        status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-12-18T02:00:00Z' },
        metadata: { mesh: { questions: sets[id - 1] } },
      },
    }
  }
  h.open = async (entry = 'wechat') => {
    await h.say(entry, '你好')
    for (let i = 0; i < sets.length; i++) await h.dispatch(entry, i)
    await h.a.idle()
  }
  // 提问卡绑定派发它的渠道。
  h.dispatch = (entry, i = 0) => {
    h.advance(1)
    return h.a.ledger.dispatch('发布' + '甲乙'[i], '测试' + i, undefined, true, undefined, undefined, CHANNELS[entry])
  }
  h.results = []
  h.prompts = []
  // 每轮按顺序调用给定的 decision_answer，然后回一句话。
  h.model = (quote, calls = [{}], reply = '好的') => {
    let step = 0
    h.hooks.model = async (messages) => {
      const last = messages.at(-1)
      if (last.role === 'tool') h.results.push(JSON.parse(last.content))
      else h.prompts.push(last.content)
      const call = calls[step++]
      if (!call) return { content: reply, toolCalls: [] }
      const args = { code: h.code(call.card ?? 0), quote, ...(call.choices ? { choices: call.choices } : {}) }
      return { content: '', toolCalls: [{ id: 'd' + step, type: 'function', function: { name: 'decision_answer', arguments: JSON.stringify(args) } }] }
    }
  }
  h.answers = () => h.inputs.map(([ref, text]) => [ref, text])
  h.prompted = (text) => h.sent.filter((v) => v.text.startsWith(text)).length
  return h
}

test('单题文字题：回答提交本人整句原话，反问、闲聊、犹豫不提交也不重推', async (t) => {
  for (const entry of Object.keys(CHANNELS)) {
    await t.test(entry, async (sub) => {
      const h = world(sub, TEXT)
      await h.open(entry)
      assert.equal(h.prompted('版本号？'), 1)
      for (const said of ['什么意思？', '今天天气不错', '我再想想']) {
        h.model(said, [], '我解释一下')
        await h.say(entry, said)
        assert.equal(h.reply(), '我解释一下')
      }
      assert.match(h.prompts.at(-1), /"current":1/)
      assert.deepEqual(h.answers(), [])
      assert.equal(h.prompted('版本号？'), 1)
      const said = '  用 7.0 吧，周五发  '
      h.model(said)
      await h.say(entry, said)
      assert.deepEqual(h.answers(), [['delegation:1', '版本号？ → ' + said.trim()]])
      assert.equal(h.reply(), '已提交答复：发布甲\n好的')
    })
  }
})

test('文字题的数字答案：助理最后说的是这道题才提交，聊过别的之后不提交', async (t) => {
  for (const chatted of [false, true]) {
    await t.test(chatted ? '聊过别的' : '刚推送', async (sub) => {
      const h = world(sub, [{ id: 'q1', kind: 'text', prompt: '要几台？' }])
      await h.open()
      if (chatted) {
        h.model('今天天气不错', [], '确实不错')
        await h.say('wechat', '今天天气不错')
      }
      h.model('3')
      await h.say('wechat', '3')
      assert.deepEqual(h.answers(), chatted ? [] : [['delegation:1', '要几台？ → 3']])
    })
  }
})

test('早于题目送达的话不能答这张卡', async (t) => {
  const h = world(t, TEXT)
  await h.say('wechat', '你好')
  let release, entered
  const sending = new Promise((resolve) => {
    entered = resolve
  })
  h.hooks.send = async (_to, text) => {
    if (!text.startsWith('版本号？')) return
    h.hooks.send = null
    entered()
    await new Promise((resolve) => {
      release = resolve
    })
  }
  await h.dispatch('wechat')
  await sending
  h.model('用 7.0')
  h.a.fromChannel({ text: '用 7.0', channel: CHANNELS.wechat })
  h.advance(1)
  release()
  await h.a.idle()
  assert.match(h.results[0].error, /之后才送达/)
  assert.deepEqual(h.answers(), [])
})

test('两张文字题：只推第一张，没推到的第二张不能答，答完第一张才推第二张', async (t) => {
  const h = world(t, TEXT, [{ id: 'q1', kind: 'text', prompt: '通知谁？' }])
  await h.open()
  assert.equal(h.prompted('通知谁？'), 0)
  h.model('通知小王', [{ card: 1 }])
  await h.say('wechat', '通知小王')
  assert.match(h.results[0].error, /之后才送达/)
  assert.deepEqual(h.answers(), [])
  h.model('用 7.0')
  await h.say('wechat', '用 7.0')
  assert.deepEqual(h.answers(), [['delegation:1', '版本号？ → 用 7.0']])
  assert.equal(h.prompted('通知谁？'), 1)
})

test('大脑不可用时告诉本人用带卡号的答复，该答复仍直接提交', async (t) => {
  const h = world(t, TEXT)
  await h.open()
  h.p.brain.setStatus({ engine: 'dsh', state: 'error', reason: 'synthetic' })
  await h.say('wechat', '用 7.0')
  assert.ok(h.reply().includes(`答复 ${h.code()} 答案`))
  assert.deepEqual(h.answers(), [])
  await h.say('wechat', `答复 ${h.code()} 用 7.0`)
  assert.deepEqual(h.answers(), [['delegation:1', '版本号？ → 用 7.0']])
})

test('多题卡：文字题经模型逐题记下，末题才整卡提交；重启后继续答当前题且不重复提交', async (t) => {
  const h = world(t, MIXED)
  await h.open()
  // 当前是选择题：模型不能经工具答，短句仍直接作答。
  h.model('那就灰度吧', [{ choices: ['灰度'] }])
  await h.say('wechat', '那就灰度吧')
  assert.match(h.results.at(-1).error, /多题/)
  await h.say('wechat', '1')
  assert.equal(h.prompted('版本号？'), 1)

  // 别的入口没有推到这一题。
  h.model('用 7.0')
  await h.say('web', '用 7.0')
  assert.match(h.results.at(-1).error, /多题/)

  h.model('版本号是什么意思', [], '就是要发的版本')
  await h.say('wechat', '版本号是什么意思')
  assert.match(h.prompts.at(-1), /"current":2/)
  assert.equal(h.prompted('版本号？'), 1)

  // 同一句话调两次只记当前这一题。
  h.results.length = 0
  h.model('用 7.0', [{}, {}])
  await h.say('wechat', '用 7.0')
  assert.equal(h.results[0].ok, true)
  assert.match(h.results[1].error, /多题/)
  assert.match(h.reply(), /^已记下这一题的答复：发布甲/)
  assert.equal(h.prompted('什么时间？'), 1)
  assert.deepEqual(h.answers(), [])
  assert.equal(h.cards()[0].answeredAt, undefined)

  const next = h.restart()
  h.model('周五晚上')
  next.fromChannel({ text: '周五晚上', channel: CHANNELS.wechat })
  await next.idle()
  assert.equal(h.answers().length, 1)
  assert.deepEqual(h.cards()[0].answers, { q1: 'a', q2: '用 7.0', q3: '周五晚上' })
  h.results.length = 0
  next.fromChannel({ text: '周五晚上', channel: CHANNELS.wechat })
  await next.idle()
  assert.equal(h.answers().length, 1)
})

test('多题卡：题目推送前排队的话不能答下一题', async (t) => {
  const h = world(t, MIXED)
  await h.open()
  let release, entered
  const sending = new Promise((resolve) => {
    entered = resolve
  })
  h.hooks.send = async (_to, text) => {
    if (!text.startsWith('版本号？')) return
    h.hooks.send = null
    entered()
    await new Promise((resolve) => {
      release = resolve
    })
  }
  h.a.fromChannel({ text: '1', channel: CHANNELS.wechat })
  await sending
  h.model('用 7.0')
  h.a.fromChannel({ text: '用 7.0', channel: CHANNELS.wechat })
  h.advance(1)
  release()
  await h.a.idle()
  assert.match(h.results[0].error, /之后才送达/)
  assert.equal(h.cards()[0].answeredAt, undefined)
  h.model('用 7.0')
  await h.say('wechat', '用 7.0')
  assert.equal(h.results.at(-1).ok, true)
})
