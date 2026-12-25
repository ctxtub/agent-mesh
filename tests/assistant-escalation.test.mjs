// provenance: synthetic — 假渠道、脚本大脑和受控时钟；通知、收件箱、巡查和对话历史走真实插件，群和个人对话由替身应答。
import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantHost, DIRECT_CHANNELS, FS } from './helpers/assistant-host.mjs'
import { createScriptedBrain } from './helpers/scripted-brain.mjs'
import { operator, until } from './helpers.mjs'

const MIN = 60_000
const time = (hm, day = 19) => Date.parse(`2026-12-${day}T${hm}:00+08:00`)
const call = (name, args = {}) => ({ content: '', toolCalls: [{ id: 'x', function: { name, arguments: JSON.stringify(args) } }] })
const quiet = (reason) => call('stay_quiet', { reason })
const propose = () => call('work_propose', { title: '清理磁盘', brief: '删掉旧日志' })

/** step 是每看一次钟往前走的毫秒数。 */
async function fixture(t, { hm = '10:30', step = 0, assistant = {}, channels = DIRECT_CHANNELS, hook } = {}) {
  const clock = { now: time(hm) }
  const f = { clock, replies: [], asked: [], personal: [], group: [], direct: async () => ({ status: 'sent' }) }
  const brain = createScriptedBrain(async (messages) => {
    f.asked.push(messages.at(-1).content)
    const next = f.replies.shift()
    if (next instanceof Error) throw next
    f.hanging = next instanceof Promise
    const reply = await next
    f.hanging = false
    return reply ?? { content: `助理说第 ${f.asked.length} 句`, toolCalls: [] }
  })
  const host = await assistantHost(t, {
    alias: 'cloud',
    brain,
    clock: { now: () => (clock.now += step), timers: { set: () => 0, clear: () => {} } },
    channels,
    assistant,
    automation: { notify: {} },
    noticeSend: async (message) => (f.group.push(message), { status: 'sent' }),
    directSend: async (message) => (f.personal.push(message), f.direct(message)),
    hook,
  })
  const { assistant: a } = host.facade
  const notify = host.ctx.get('meshNotify')
  notify.escalations.start()
  await a.ready
  await a.tick()
  let n = 0
  /** 等排队的轮次跑完，或停在没给答复的模型调用上。 */
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve))
    await until(() => !a.queue.busy || f.hanging)
  }
  return Object.assign(f, host, {
    a,
    brain,
    notify,
    settle,
    async post(title, args = {}) {
      const { id } = await host.host.command(operator, 'notice.post', {
        source: '脚本',
        title,
        text: `${title}的原文`,
        urgency: 'urgent',
        channels: 'all',
        deliveryId: `d${++n}`,
        ...args,
      })
      await settle()
      return id
    },
    /** 时间往前走，守护做一次定时检查。 */
    async after(ms) {
      clock.now += ms
      await notify.escalations.sweep()
      await a.tick()
      await settle()
    },
    async say(text) {
      a.turn({ text, channel: FS })
      await a.idle()
      return f.asked.at(-1)
    },
    texts: () => f.personal.map((m) => m.title ?? m.text),
    state: (id) => notify.inbox.get(id).escalation.state,
    turns: () => a.history().turns,
  })
}

/** 用户轮里带给模型的近期展示。 */
const recent = (input) => {
  const found = /^近期展示给用户的消息[^：]*：(.*)$/m.exec(input)
  return found ? JSON.parse(found[1]) : []
}

test('急事写进收件箱后助理立刻起一轮，说的话只有正文，群里有原文', async (t) => {
  const f = await fixture(t)
  const id = await f.post('磁盘快满了')
  assert.equal(f.state(id), 'told')
  assert.deepEqual(f.personal, [{ text: '助理说第 1 句', format: 'markdown' }])
  assert.deepEqual(f.group, [{ title: '磁盘快满了', text: '磁盘快满了的原文', format: 'plain', from: '脚本' }])
  assert.match(f.asked[0], /收件箱送来紧急通知[\s\S]*\[收件箱 · 脚本 · 紧急\] 磁盘快满了：磁盘快满了的原文/)
  await f.after(10 * MIN)
  assert.equal(f.personal.length, 1)
  // 普通通知只进群和收件箱。
  await f.post('日报', { urgency: 'normal' })
  await f.after(10 * MIN)
  assert.deepEqual([f.asked.length, f.personal.length, f.group.length], [1, 1, 2])
})

