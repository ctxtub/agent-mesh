// provenance: synthetic — 假渠道、模型与委派，不连接飞书、微信或真实宿主。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { channelDeclarations } from '@agent-mesh/base'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { assistantHost, ENV, FS as fs, WX as wx } from './helpers/assistant-host.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot, until } from './helpers.mjs'

const call = (name, args) => ({ content: '', toolCalls: [{ id: 'one', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const work = call('work_create', { title: '检查', brief: '查看空间' })
const single = {
  kind: 'single',
  id: 'which',
  prompt: '选哪个',
  options: [
    { id: 'a', label: '甲' },
    { id: 'b', label: '乙' },
  ],
}
const questions = [single, { ...single, kind: 'multi', id: 'many', prompt: '选哪些' }, { kind: 'text', id: 'why', prompt: '原因' }]
function envelope(id, list) {
  return {
    delegationRef: 'delegation:' + id,
    conversation: id,
    disposition: 'input-required',
    task: { id, status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-12-18T01:00:00Z' }, metadata: { mesh: { questions: list } } },
  }
}
function fake(kind, events) {
  return {
    kind,
    start: () => events.push(['start', kind]),
    close: async () => events.push(['close', kind]),
    send: async (to, text) => events.push(['send', to, text]),
    typing: async (to, on) => events.push(['typing', to, on]),
    sendFile: async (to, path) => events.push(['file', to, path]),
    status: () => ({ kind, enabled: true, state: 'connected', lastInboundAt: 123 }),
  }
}
function fixture(t) {
  const events = [],
    seen = [],
    errors = [],
    replies = [],
    inputs = [],
    notified = []
  const channels = { wechat: fake('wechat', events), feishu: fake('feishu', events) }
  const store = new Store(':memory:')
  const brain = createScriptedBrain(async (messages, tools) => {
    seen.push({ messages: structuredClone(messages), names: tools.map((x) => x.function.name) })
    return (await replies.shift()) ?? { content: '好的', toolCalls: [] }
  })
  const p = {
    ...recordPorts(store),
    stateDir: tmpRoot(),
    now: () => Date.parse('2026-12-18T03:00:00Z'),
    signal: new AbortController().signal,
    config: validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant,
    declarations: channelDeclarations,
    channels: { get: (kind) => channels[kind], statuses: () => Object.values(channels).map((c) => c.status()) },
    report: (e) => errors.push(e),
    speak: async (n) => (notified.push(n), { feishu: 'sent' }),
    brain,
    send: async () => envelope('one', questions),
    input: async (...args) => {
      inputs.push(args)
      return { disposition: 'pending' }
    },
  }
  const a = new Assistant(p)
  t.after(async () => {
    await a.close()
    store.close()
  })
  const send = async (text, channel = wx) => {
    a.fromChannel({ text, channel })
    await a.idle()
  }
  const texts = () => events.filter((e) => e[0] === 'send').map((e) => e[2])
  return { a, p, events, seen, errors, replies, inputs, notified, channels, send, texts }
}

test('本人轮次串行、原路回复、typing，控制台和后台轮次隔离', async (t) => {
  const { a, events, seen, replies, notified, errors } = fixture(t)
  for (const channel of [null, {}, { ...wx, ref: ' ' }, { ...wx, kind: 'unknown' }, { ...wx, messageId: 2 }])
    assert.throws(() => a.turn({ text: 'hi', channel }))
  const gate = Promise.withResolvers()
  replies.push(gate.promise)
  a.turn({ text: '一', channel: wx, origin: 'patrol' })
  a.fromChannel({ text: '二', channel: fs })
  a.turn('三')
  a.schedule({ jobId: 'j', title: '提醒', runId: 'r', text: '四' })
  await until(() => seen.length)
  assert.deepEqual(events, [['typing', wx, true]])
  gate.resolve({ content: '收到', toolCalls: [] })
  await a.idle()
  assert.deepEqual(events, [
    ['typing', wx, true],
    ['send', wx, '收到'],
    ['typing', wx, false],
    ['typing', fs, true],
    ['send', fs, '好的'],
    ['typing', fs, false],
  ])
  assert.deepEqual(
    a.history().turns.map((x) => [x.origin, x.channel]),
    [
      ['user', wx],
      ['user', fs],
      ['user', undefined],
      ['schedule', undefined],
    ],
  )
  assert.deepEqual(
    seen.map((x) => x.names.includes('wechat_send_file')),
    [true, false, false, false],
  )
  assert.match(seen[0].messages.at(-1).content, /"channel":"wechat"/)
  assert.equal(notified.length, 1)
  assert.deepEqual(errors, [])
})

test('发送和 typing 失败只记诊断，空回复不发送', async (t) => {
  const { a, channels, send, replies, errors } = fixture(t)
  channels.wechat.send = async () => {
    throw Error('发送失败')
  }
  channels.wechat.typing = async (_, on) => {
    throw Error(String(on))
  }
  await send('你好')
  replies.push({ content: '  ', toolCalls: [] })
  await send('第二轮')
  assert.deepEqual(
    errors.map((e) => e.message),
    ['true', '发送失败', 'false', 'true', 'false'],
  )
  assert.deepEqual(
    a.history().turns.map((x) => x.reply),
    ['好的', '  '],
  )
})

test('每条渠道消息处理完都通知渠道一次：答完、失败、直接作答、停止、发不出去、出错', async (t) => {
  const { a, channels, send, replies, events, errors, texts } = fixture(t)
  const finished = []
  // 通知时回复应该已经发出。
  channels.wechat.finished = (to) => finished.push([to.messageId, texts().length])
  const from = (messageId) => ({ ...wx, messageId })
  await send('你好', from('m1'))
  replies.push({ then: (_, reject) => reject(new Error('模型出错')) })
  await send('失败的', from('m2'))
  replies.push(work)
  await send('去检查', from('m3'))
  await send('1', from('m4'))
  assert.deepEqual(finished, [
    ['m1', 1],
    ['m2', 2],
    ['m3', 3],
    ['m4', 4],
  ])

  const gate = Promise.withResolvers()
  replies.push(gate.promise)
  const running = a.fromChannel({ text: '停下', channel: from('m5') })
  const queued = a.fromChannel({ text: '排队的也停', channel: from('m6') })
  await until(() => a.live.some((v) => v.state === 'running'))
  a.stopTurn(queued.turnId)
  a.stopTurn(running.turnId)
  gate.resolve({ content: '', toolCalls: [] })
  await a.idle()
  channels.wechat.send = async () => {
    throw new Error('发送失败')
  }
  await send('发不出去', from('m7'))
  a.ledger.all = () => {
    throw new Error('台账出错')
  }
  await send('出错', from('m8'))
  delete a.ledger.all
  assert.deepEqual(
    finished.slice(4).map(([id]) => id),
    ['m5', 'm6', 'm7', 'm8'],
  )
  assert.ok(errors.some((e) => e.message === '台账出错'))
  assert.equal(events.filter((e) => e[0] === 'typing' && e[2]).length, events.filter((e) => e[0] === 'typing' && !e[2]).length)
})

test('微信文件仅在微信用户轮次开放，限制绝对路径，渠道不可用有错误', async (t) => {
  const { a, events, replies, send, channels, seen } = fixture(t)
  replies.push(call('wechat_send_file', { path: 'local' }), call('wechat_send_file', { path: '/tmp/fixture.png' }))
  await send('发图')
  assert.match(seen[1].messages.at(-1).content, /绝对路径/)
  assert.deepEqual(
    events.filter((e) => e[0] === 'file'),
    [['file', wx, '/tmp/fixture.png']],
  )
  for (const origin of ['backflow', 'patrol', 'schedule']) assert.ok(!a.ledger.tools(true, () => {}, origin, true, wx).has('wechat_send_file'))
  delete channels.wechat
  const result = await a.ledger
    .tools(true, () => {}, 'user', false, wx)
    .get('wechat_send_file')
    .run('{"path":"/tmp/f"}')
  assert.ok(result.error)
})

test('逐题答复，普通消息保留挂题，跨会话隔离，重建助理后按原文、多选编号和文字提交', async (t) => {
  const { a, p, send, texts, inputs, replies, seen, errors } = fixture(t)
  replies.push(work)
  await send('去检查')
  assert.deepEqual(texts(), ['好的', '选哪个\n1. 甲\n2. 乙'])
  const [card] = a.ledger.actions()
  assert.deepEqual(card.channel, wx)
  await send('2', { ...wx, ref: 'other' })
  await send('再查一件')
  assert.deepEqual(texts().slice(2), ['好的', '好的'])
  await send('乙')
  assert.match(texts().at(-1), /选哪些[\s\S]*多个编号.*逗号/)
  assert.equal(inputs.length, 0)
  const restart = new Assistant(p)
  restart.fromChannel({ channel: wx, text: '1，2' })
  await restart.idle()
  assert.match(texts().at(-1), /原因.*\n.*文字/)
  // 文字题由模型判断是在回答后，提交本人整句原话。
  replies.push(call('decision_answer', { code: card.id.slice(0, 10), quote: '方便' }))
  restart.fromChannel({ channel: wx, text: '方便' })
  await restart.close()
  assert.equal(seen.length, 6)
  assert.deepEqual(inputs, [['delegation:one', '选哪个 → 乙\n选哪些 → 甲、乙\n原因 → 方便', '2026-12-18T01:00:00Z']])
  assert.deepEqual(p.store.get('assistant-actions', card.id).answers, { which: 'b', many: ['a', 'b'], why: '方便' })
  assert.deepEqual(errors, [])
})

test('同会话一次一张，纯编号作答后再问下一张，控制台先答不追问', async (t) => {
  const { a, p, replies, send, texts, inputs } = fixture(t)
  let n = 0
  p.send = async () => envelope(String(++n), [{ ...single, prompt: '第' + n + '张' }])
  replies.push(work, work)
  await send('两件事', fs)
  assert.equal(texts().length, 2)
  const first = texts()[1].split('\n')[0]
  await send('1', fs)
  assert.equal(inputs.length, 1)
  assert.equal(texts().length, 3)
  assert.notEqual(texts()[2].split('\n')[0], first)
  const [remaining] = a.ledger.actions()
  await a.ledger.answer(remaining.id, { which: 'b' })
  await send('2', fs)
  assert.equal(inputs.length, 2)
  assert.equal(texts().at(-1), '好的')
  assert.equal(a.history().turns.at(-1).input, '2')
})

test('迟到的回执沿用派单渠道，控制台已答的卡发前撤销', async (t) => {
  const { a, p, replies, send, texts, inputs } = fixture(t)
  p.send = async () => ({ delegationRef: 'delegation:late', conversation: 'late', disposition: 'pending' })
  replies.push(work)
  await send('检查')
  const [w] = a.ledger.all()
  a.ledger.observe(w, envelope('late', [single]))
  const [card] = a.ledger.actions()
  await a.ledger.answer(card.id, { which: 'a' })
  await a.idle()
  assert.deepEqual(texts(), ['好的'])
  assert.equal(inputs.length, 1)
})

test('工厂接收已解析密钥，状态脱敏，助手模型不可用时留言，IPC 不能伪造渠道', async (t) => {
  const brain = createScriptedBrain(undefined, { status: { engine: 'dsh', state: 'error', reason: '模型不可用' } })
  const { call, settings, idle, store, handlers, events, configs, stateDir } = await assistantHost(t, {
    brain,
    status: (kind, cfg) =>
      kind === 'wechat' ? { state: 'error', lastInboundAt: 456, lastError: `offline ${cfg.token} ${cfg.ownerUserId}`, accountId: cfg.accountId } : {},
  })
  assert.equal(configs.wechat.token, ENV.WX_KEY)
  assert.equal(configs.feishu.appSecret, ENV.FS_SECRET)
  assert.deepEqual(configs.feishu.ownerOpenIds, ['ou-owner'])
  assert.equal(handlers.wechat.stateDir, join(stateDir, 'assistant', 'channels'))
  for (const path of [handlers.feishu.stateDir, join(stateDir, 'assistant', 'media'), handlers.feishu.mediaDir, handlers.wechat.mediaDir])
    assert.equal(statSync(path).mode & 0o777, 0o700)
  const { channels } = await settings()
  assert.equal(channels.length, 2)
  assert.equal(channels.find((c) => c.kind === 'wechat').lastInboundAt, 456)
  assert.match(channels.find((c) => c.kind === 'wechat').lastError, /^offline/)
  assert.doesNotMatch(JSON.stringify(channels), /synthetic|wx-account|wx-owner|cli-id|ou-owner/)
  await call('assistant.turn', { text: '网页消息', channel: wx, images: ['/etc/hostname'] })
  await assert.rejects(call('assistant.turn', { text: { text: '嵌套', channel: fs } }))
  handlers.wechat.onMessage({ text: '渠道消息', channel: wx })
  const view = await idle()
  assert.deepEqual(
    view.conversation.turns.map((t) => t.channel),
    [undefined, wx],
  )
  assert.ok(store.get('assistant-conversations', 'main').turns.every((turn) => !turn.images))
  assert.deepEqual(
    events.filter(([action]) => action !== 'create'),
    [
      ['typing', wx, true],
      ['send', wx, '本轮处理失败，消息已保存。请查看任务状态，系统不会自动重放操作。'],
      ['typing', wx, false],
    ],
  )
  assert.deepEqual(
    store.all('automation-notices').map((n) => n.source),
    ['微信留言', 'Agent Mesh'],
    '大脑没启动另报一条',
  )
})

const channelsOnly = (t) => assistantHost(t, { assistant: { enabled: false, brain: undefined } })

test('助理关闭时仍启动并关闭渠道，留言回执与紧急故障通知分开', async (t) => {
  const { host, store, handlers, events, close } = await channelsOnly(t)
  await host.start()
  handlers.feishu.onMessage({ text: '第一条', channel: fs })
  handlers.wechat.onMessage({ text: '第二条', channel: wx })
  handlers.wechat.alert('微信令牌失效，需要重新登录 iLink')
  handlers.wechat.alert('微信令牌失效，需要重新登录 iLink')
  const notices = store.all('automation-notices')
  assert.equal(notices.length, 3)
  assert.equal(notices.find((n) => n.source === '飞书留言').text, '第一条')
  assert.equal(notices.find((n) => n.source === '微信留言').text, '第二条')
  const alert = notices.find((n) => n.source === 'Agent Mesh')
  assert.equal(alert.urgency, 'urgent')
  assert.equal(alert.channels.inbox, 'delivered')
  assert.equal(store.get('assistant-conversations', 'main'), undefined)
  await close()
  assert.deepEqual(events, [
    ['create', 'feishu'],
    ['create', 'wechat'],
    ['start', 'feishu'],
    ['start', 'wechat'],
    ['send', fs, '助理未启用，消息已保存，未执行操作。'],
    ['finished', fs],
    ['send', wx, '助理未启用，消息已保存，未执行操作。'],
    ['close', 'feishu'],
    ['close', 'wechat'],
  ])
})

test('存储清理按北京时间删除超过 30 天的日期目录，保留边界、非日期和链接', async (t) => {
  const { stateDir, sweep } = await assistantHost(t)
  const media = join(stateDir, 'assistant', 'media')
  const dir = join(media, 'wechat')
  for (const day of ['2026-11-18', '2026-11-19', '2026-11-20', '2026-02-30', 'other']) {
    mkdirSync(join(dir, day))
    writeFileSync(join(dir, day, 'file'), 'fixture')
  }
  symlinkSync(join(dir, 'other'), join(dir, '2026-01-01'))
  const now = Date.parse('2026-12-18T16:01:00Z')
  assert.equal(sweep(now)['assistant/media'], 1)
  assert.equal(existsSync(join(dir, '2026-11-18')), false)
  assert.deepEqual(readdirSync(dir).sort(), ['2026-01-01', '2026-02-30', '2026-11-19', '2026-11-20', 'other'])
})

test('委派后异步到达的审批卡只问原渠道，按原文拒绝后不重放', async (t) => {
  const { a, p, replies, send, texts, events } = fixture(t)
  const approvals = []
  p.send = async () => ({ delegationRef: 'delegation:late', conversation: 'late', disposition: 'pending' })
  p.approve = async (...args) => approvals.push(args)
  replies.push(work)
  await send('检查', fs)
  const [w] = a.ledger.all()
  a.ledger.observe(w, { disposition: 'auth-required', task: { id: 'task', metadata: { approval: { id: 'approve1', message: '允许检查？' } } } })
  await a.idle()
  assert.deepEqual(texts(), ['好的', '检查\n允许检查？\n1. 同意\n2. 拒绝'])
  assert.deepEqual(events.at(-1)[1], fs)
  await send('拒绝', { ...fs, messageId: 'answer' })
  await send('1', fs)
  assert.deepEqual(approvals, [['delegation:late', 'approve1', 'decline']])
  assert.equal(texts().at(-1), '好的')
})

for (const [reply, expected] of [
  ['1', '同意'],
  ['我同意发布。', '同意'],
  ['选第二个', '拒绝'],
  ['不批准', '拒绝'],
]) {
  test('微信查无渠道审批后直接答复 ' + reply, async (t) => {
    const { a, p, send, inputs, texts, seen } = fixture(t)
    p.config.channels = { wechat: { enabled: true, ownerUserId: wx.ref } }
    p.send = async () => envelope('publish', [{ kind: 'approval', id: 'publish', prompt: '批准发布？' }])
    const w = await a.ledger.dispatch('发布', '测试')
    await send('目前有啥待审批吗')
    assert.match(texts().at(-1), /直接回复/)
    await send(reply)
    assert.equal(seen.length, 0)
    assert.match(texts().at(-1), /已提交/)
    assert.equal(a.ledger.work(w.id).state, 'running')
    assert.equal(inputs[0][1], '批准发布？ → ' + expected)
    await send(reply)
    assert.equal(inputs.length, 1)
  })
}

test('微信多卡先澄清，模型只能选卡，疑问和条件不代答', async (t) => {
  const { a, p, send, inputs, texts, replies } = fixture(t)
  p.config.channels = { wechat: { enabled: true, ownerUserId: wx.ref } }
  let n = 0
  p.send = async () => envelope(String(++n), [{ kind: 'approval', id: 'publish', prompt: '批准发布？' }])
  await a.ledger.dispatch('发布甲', '测试')
  await a.ledger.dispatch('发布乙', '测试')
  const card = a.ledger.actions().find((c) => c.title === '发布乙')
  await send('查看待决策')
  await send('1')
  assert.match(texts().at(-1), /多张/)
  for (const input of ['我是说乙那件', '可以吗？', '如果测试通过就同意发布']) {
    replies.push(call('decision_show', { code: card.id.slice(0, 10) }), { content: '展示', toolCalls: [] })
    await send(input)
    assert.match(texts().at(-1), /^发布乙/)
    assert.equal(inputs.length, 0)
  }
  // 甲也看到过、还没答：不带卡号的短句不提交。
  await send('继续执行')
  assert.equal(inputs.length, 0)
  await send(`答复 ${card.id.slice(0, 10)} 继续执行`)
  assert.equal(inputs[0][0], 'delegation:2')
  assert.equal(a.ledger.actions().length, 1)
})

test('未送达、过期和已在控制台处理的卡不允许数字误答', async (t) => {
  const { a, p, send, inputs, texts, channels } = fixture(t)
  p.config.channels = { wechat: { enabled: true, ownerUserId: wx.ref } }
  p.send = async () => envelope('publish', [{ kind: 'approval', id: 'publish', prompt: '批准发布？' }])
  await a.ledger.dispatch('发布', '测试')
  const original = channels.wechat.send
  channels.wechat.send = async () => {
    throw Error('offline')
  }
  await send('查看待审批')
  channels.wechat.send = original
  await send('1')
  assert.equal(inputs.length, 0)
  await send('查看待审批')
  const later = p.now() + 16 * 60000
  p.now = () => later
  await send('1')
  assert.match(texts().at(-1), /过期/)
  assert.equal(inputs.length, 0)
  await send('查看待审批')
  await a.ledger.answer(a.ledger.actions()[0].id, { publish: { approve: false } })
  await send('1')
  assert.equal(inputs.length, 1)
  assert.match(inputs[0][1], /拒绝/)
})

test('审批推最近微信，主会话按本轮原话理解复合表达并恢复同一任务', async (t) => {
  const { a, p, send, texts, replies, inputs, seen } = fixture(t)
  p.send = async () => ({ delegationRef: 'delegation:late', conversation: 'late', disposition: 'pending' })
  const w = await a.ledger.dispatch('改造脚本', '检查')
  await send('你看下目前进度')
  a.ledger.observe(a.ledger.work(w.id), envelope('late', [{ kind: 'approval', id: 'publish', prompt: '批准发布？' }]))
  await a.idle()
  const card = a.ledger.actions()[0],
    code = card.id.slice(0, 10)
  assert.match(texts().at(-1), /批准发布/)
  assert.equal(card.channel.ref, wx.ref)
  const quote = '可以 同意继续推进'
  replies.push(call('decision_answer', { code, choices: ['同意'], quote: '之前同意过' }), { content: '请确认', toolCalls: [] })
  await send('有什么风险')
  assert.equal(inputs.length, 0)
  replies.push(call('decision_answer', { code, choices: ['同意'], quote }), { content: '已提交', toolCalls: [] })
  await send(quote)
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0][0], 'delegation:late')
  assert.equal(a.ledger.work(w.id).state, 'running')
  assert.match(texts().at(-1), /已提交/)
  for (const origin of ['schedule', 'patrol', 'backflow']) {
    await a.run({ id: origin, input: '同意', origin })
    assert.ok(!seen.at(-1).names.includes('decision_answer'))
  }
})

test('微信审批投递失败后网页兜底，恢复后不重复推送', async (t) => {
  const { a, p, channels, send, texts } = fixture(t)
  await send('继续跟进')
  p.send = async () => envelope('late', [{ kind: 'approval', id: 'q', prompt: '允许启动？' }])
  p.get = async () => p.send()
  const original = channels.wechat.send
  channels.wechat.send = async () => {
    throw Error('offline')
  }
  await a.ledger.dispatch('检查', '检查')
  await a.idle()
  assert.match(a.history().turns.at(-1).reply, /允许启动/)
  channels.wechat.send = original
  await a.tick(true)
  await a.idle()
  await a.tick(true)
  await a.idle()
  assert.equal(texts().filter((t) => t.includes('允许启动')).length, 1)
})

test('审批卡没有绑定渠道时，发到本人最近用过的渠道，只推一次', async (t) => {
  const { a, p, texts, events } = fixture(t)
  p.store.put('assistant-conversations', 'last-contact', { channel: wx })
  p.store.put('assistant-actions', 'unbound', {
    id: 'unbound',
    title: '磁盘审批',
    kind: 'approval',
    questions: [{ kind: 'approval', id: 'q', prompt: '磁盘审批是否同意' }],
  })
  await a.tick(true)
  await a.idle()
  await a.tick(true)
  await a.idle()
  assert.equal(texts().filter((t) => t.includes('磁盘审批')).length, 1)
  assert.equal(events.find((e) => e[0] === 'send')[1].ref, wx.ref)
})