test('同一来源连着两件急事都到，同一件事六小时内不重复，例行巡查汇总', async (t) => {
  const f = await fixture(t)
  await f.post('登录失效', { source: 'Agent Mesh' })
  await f.post('磁盘不足', { source: 'Agent Mesh' })
  assert.equal(f.personal.length, 2)
  const again = await f.post('登录失效', { source: 'Agent Mesh' })
  await f.after(5 * MIN)
  assert.deepEqual([f.personal.length, f.asked.length, f.state(again)], [2, 2, 'repeat'])
  f.clock.now = time('14:00')
  await f.after(0)
  assert.match(f.asked[2], /例行巡查[\s\S]*紧急 · 重复\] 登录失效/)
  assert.doesNotMatch(f.asked[2], /磁盘不足/, '说过的不再列')
})

test('提级那轮失败后很快再试成功，中间不空跑，也不留失败的回复', async (t) => {
  const f = await fixture(t)
  f.replies.push(new Error('上游超时'), { content: '', toolCalls: [] })
  const id = await f.post('急事')
  assert.deepEqual([f.asked.length, f.state(id), f.turns().length], [1, 'waiting', 0])
  await f.after(5000)
  await f.after(5000)
  assert.equal(f.asked.length, 1)
  await f.after(5000)
  assert.deepEqual([f.asked.length, f.state(id)], [2, 'waiting'], '没有回复也没说先不打扰，算没说成')
  await f.after(30_000)
  assert.deepEqual([f.state(id), f.texts()], ['told', ['助理说第 3 句']])
  await f.after(10 * MIN)
  assert.equal(f.personal.length, 1)
})

test('推送失败也很快再试，不退到群里；没发出去的话不算用户看到过', async (t) => {
  const f = await fixture(t)
  f.direct = async () => ({ status: 'failed', error: '断线' })
  const id = await f.post('急事')
  assert.deepEqual([f.personal.length, f.state(id), f.group.length], [1, 'waiting', 1])
  assert.deepEqual(recent(await f.say('在吗')), [])
  f.direct = async () => ({ status: 'sent' })
  await f.after(15_000)
  assert.deepEqual([f.personal.length, f.state(id), f.group.length], [2, 'told', 1])
})

test('不确定有没有送到的不重发，例行巡查标明后补一句', async (t) => {
  for (const down of [false, true]) {
    const f = await fixture(t)
    f.direct = async () => ({ status: 'unknown', error: '超时' })
    if (down) f.brain.setStatus({ engine: 'dsh', state: 'error', reason: '坏了' })
    const id = await f.post('急事')
    await until(() => f.state(id) === 'unsure')
    const tried = f.personal.length
    if (down) f.brain.setStatus({ engine: 'dsh', state: 'ready' })
    f.direct = async () => ({ status: 'sent' })
    await f.after(30 * MIN)
    assert.equal(f.personal.length, tried, '不马上重发')
    const [shown] = recent(await f.say('在吗')).filter((x) => x.notices.some((n) => n.title === '急事'))
    assert.match(shown.from, /不确定有没有送到/)
    f.clock.now = time('14:00')
    await f.after(0)
    assert.match(f.asked.at(-1), /例行巡查[\s\S]*紧急 · 不确定有没有送到\] 急事/)
    assert.equal(f.personal.length, tried + 1)
    const asked = f.asked.length
    f.clock.now = time('19:00')
    await f.after(0)
    assert.ok(!f.asked.slice(asked).some((x) => x.includes('不确定有没有送到] 急事')), '补过一次就不再列')
  }
})

test('工具次数用完不算说过，重试后说成的才算', async (t) => {
  const f = await fixture(t)
  f.replies.push(...Array.from({ length: 13 }, () => call('work_list')))
  const id = await f.post('急事')
  assert.deepEqual([f.state(id), f.personal.length], ['waiting', 0])
  await f.after(15_000)
  assert.deepEqual([f.state(id), f.texts()], ['told', ['助理说第 14 句']])
})

test('做过事的那轮没说成，不重来，这几条急事马上由系统发原文', async (t) => {
  for (const [label, prepare] of [
    ['模型失败', (f) => f.replies.push(propose(), new Error('上游超时'))],
    [
      '推送失败',
      (f) => {
        f.replies.push(propose())
        f.direct = async ({ title }) => (title ? { status: 'sent' } : { status: 'failed', error: '断线' })
      },
    ],
    ['工具次数用完', (f) => f.replies.push(propose(), ...Array.from({ length: 12 }, () => call('work_list')))],
  ]) {
    const f = await fixture(t)
    prepare(f)
    const id = await f.post('急事')
    await until(() => f.state(id) === 'told')
    const asked = f.asked.length
    for (let i = 0; i < 40; i++) await f.after(5000)
    assert.equal(f.a.ledger.actions().length, 1, `${label}：只提议一次`)
    assert.equal(f.asked.length, asked, `${label}：不再重跑`)
    assert.equal(f.personal.filter((m) => m.title === '急事').length, 1, label)
  }
})

test('做过事的那轮因一条已兜底而作废时，剩下的也由系统发', async (t) => {
  const f = await fixture(t)
  f.replies.push(new Error('上游超时'))
  await f.post('先来的')
  f.clock.now += 2 * MIN
  const stuck = Promise.withResolvers()
  f.replies.push(propose(), stuck.promise)
  await f.post('后来的')
  await f.after(MIN)
  stuck.resolve({ content: '两件一起说', toolCalls: [] })
  await f.a.idle()
  for (let i = 0; i < 5; i++) await f.after(5000)
  assert.deepEqual(f.texts(), ['先来的', '后来的'])
  assert.deepEqual([f.a.ledger.actions().length, f.asked.length], [1, 3])
})

test('一直失败满三分钟由系统发原文，助理不再说，例行巡查也不再转述', async (t) => {
  const f = await fixture(t)
  f.replies.push(...Array.from({ length: 9 }, () => new Error('上游超时')))
  const id = await f.post('急事')
  for (let i = 0; i < 36; i++) await f.after(5000)
  assert.deepEqual(f.texts(), ['急事'])
  assert.equal(f.personal[0].from, '脚本 · 助理暂时没能处理，这是系统直接发的原文')
  const tried = f.asked.length
  assert.ok(tried <= 4, `三分钟里只试了 ${tried} 次`)
  f.replies.length = 0
  await f.after(10 * MIN)
  assert.deepEqual([f.asked.length, f.personal.length, f.state(id)], [tried, 1, 'told'])
  f.clock.now = time('14:00')
  await f.after(0)
  assert.equal(f.asked.length, tried, '没有别的事，例行巡查不用起')
})

test('助理卡住或队列被占超过三分钟时兜底，卡住的那轮作废，之后不重复', async (t) => {
  const f = await fixture(t)
  const stuck = Promise.withResolvers()
  f.replies.push(stuck.promise)
  await f.post('卡住的急事')
  assert.equal(f.asked.length, 1)
  await f.after(3 * MIN)
  assert.deepEqual(f.texts(), ['卡住的急事'])
  stuck.resolve({ content: '迟到的话', toolCalls: [] })
  await f.a.idle()
  await f.settle()
  assert.deepEqual(f.texts(), ['卡住的急事'])
  assert.ok(f.turns().every((turn) => turn.reply !== '迟到的话'))

  // 用户的一轮占着队列。
  const busy = Promise.withResolvers()
  f.replies.push(busy.promise)
  f.a.turn({ text: '帮我想想', channel: FS })
  await f.settle()
  await f.post('排不上的急事')
  await f.after(3 * MIN)
  assert.deepEqual(f.texts(), ['卡住的急事', '排不上的急事'])
  busy.resolve({ content: '想好了', toolCalls: [] })
  await f.a.idle()
  await f.after(MIN)
  assert.equal(f.personal.length, 2)
  // 那一轮处理期间发出的，下一句话时助理也要知道。
  assert.deepEqual(
    recent(await f.say('这个怎么回事')).map((x) => x.notices[0].title),
    ['排不上的急事'],
  )
})

test('一轮里混着两条，其中一条已兜底时，另一条马上另起一轮照说', async (t) => {
  const f = await fixture(t)
  f.replies.push(new Error('上游超时'))
  await f.post('先来的')
  f.clock.now += 2 * MIN
  const stuck = Promise.withResolvers()
  f.replies.push(stuck.promise)
  await f.post('后来的')
  assert.match(f.asked[1], /先来的[\s\S]*后来的/)
  await f.after(MIN)
  stuck.resolve({ content: '两件一起说', toolCalls: [] })
  await f.a.idle()
  await f.settle()
  await f.after(5000)
  assert.deepEqual(f.texts(), ['先来的', '助理说第 3 句'])
  assert.match(f.asked[2], /后来的/)
  assert.doesNotMatch(f.asked[2], /先来的/)
})

test('巡查停用和大脑起不来都马上兜底；大脑故障本身也走同一条路', async (t) => {
  const off = await fixture(t, { assistant: { patrol: { enabled: false } } })
  await off.post('急事')
  assert.deepEqual(off.texts(), ['急事'])

  const f = await fixture(t)
  f.brain.setStatus({ engine: 'dsh', state: 'error', reason: '内核版本不匹配' })
  await f.a.tick()
  await f.settle()
  await f.a.tick()
  await f.settle()
  assert.deepEqual(f.group, [{ title: '助理大脑没有启动', text: '原因：内核版本不匹配', format: 'plain', from: 'Agent Mesh' }])
  assert.deepEqual(f.personal, [{ ...f.group[0], from: 'Agent Mesh · 助理暂时没能处理，这是系统直接发的原文' }])
  await f.post('另一件急事')
  assert.deepEqual(f.texts(), ['助理大脑没有启动', '另一件急事'])

  // 恢复后不再转述，用户问起时知道是哪两条。
  f.brain.setStatus({ engine: 'dsh', state: 'ready' })
  await f.after(10 * MIN)
  assert.equal(f.asked.length, 0)
  const shown = recent(await f.say('这个怎么回事'))
  assert.deepEqual(
    shown.map((x) => [x.from, x.notices[0].title, x.text]),
    [
      ['系统直接发的，你当时没有处理', '助理大脑没有启动', '助理大脑没有启动\n原因：内核版本不匹配'],
      ['系统直接发的，你当时没有处理', '另一件急事', '另一件急事\n另一件急事的原文'],
    ],
  )
})

test('夜里助理决定先不打扰的不兜底，说出来的照样推送', async (t) => {
  const f = await fixture(t, { hm: '01:00' })
  f.replies.push(quiet('明早再说'))
  const id = await f.post('不急的急事')
  await f.after(10 * MIN)
  assert.deepEqual([f.state(id), f.personal.length], ['quiet', 0])
  await f.post('真的急')
  assert.equal(f.personal.length, 1)
  // 夜里的时点不提，留到早上第一次例行巡查。
  f.clock.now = time('09:00')
  await f.after(0)
  assert.match(f.asked.at(-1), /例行巡查[\s\S]*紧急 · 先前没打扰用户\] 不急的急事/)
  assert.doesNotMatch(f.asked.at(-1), /真的急/)
  assert.equal(f.personal.length, 2)
  const asked = f.asked.length
  f.clock.now = time('14:00')
  await f.after(0)
  assert.equal(f.asked.length, asked, '提过就不再列')
})

test('夜里也有巡查时点时，没打扰用户的急事不在夜里列；白天的留给下一次例行巡查，再静默就算看过', async (t) => {
  const f = await fixture(t, { hm: '01:00', assistant: { patrol: { times: ['03:00', '09:00', '14:00', '19:00'] } } })
  f.replies.push(quiet('明早再说'))
  await f.post('夜里的')
  f.clock.now = time('03:00')
  await f.after(0)
  assert.equal(f.asked.length, 1)
  f.clock.now = time('10:30')
  await f.after(0)
  f.replies.length = 0
  f.replies.push(quiet('不急'))
  await f.post('白天的')
  const before = f.personal.length
  f.replies.push(quiet('还是不急'))
  f.clock.now = time('14:00')
  await f.after(0)
  assert.match(f.asked.at(-1), /先前没打扰用户\] 白天的/)
  const asked = f.asked.length
  f.clock.now = time('19:00')
  await f.after(0)
  assert.deepEqual([f.asked.length, f.personal.length], [asked, before])
})

test('连着几条急事，助理下一句话时逐条对得上，能读到原文', async (t) => {
  const f = await fixture(t)
  const first = await f.post('构建失败', { text: '构建失败的完整日志' })
  f.clock.now += MIN
  await f.post('磁盘快满了')
  const shown = recent(await f.say('这个怎么回事'))
  assert.deepEqual(shown, [
    { at: '2026-12-19 10:30', from: '助理', text: '助理说第 1 句', notices: [{ id: first.slice(0, 12), title: '构建失败', source: '脚本' }] },
    {
      at: '2026-12-19 10:31',
      from: '助理',
      text: '助理说第 2 句',
      notices: [
        {
          id: f.notify.inbox
            .records()
            .find((n) => n.title === '磁盘快满了')
            .id.slice(0, 12),
          title: '磁盘快满了',
          source: '脚本',
        },
      ],
    },
  ])
  const read = await f.a.ledger.notices
    .tools()
    .get('inbox_read')
    .run(JSON.stringify({ id: shown[0].notices[0].id }))
  assert.match(read, /构建失败的完整日志/)
  assert.deepEqual(recent(await f.say('好的')), [], '只带一次')
})

test('兜底算会话里的插话，之后的短句不再直接答先前那张卡', async (t) => {
  const f = await fixture(t)
  const events = []
  f.notify.watch((event) => events.push([event.to.ref, event.state, event.inHistory]))
  f.brain.setStatus({ engine: 'dsh', state: 'error', reason: '坏了' })
  await f.post('急事')
  await until(() => f.personal.length === 1)
  assert.deepEqual(
    events.filter(([ref]) => ref === FS.ref),
    [
      [FS.ref, 'sending', false],
      [FS.ref, 'sent', false],
    ],
  )
  const [turn] = (await f.call('assistant.view')).conversation.turns
  assert.deepEqual([turn.card.title, turn.reply], ['系统通知', '急事\n急事的原文'], '网页对话里也看得到')
  assert.equal('notices' in turn, false)
})

/** 一张还没答的决策卡；不写渠道的只在网页里答。 */
const putCard = (f, channel) => {
  const id = 'card-0000000000'
  f.store.put('assistant-actions', id, {
    id,
    title: '清理旧备份',
    kind: 'proposal',
    brief: '删掉旧备份',
    createdAt: f.clock.now,
    ...(channel ? { channel } : {}),
    questions: [
      {
        kind: 'single',
        id: 'q',
        prompt: '要不要做？',
        options: [
          { id: 'yes', label: '同意' },
          { id: 'no', label: '不办' },
        ],
      },
    ],
  })
  return id
}

test('系统原文里提到卡的标题，用户接着说“好的”不会提交那张卡', async (t) => {
  const f = await fixture(t, { step: 1 })
  const id = putCard(f, FS)
  await f.after(MIN)
  assert.match(f.sends().at(-1)[2], /要不要做？/)
  f.brain.setStatus({ engine: 'dsh', state: 'error', reason: '坏了' })
  await f.post('备份失败', { text: '清理旧备份之后磁盘仍然不够' })
  await until(() => f.personal.some((m) => m.title === '备份失败'))
  f.brain.setStatus({ engine: 'dsh', state: 'ready' })
  await f.after(5000)
  f.replies.push(call('decision_answer', { code: id.slice(0, 10), choices: ['同意'], quote: '好的' }))
  await f.say('好的')
  assert.match(f.asked.at(-1), /可能在回答别的事，本次未提交/)
  assert.equal(f.store.get('assistant-actions', id).answeredAt, undefined)
})

test('网页里助理刚提过一张卡，之后显示了系统原文，用户说“好的”不会提交那张卡', async (t) => {
  for (const interrupted of [false, true]) {
    const f = await fixture(t, { step: 1 })
    const id = putCard(f)
    const web = async (text) => {
      f.a.turn({ text })
      await f.a.idle()
    }
    f.replies.push({ content: '还有「清理旧备份」等你决定', toolCalls: [] })
    await web('有什么要我定的')
    if (interrupted) {
      f.brain.setStatus({ engine: 'dsh', state: 'error', reason: '坏了' })
      await f.post('构建失败')
      await until(() => f.personal.some((m) => m.title === '构建失败'))
      f.brain.setStatus({ engine: 'dsh', state: 'ready' })
      await f.after(5000)
    }
    f.replies.push(call('decision_answer', { code: id.slice(0, 10), choices: ['同意'], quote: '好的' }))
    await web('好的')
    assert.equal(f.store.get('assistant-actions', id).answeredAt === undefined, interrupted)
  }
})

test('先推微信时，急事经微信送到就算说过', async (t) => {
  const f = await fixture(t, { assistant: { push: 'wechat' } })
  const id = await f.post('急事')
  assert.deepEqual([f.state(id), f.personal.length, f.sends().length], ['told', 0, 1])
  await f.after(5 * MIN)
  assert.equal(f.personal.length, 0)
})
