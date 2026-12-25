// provenance: synthetic — 移植 DSH 的脚本化语音用例，使用假时钟、假上游与隔离状态。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createVoiceService, GREETING_TEXT } from '../../../packages/channel/voice-gemini/lib/browser.js'
import { newCallId } from '../../../packages/channel/voice-gemini/lib/store.js'
import { toolSummary } from '../../../packages/channel/voice-gemini/lib/summary.js'
import { foldLedger } from './fixture.mjs'

const KEY = 'AIzaSyFAKE-KEY-0123456789'
const KEY2 = 'AIzaSySPARE-KEY-9876543210'
/** 一小段下行声音；数字用来认先后。 */
const pcm = (n) => `PCM_CHUNK_${n}`
const heard = (...list) => ({ serverContent: { modelTurn: { parts: list.map((data) => ({ inlineData: { data } })) } } })
const T = (s) => `2026-11-14T10:00:${String(s).padStart(2, '0')}.000Z`
const settle = () => new Promise((resolve) => setImmediate(resolve))

// 主会话看得见的工具（宿主 tools.schemas 的形状）：任务工具 + 定时 + 记忆
const MAIN_SCHEMAS = [
  {
    name: 'work_create',
    description: '派活',
    parameters: { type: 'object', properties: { title: { type: 'string' }, brief: { type: 'string' } }, required: ['title', 'brief'] },
  },
  { name: 'work_list', description: '清单', parameters: { type: 'object', properties: { filter: { type: 'string' } } } },
  {
    name: 'schedule_create',
    description: '建定时',
    parameters: { type: 'object', properties: { title: { type: 'string' }, target: { type: 'string', enum: ['this_session', 'new'] } }, required: ['title'] },
  },
  { name: 'mcp__hindsight__recall', description: '查记忆', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
]

class FakeBrowser {
  constructor() {
    this.handlers = {}
    this.frames = []
    this.readyState = 1
    this.closed = null
  }
  on(ev, fn) {
    ;(this.handlers[ev] ??= []).push(fn)
  }
  emit(ev, ...args) {
    for (const fn of this.handlers[ev] ?? []) fn(...args)
  }
  send(text) {
    this.frames.push(JSON.parse(text))
  }
  close(code, reason) {
    if (this.closed) return
    this.closed = { code, reason }
    this.readyState = 3
    this.emit('close')
  }
  say(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)))
  }
  types() {
    return this.frames.map((f) => f.type)
  }
  of(type) {
    return this.frames.filter((f) => f.type === type)
  }
}

function makeFakeUpstreamClass(instances, { throwOnConstruct = null } = {}) {
  return class FakeUpstream {
    constructor(url) {
      if (throwOnConstruct) throw throwOnConstruct(url)
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closedWith = null
      instances.push(this)
    }
    send(text) {
      this.sent.push(JSON.parse(text))
    }
    close(code, reason) {
      this.closedWith = { code, reason }
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    recv(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) })
    }
    drop(code, reason) {
      this.readyState = 3
      this.onclose?.({ code, reason })
    }
    fail(message) {
      this.onerror?.({ message })
    }
  }
}

function makeClock() {
  let t = 1_000_000
  let id = 0
  const timers = new Map()
  return {
    now: () => t,
    setInterval(fn, ms) {
      const h = ++id
      timers.set(h, { fn, ms, next: t + ms, every: true })
      return h
    },
    setTimeout(fn, ms) {
      const h = ++id
      timers.set(h, { fn, ms, next: t + ms, every: false })
      return h
    },
    clearInterval(h) {
      timers.delete(h)
    },
    clearTimeout(h) {
      timers.delete(h)
    },
    async advance(ms) {
      const target = t + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.next <= target).sort((a, b) => a[1].next - b[1].next)[0]
        if (!due) break
        const [h, x] = due
        t = Math.max(t, x.next)
        if (x.every) x.next += x.ms
        else timers.delete(h)
        x.fn()
        await settle()
      }
      t = target
    },
    pending: () => timers.size,
  }
}

function harness({
  config = { apiKeys: [KEY], model: 'gemini-live-1', voice: 'Aoede', bargeIn: 'auto' },
  events = [],
  throwOnConstruct,
  answer,
  ...over
} = {}) {
  const instances = []
  const logs = []
  const clock = makeClock()
  const ledger = [...events]
  const records = []
  const delivered = []
  const calls = { work_create: [], message: [], answer: [], stop: [] }
  const coordinator = {
    async dispatchWork(args) {
      calls.work_create.push(args)
      if (!args.title || !args.brief) return { ok: false, text: '派任务失败：title 不能为空。' }
      const workId = `w-${String(calls.work_create.length).padStart(4, '0')}`
      ledger.push({ type: 'work_created', id: workId, title: args.title, brief: args.brief, via: 'voice', ts: T(1) })
      ledger.push({ type: 'work_started', id: workId, sessionId: `s-${workId}`, ts: T(2) })
      return { ok: true, workId, text: `已创建并派发任务 ${workId}` }
    },
    async messageWork(args) {
      calls.message.push(args)
      return { ok: true, text: `已转给 ${args.id}` }
    },
    async answerAction(args) {
      calls.answer.push(args)
      return answer ? answer(args) : { ok: true, text: `已把答复转给 ${args.id}` }
    },
    async stopWork(args) {
      calls.stop.push(args)
      return { ok: true, text: `已中止 ${args.id}` }
    },
    async readWork(args) {
      calls.read = [...(calls.read ?? []), args]
      return { ok: true, text: `任务 ${args.id} 工具进度 #1\n完整结果：全文`, resultText: '完整结果：全文' }
    },
  }
  const upstream = makeFakeUpstreamClass(instances, { throwOnConstruct })
  const service = createVoiceService({
    WebSocket: upstream,
    open: async () => ({
      ...config,
      callId: newCallId(),
      instructions: '系统指令-正文',
      tools: MAIN_SCHEMAS,
      silenceMs: 1500,
      maxCallMs: (over.maxMinutes ?? 30) * 60000,
    }),
    board: async () => ({ works: [...foldLedger(ledger).works.values()] }),
    record: async (r) => {
      records.push(structuredClone(r))
      if (r.endedAt && r.turns.some((t) => t.role === 'user')) delivered.push(r)
    },
    tool: async (callId, name, args) => {
      const summary = toolSummary(name, args)
      if (name === 'work_create') {
        const { workId } = await coordinator.dispatchWork({ ...args, via: 'voice', origin: 'user' })
        return { result: { id: workId, title: args.title }, summary }
      }
      if (name === 'work_list') return { result: `清单(${args.filter ?? 'active'})`, summary }
      if (name === 'work_stop') return { result: await coordinator.stopWork(args), summary }
      if (name === 'work_message') return { result: (await coordinator.messageWork({ ...args, origin: 'user', voice: true })).text, summary }
      if (name === 'work_read') {
        const { text, resultText } = await coordinator.readWork(args)
        return { result: { text, conclusion: resultText }, summary }
      }
      if (name === 'schedule_create') return { result: { id: 'schedule-1' }, summary }
      if (name === 'mcp__hindsight__recall') return { result: '记忆：' + args.query, summary }
      return { result: `Error: unknown tool "${name}"`, summary: null }
    },
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    log: (e) => logs.push(e),
    ...over,
  })
  return { service, instances, logs, clock, ledger, records, delivered, calls, coordinator }
}

async function startCall(h, { open = true, ready = true } = {}) {
  const browser = new FakeBrowser()
  h.service.attach(browser)
  browser.say({ type: 'start' })
  await settle()
  const up = h.instances.at(-1)
  if (up && open) {
    up.open()
    if (ready) {
      up.recv({ setupComplete: {} })
      await settle()
    }
  }
  return { browser, up }
}

describe('voice-call 一通电话', () => {
  it('开通：连上游带 key，发 setup，收到 setupComplete 后告诉浏览器 ready', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    assert.equal(up.url.endsWith(`?key=${KEY}`), true)
    const setup = up.sent[0].setup
    assert.equal(setup.model, 'models/gemini-live-1')
    assert.equal(setup.systemInstruction.parts[0].text, '系统指令-正文')
    assert.equal(setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 1500)
    assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede')
    const [ready] = browser.of('ready')
    assert.match(ready.callId, /^v-[0-9a-f]{8}$/)
    assert.equal(ready.model, 'gemini-live-1')
    assert.equal(h.service.activeCallId(), ready.callId)
    // 工具声明就是主会话那一套，转成 Live 格式
    const decls = setup.tools[0].functionDeclarations
    assert.deepEqual(
      decls.map((d) => d.name),
      ['work_create', 'work_list', 'schedule_create', 'mcp__hindsight__recall'],
    )
    assert.equal(
      decls.every((d) => d.behavior === 'NON_BLOCKING'),
      true,
    )
    assert.deepEqual(decls[2].parameters, {
      type: 'OBJECT',
      properties: { title: { type: 'STRING' }, target: { type: 'STRING', enum: ['this_session', 'new'] } },
      required: ['title'],
    })
  })

  it('读不到主会话工具：不连上游，报错结束', async () => {
    const h = harness({
      open: async () => {
        throw new Error('主会话还没准备好')
      },
    })
    const browser = new FakeBrowser()
    h.service.attach(browser)
    browser.say({ type: 'start' })
    await settle()
    assert.equal(h.instances.length, 0)
    assert.match(browser.of('error')[0].message, /主会话还没准备好/)
    assert.equal(browser.of('error')[0].code, 'voice_start_failed')
  })

  it('音频双向转发；静音时告诉上游话说完了，静音期间丢弃上行音频；字幕 / turn_complete 透传', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    browser.say({ type: 'audio', data: 'QUJD' })
    browser.say({ type: 'mute', muted: true })
    browser.say({ type: 'audio', data: 'REVG' })
    browser.say({ type: 'mute', muted: false })
    browser.say({ type: 'audio', data: 'R0hJ' })
    const uplink = up.sent.slice(2).map(({ realtimeInput: r }) => r.audio?.data ?? r)
    assert.deepEqual(uplink, ['QUJD', { audioStreamEnd: true }, 'R0hJ'])
    assert.equal(up.sent[2].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000')

    up.recv({ ...heard(pcm(1)), inputTranscription: { text: '你好' } })
    up.recv({ outputTranscription: { text: '在的' }, serverContent: { turnComplete: true } })
    await settle()
    assert.deepEqual(browser.types().slice(1), ['in_text', 'out_text', 'audio', 'turn_complete'])
  })

  it('工具调用：立即应答 toolResponse，带 id 和 name；work_create 带 via voice 并推 tool / tasks 帧', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.recv({ toolCall: { functionCalls: [{ id: 'c1', name: 'work_create', args: { title: '东京时间', brief: '查东京现在几点' } }] } })
    await settle()
    assert.deepEqual(h.calls.work_create, [{ title: '东京时间', brief: '查东京现在几点', via: 'voice', origin: 'user' }])
    const resp = up.sent.find((f) => f.toolResponse).toolResponse.functionResponses[0]
    assert.equal(resp.id, 'c1')
    assert.equal(resp.name, 'work_create')
    assert.match(resp.response.result, /已创建并派发任务 w-0001/)
    assert.deepEqual(browser.of('tool'), [{ type: 'tool', name: 'work_create', summary: '派出：东京时间' }])
    assert.deepEqual(browser.of('tasks'), [{ type: 'tasks', running: 1 }])
  })

  it('其余工具：work_list / work_message / work_stop / 未知工具 / 抛错都只回文字，不断线', async () => {
    const h = harness()
    h.coordinator.stopWork = async () => {
      throw new Error(`boom ${KEY}`)
    }
    const { browser, up } = await startCall(h)
    up.recv({
      toolCall: {
        functionCalls: [
          { id: 'a', name: 'work_list', args: { filter: 'all' } },
          { id: 'b', name: 'work_message', args: { id: 'w-1', message: '再查查', channel: 'voice' } },
          { id: 'c', name: 'work_stop', args: { id: 'w-1' } },
          { id: 'd', name: 'nope', args: {} },
          { name: 'work_create', args: {} },
        ],
      },
    })
    await settle()
    const by = Object.fromEntries(
      up.sent.filter((f) => f.toolResponse).map((f) => [f.toolResponse.functionResponses[0].id, f.toolResponse.functionResponses[0].response.result]),
    )
    assert.equal(by.a, '清单(all)')
    assert.equal(by.b, '已转给 w-1')
    assert.match(by.c, /^操作失败：boom \*\*\*$/)
    assert.match(by.d, /unknown tool "nope"/)
    assert.deepEqual(h.calls.message, [{ id: 'w-1', message: '再查查', channel: 'voice', origin: 'user', voice: true }])
    assert.equal(h.service.activeCallId() !== null, true)
    assert.equal(browser.of('ended').length, 0)
  })

  it('定时任务、记忆直接以主会话身份执行，不派出去；动作记进字幕和通话记录', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.recv({
      toolCall: {
        functionCalls: [
          { id: '1', name: 'schedule_create', args: { title: '提醒出门', target: 'this_session' } },
          { id: '2', name: 'mcp__hindsight__recall', args: { query: '用户喜欢什么音色' } },
        ],
      },
    })
    await settle()
    const by = Object.fromEntries(
      up.sent.filter((f) => f.toolResponse).map((f) => [f.toolResponse.functionResponses[0].id, f.toolResponse.functionResponses[0].response.result]),
    )
    assert.match(by['1'], /schedule-1/)
    assert.equal(by['2'], '记忆：用户喜欢什么音色')
    assert.equal(h.calls.work_create.length, 0)
    assert.deepEqual(
      browser.of('tool').map((f) => f.summary),
      ['建定时任务：提醒出门', '查记忆：用户喜欢什么音色'],
    )
    browser.say({ type: 'hangup' })
    await settle()
    assert.deepEqual(
      h.records.at(-1).tools.map((t) => t.name),
      ['schedule_create', 'mcp__hindsight__recall'],
    )
    assert.deepEqual(h.records.at(-1).works, [])
  })

  it('挂断：告诉浏览器 ended、关上游、写记录并把至少有一句用户话的通话投递出去；字幕合成整句', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.recv({ inputTranscription: { text: '帮我查' } })
    up.recv({ inputTranscription: { text: '东京时间' } })
    up.recv({ outputTranscription: { text: '好，' } })
    up.recv({ outputTranscription: { text: '我去办' }, serverContent: { turnComplete: true } })
    up.recv({ toolCall: { functionCalls: [{ id: 'c1', name: 'work_create', args: { title: '东京时间', brief: 'b' } }] } })
    await settle()
    browser.say({ type: 'hangup' })
    await settle()
    assert.deepEqual(browser.of('ended'), [{ type: 'ended', reason: 'hangup' }])
    assert.equal(up.closedWith.code, 1000)
    assert.deepEqual(browser.closed, { code: 1000, reason: 'hangup' })
    const final = h.records.at(-1)
    assert.equal(final.endReason, 'hangup')
    assert.equal(final.delivered, false)
    assert.deepEqual(final.turns, [
      { role: 'user', text: '帮我查东京时间' },
      { role: 'assistant', text: '好，我去办' },
    ])
    assert.deepEqual(final.works, [{ id: 'w-0001', title: '东京时间' }])
    assert.deepEqual(final.tools, [{ name: 'work_create', summary: '派出：东京时间' }])
    assert.equal(JSON.stringify(final).includes(KEY), false)
    assert.equal(h.delivered.length, 1)
    assert.equal(h.delivered[0].callId, final.callId)
    assert.equal(h.service.activeCallId(), null)
    assert.equal(h.clock.pending(), 0, '定时器都清掉了')
    // turn_complete 时也落过一次进度
    assert.ok(h.records.length >= 2)
  })

  it('没有用户说过话就不投递，但记录还是写', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.recv({ outputTranscription: { text: '喂？' } })
    await settle()
    browser.say({ type: 'hangup' })
    await settle()
    assert.equal(h.delivered.length, 0)
    assert.equal(h.records.at(-1).turns.length, 1)
  })

  it('浏览器断开：立即关上游，不再发 ended，仍投递记录', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.recv({ inputTranscription: { text: '你好' } })
    await settle()
    browser.close(1006, '')
    await settle()
    assert.equal(up.closedWith.code, 1000)
    assert.equal(browser.of('ended').length, 0)
    assert.equal(h.records.at(-1).endReason, 'browser_closed')
    assert.equal(h.delivered.length, 1)
  })

  it('上游断开：通知浏览器并关；带原话的原因原样转出', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.drop(1011, 'Internal error occurred.')
    await settle()
    assert.deepEqual(browser.of('error'), [{ type: 'error', message: 'Internal error occurred.', code: 1011 }])
    assert.deepEqual(browser.of('ended'), [{ type: 'ended', reason: 'upstream_closed' }])
    assert.ok(browser.closed)
    assert.equal(h.service.activeCallId(), null)
  })

  it('goAway 视为结束', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    up.recv({ goAway: { timeLeft: '5s' } })
    await settle()
    assert.deepEqual(browser.of('ended'), [{ type: 'ended', reason: 'go_away' }])
    assert.equal(up.closedWith.code, 1000)
  })

  it('到 voiceMaxMinutes 上限结束', async () => {
    const h = harness({ maxMinutes: 2, browserIdleMs: Infinity })
    const { browser } = await startCall(h)
    await h.clock.advance(119_000)
    assert.equal(browser.of('ended').length, 0)
    await h.clock.advance(1_500)
    assert.deepEqual(browser.of('ended'), [{ type: 'ended', reason: 'max_duration' }])
  })

  it('接通后先发一条问候提示，让助手先开口', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    assert.equal(browser.of('ready').length, 1)
    const texts = up.sent.filter((f) => f.realtimeInput?.text).map((f) => f.realtimeInput.text)
    assert.deepEqual(texts, [GREETING_TEXT])
    assert.match(GREETING_TEXT, /^\[系统提示\] 用户打来电话，你刚接起来/)
    assert.equal(browser.of('ready')[0].bargeIn, 'auto')
    const h2 = harness({ config: { apiKeys: [KEY], model: 'gemini-live-1', voice: 'Aoede', bargeIn: 'off' } })
    const second = await startCall(h2)
    assert.equal(second.browser.of('ready')[0].bargeIn, 'off')
    second.browser.say({ type: 'duplex', device: 'mobile', duplex: 'half' })
    second.browser.say({ type: 'hangup' })
    await settle()
    const ended = h2.logs.find((e) => e.event === 'voice_call_ended')
    assert.equal(ended.bargeIn, 'off')
    assert.equal(ended.device, 'mobile')
    assert.equal(ended.duplex, 'half')
    assert.equal(ended.echoTurns, 0)
  })

  it('work_read 取任务完整结果；台账里被截断的结果，提示里换成执行会话的完整原文', async () => {
    const h = harness({
      events: [
        { type: 'work_created', id: 'w-old', title: '旧任务', brief: 'b', ts: T(0) },
        { type: 'work_started', id: 'w-old', sessionId: 's-old', ts: T(1) },
      ],
    })
    const { up } = await startCall(h)
    up.recv({ toolCall: { functionCalls: [{ id: 'c1', name: 'work_read', args: { id: 'w-old' } }] } })
    await settle()
    const resp = up.sent.find((f) => f.toolResponse)
    assert.match(JSON.stringify(resp), /任务 w-old 工具进度 #1/)
    h.ledger.push({ type: 'work_result', id: 'w-old', n: 1, outcome: 'completed', preview: '前半段', truncated: true, notify: true, ts: T(30) })
    await h.clock.advance(6_000)
    const texts = up.sent.filter((f) => f.realtimeInput?.text && f.realtimeInput.text !== GREETING_TEXT).map((f) => f.realtimeInput.text)
    assert.equal(texts.length, 1)
    assert.match(texts[0], /任务「旧任务」有结果了/)
    assert.match(texts[0], /完整结果：全文/)
    assert.doesNotMatch(texts[0], /前半段/)
    assert.doesNotMatch(texts[0], /工具进度/)
  })

  it('ping 回 pong；20 秒一帧都没收到（锁屏、断网）就结束为 browser_lost，释放唯一通话位', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    browser.say({ type: 'ping' })
    assert.equal(browser.of('pong').length, 1)
    await h.clock.advance(18_000)
    browser.say({ type: 'ping' })
    await h.clock.advance(18_000)
    assert.equal(browser.closed, null, '一直有 ping 就不断')
    await h.clock.advance(4_000)
    assert.deepEqual(browser.of('ended').at(-1), { type: 'ended', reason: 'browser_lost' })
    assert.ok(up.closedWith, '上游跟着关')
    assert.equal(h.service.activeCallId(), null)
    const second = await startCall(h)
    assert.ok(second.browser.of('ready').length === 1, '可以马上再打')
  })

  it('结束日志带上行帧数、有声帧数、被打断次数以及浏览器上报的欠载次数与最大空窗，不含音频与字幕正文', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    const loud = Buffer.alloc(3200)
    loud.writeInt16LE(5000, 10)
    const audioB64 = loud.toString('base64')
    browser.say({ type: 'audio', data: Buffer.alloc(3200).toString('base64') })
    browser.say({ type: 'audio', data: audioB64 })
    up.recv({ inputTranscription: { text: '用户原话不应进日志' } })
    up.recv({
      serverContent: { modelTurn: { parts: [{ inlineData: { data: 'DOWNLINK_AUDIO_SECRET' } }] } },
      outputTranscription: { text: '助手字幕不应进日志' },
    })
    up.recv({ serverContent: { interrupted: true } })
    await settle()
    browser.say({ type: 'hangup', underruns: 3, maxGapMs: 620, clickToVoiceMs: 2100 })
    await settle()
    const ended = h.logs.find((e) => e.event === 'voice_call_ended')
    assert.equal(ended.upFrames, 2)
    assert.equal(ended.upLoud, 1)
    assert.equal(ended.interrupted, 1)
    assert.equal(ended.underruns, 3)
    assert.equal(ended.maxGapMs, 620)
    assert.equal(ended.clickToVoiceMs, 2100)
    const allLogs = JSON.stringify(h.logs)
    assert.equal(allLogs.includes('DOWNLINK_AUDIO_SECRET'), false)
    assert.equal(allLogs.includes('用户原话不应进日志'), false)
    assert.equal(allLogs.includes('助手字幕不应进日志'), false)
    assert.equal(allLogs.includes(audioB64), false)
  })

  it('浏览器写缓冲超过高水位时丢弃下行音频帧并只记一次背压日志，控制帧不丢', async () => {
    const h = harness({ audioHighWaterBytes: 1024 })
    const { browser, up } = await startCall(h)
    browser.bufferedAmount = 2048
    up.recv(heard(pcm(1), pcm(2)))
    up.recv({ outputTranscription: { text: '控制字幕必须送达' }, serverContent: { turnComplete: true } })
    await settle()
    assert.equal(browser.of('audio').length, 0)
    assert.deepEqual(browser.of('out_text'), [{ type: 'out_text', text: '控制字幕必须送达' }])
    assert.equal(browser.of('turn_complete').length, 1)
    assert.equal(h.logs.filter((e) => e.event === 'voice_browser_backpressure').length, 1)

    // 写缓冲回落后恢复发送下行音频
    browser.bufferedAmount = 0
    up.recv(heard(pcm(3)))
    await settle()
    await h.clock.advance(300)
    assert.deepEqual(browser.of('audio'), [{ type: 'audio', data: pcm(3) }])

    browser.say({ type: 'hangup', underruns: 1, maxGapMs: 410 })
    await settle()
    const ended = h.logs.find((e) => e.event === 'voice_call_ended')
    assert.equal(ended.droppedAudioFrames, 2)
    assert.equal(ended.underruns, 1)
    assert.equal(ended.maxGapMs, 410)
  })

  it('同时只允许一通：第二个连接收到 ended busy 并被关；第一通不受影响，结束后可再打', async () => {
    const h = harness()
    const first = await startCall(h)
    const second = new FakeBrowser()
    h.service.attach(second)
    assert.deepEqual(second.frames, [{ type: 'ended', reason: 'busy' }])
    assert.ok(second.closed)
    assert.equal(h.instances.length, 1)
    assert.equal(first.browser.of('ended').length, 0)
    first.browser.say({ type: 'hangup' })
    await settle()
    const third = await startCall(h)
    assert.equal(third.browser.of('ready').length, 1)
  })

  it('超过 1 MB 的浏览器帧：断开', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    browser.emit('message', Buffer.alloc((1 << 20) + 1, 97))
    await settle()
    assert.equal(browser.of('error')[0].code, 'frame_too_large')
    assert.equal(browser.of('ended')[0].reason, 'error')
    assert.ok(up.closedWith)
  })

  it('上游没在时限内确认 setup：结束并报错', async () => {
    const h = harness()
    const { browser } = await startCall(h, { ready: false })
    await h.clock.advance(31_000)
    assert.equal(browser.of('error')[0].code, 'voice_setup_timeout')
    assert.equal(browser.of('ended')[0].reason, 'error')
  })

  it('连上后一直没发 start：等一分钟，让用户有时间允许麦克风，到点结束', async () => {
    const h = harness()
    const browser = new FakeBrowser()
    h.service.attach(browser)
    await h.clock.advance(59_000)
    assert.equal(browser.closed, null)
    await h.clock.advance(2_000)
    assert.equal(browser.of('ended')[0].reason, 'error')
    assert.equal(h.instances.length, 0, '没拨出去')
    assert.equal(h.service.activeCallId(), null)
  })

  it('dispose 结束进行中的通话', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    h.service.dispose()
    assert.equal(browser.of('ended')[0].reason, 'error')
    assert.ok(up.closedWith)
    const late = new FakeBrowser()
    h.service.attach(late)
    assert.equal(late.frames[0].reason, 'busy')
  })
})

describe('voice-call 多把密钥', () => {
  const config = { apiKeys: [KEY, KEY2], model: 'gemini-live-1', voice: 'Aoede', bargeIn: 'auto' }
  const quota = 'You exceeded your current quota, please check your plan and billing details.'
  const keyOf = (up) => new URL(up.url).searchParams.get('key')
  const connect = async (up) => {
    up.open()
    up.recv({ setupComplete: {} })
    await settle()
  }

  it('额度用完：接通前自动换下一把，对端只等一会儿；之后的通话直接用没用完的，一小时后再把它当首选', async () => {
    const h = harness({ config })
    const { browser, up } = await startCall(h, { ready: false })
    up.recv({ error: { message: quota, code: 429 } })
    up.drop(1011, quota)
    await settle()
    assert.deepEqual(h.instances.map(keyOf), [KEY, KEY2])
    assert.deepEqual(browser.frames, [])
    await connect(h.instances[1])
    assert.deepEqual(browser.types(), ['ready'])
    const [switched] = h.logs.filter((e) => e.event === 'voice_key_switched')
    assert.equal(switched.left, 1)
    assert.match(switched.reason, /quota/)
    assert.doesNotMatch(JSON.stringify([h.logs, browser.frames, h.records]), /AIzaSy/)
    browser.say({ type: 'hangup' })
    await settle()

    const next = await startCall(h)
    assert.equal(keyOf(next.up), KEY2)
    next.browser.say({ type: 'hangup' })
    await settle()
    await h.clock.advance(60 * 60_000)
    assert.equal(keyOf((await startCall(h)).up), KEY)
  })

  it('全都用完：说清楚什么时候恢复', async () => {
    const h = harness({ config })
    const { browser, up } = await startCall(h, { ready: false })
    up.drop(1011, quota)
    await settle()
    h.instances[1].drop(1011, quota)
    await settle()
    assert.equal(h.instances.length, 2)
    assert.deepEqual(browser.of('error'), [{ type: 'error', message: '语音通话的额度用完了，每天下午四点后恢复', code: 1011 }])
    assert.deepEqual(browser.of('ended'), [{ type: 'ended', reason: 'error' }])
    assert.equal(h.clock.pending(), 0)
  })

  it('别的原因连不上也换下一把，但下次仍先用它；都连不上时给出最后的原因', async () => {
    const h = harness({ config })
    const { browser } = await startCall(h, { open: false })
    h.instances[0].fail('connect ETIMEDOUT')
    h.instances[0].drop(1006, '')
    await settle()
    h.instances[1].drop(1008, 'API key not valid')
    await settle()
    assert.equal(browser.of('error')[0].message, 'API key not valid')
    assert.equal(keyOf((await startCall(h)).up), KEY)
  })

  it('通话中途额度用完：请用户重拨，重拨用另一把', async () => {
    const h = harness({ config })
    const { browser, up } = await startCall(h)
    up.drop(1011, quota)
    await settle()
    assert.equal(h.instances.length, 1)
    assert.equal(browser.of('error')[0].message, '这把密钥的额度用完了，请重新拨打')
    assert.equal(keyOf((await startCall(h)).up), KEY2)
  })
})

describe('voice-call 流畅度', () => {
  const upAudio = (up) => up.sent.filter((f) => f.realtimeInput?.audio).map((f) => f.realtimeInput.audio.data)

  it('每轮开头的声音压住 300 ms 再一起放，之后随到随放；一轮说完时不再等，被打断时丢掉', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    const played = () => browser.of('audio').map((f) => f.data)
    up.recv(heard('AAA=', pcm(1), pcm(2)))
    await settle()
    await h.clock.advance(299)
    assert.deepEqual(played(), [])
    await h.clock.advance(1)
    assert.deepEqual(played(), [pcm(1), pcm(2)], '开口前的空音频不算')
    up.recv(heard(pcm(3)))
    await settle()
    assert.deepEqual(played().slice(2), [pcm(3)])
    up.recv({ serverContent: { turnComplete: true } })

    up.recv(heard(pcm(4)))
    await settle()
    assert.equal(played().length, 3)
    up.recv({ serverContent: { turnComplete: true } })
    await settle()
    assert.deepEqual(played().slice(3), [pcm(4)])
    assert.equal(browser.types().at(-1), 'turn_complete')

    up.recv(heard(pcm(5)))
    up.recv({ serverContent: { interrupted: true } })
    await settle()
    await h.clock.advance(1_000)
    assert.equal(played().length, 4)
  })

  it('边连上游边读任务基线；基线读完之前不比较，读完后只提示新变化', async () => {
    const gate = Promise.withResolvers()
    const works = [{ id: 'w-1', status: 'running', title: '写周报', results: [] }]
    let first = true
    const h = harness({
      board: async () => {
        if (first) {
          first = false
          await gate.promise
        }
        return { works: structuredClone(works) }
      },
    })
    const { browser, up } = await startCall(h)
    assert.equal(browser.of('ready').length, 1, '基线没读完也能接通')
    await h.clock.advance(3_000)
    const notes = () => up.sent.map((f) => f.realtimeInput?.text).filter((t) => t?.includes('有结果了'))
    assert.deepEqual(browser.of('tasks'), [])
    gate.resolve()
    await settle()
    await h.clock.advance(3_000)
    assert.deepEqual(notes(), [])
    Object.assign(works[0], { status: 'done', results: [{ n: 1, notify: true, outcome: 'completed', preview: '写完了' }] })
    await h.clock.advance(2_000)
    assert.equal(notes().length, 1)
  })

  it('用户说话时、说完等模型回答时都不插任务提示；模型答完静一秒再说', async () => {
    const works = [{ id: 'w-1', status: 'running', title: '写周报', results: [] }]
    const h = harness({ browserIdleMs: Infinity, board: async () => ({ works: structuredClone(works) }) })
    const { up } = await startCall(h)
    const notes = () => up.sent.map((f) => f.realtimeInput?.text).filter((t) => t?.includes('有结果了'))
    await h.clock.advance(5_000)
    up.recv({ voiceActivity: { type: 'ACTIVITY_START' } })
    await settle()
    Object.assign(works[0], { status: 'done', results: [{ n: 1, notify: true, outcome: 'completed', preview: '写完了' }] })
    await h.clock.advance(20_000)
    assert.equal(notes().length, 0)
    up.recv({ voiceActivity: { type: 'ACTIVITY_END' } })
    up.recv({ inputTranscription: { text: '明天有什么安排' } })
    await settle()
    await h.clock.advance(3_000)
    assert.equal(notes().length, 0)
    up.recv(heard(pcm(1)))
    up.recv({ outputTranscription: { text: '明天上午有个会' }, serverContent: { turnComplete: true } })
    await settle()
    await h.clock.advance(900)
    assert.equal(notes().length, 0)
    await h.clock.advance(1_100)
    assert.equal(notes().length, 1)
  })

  it('派活前应过声的，派出去就不让模型再说一句；没应过声、没派成和别的工具照常说', async () => {
    let fail = false
    const h = harness({
      tool: async (_id, name) => {
        if (fail) throw new Error('同时在跑的任务已满')
        return { result: name === 'work_create' ? { id: 'w-1' } : 'ok', summary: null }
      },
    })
    const { up } = await startCall(h)
    let n = 0
    const call = async (name) => {
      up.recv({ toolCall: { functionCalls: [{ id: `c${++n}`, name, args: {} }] } })
      await settle()
      return up.sent.findLast((f) => f.toolResponse).toolResponse.functionResponses[0].scheduling
    }
    const said = (text) => up.recv({ inputTranscription: { text } })
    const spoke = () => up.recv(heard(pcm(1)))
    const turnEnd = () => up.recv({ serverContent: { turnComplete: true } })
    spoke()
    turnEnd()
    said('查天气')
    assert.equal(await call('work_create'), 'WHEN_IDLE', '上一轮说过的不算')
    spoke()
    turnEnd()
    said('再查下路况')
    spoke()
    assert.equal(await call('work_create'), 'SILENT')
    assert.equal(await call('work_list'), 'WHEN_IDLE')
    fail = true
    assert.equal(await call('work_create'), 'WHEN_IDLE')
  })

  it('静音很久也不掉线：半分钟没有上行就补一小段静音', async () => {
    const h = harness({ browserIdleMs: Infinity })
    const { browser, up } = await startCall(h)
    browser.say({ type: 'mute', muted: true })
    await h.clock.advance(29_000)
    assert.deepEqual(upAudio(up), [])
    await h.clock.advance(62_000)
    assert.equal(upAudio(up).length, 3)
    assert.ok(Buffer.from(upAudio(up)[0], 'base64').every((b) => b === 0))
  })

  it('日志记下接通、开口、回答和工具各用了多久；任务提示和打字引出的回答不算', async () => {
    const h = harness()
    const speech = Buffer.alloc(1280)
    speech.writeInt16LE(6000, 10)
    const browser = new FakeBrowser()
    h.service.attach(browser)
    await h.clock.advance(400)
    browser.say({ type: 'start' })
    await settle()
    const up = h.instances[0]
    await h.clock.advance(600)
    up.open()
    up.recv({ setupComplete: {} })
    await settle()
    const reply = async (ms) => {
      await h.clock.advance(ms)
      up.recv(heard(pcm(1)))
      up.recv({ serverContent: { turnComplete: true } })
      await settle()
    }
    await reply(500)
    for (const ms of [900, 1500, 1200]) {
      browser.say({ type: 'audio', data: speech.toString('base64') })
      await reply(ms)
    }
    browser.say({ type: 'hangup' })
    await settle()
    const log = (event) => h.logs.find((e) => e.event === event)
    assert.equal(log('voice_call_ready').ms, 600)
    const ended = log('voice_call_ended')
    assert.deepEqual([ended.dialMs, ended.replyMs, ended.replyMaxMs], [1100, 1200, 1500])
  })
})

describe('voice-call key 脱敏', () => {
  const noKey = (value) => assert.equal(JSON.stringify(value).includes(KEY), false, 'key 泄露了')

  it('构造上游抛错（消息里带 URL）：错误文本和日志都不含 key', async () => {
    const h = harness({ throwOnConstruct: (url) => new Error(`Invalid URL ${url}`) })
    const { browser } = await startCall(h)
    const [err] = browser.of('error')
    assert.match(err.message, /key=\*\*\*/)
    noKey(browser.frames)
    noKey(h.logs)
    noKey(h.records)
  })

  it('上游 error 事件、非正常关闭原因里带 key：连上前后都脱敏', async () => {
    const h = harness()
    const { browser, up } = await startCall(h, { open: false })
    up.fail(`connect ECONNREFUSED wss://host/x?key=${KEY}`)
    up.drop(1006, '')
    await settle()
    assert.match(browser.of('error')[0].message, /\?key=\*\*\*/)
    noKey(browser.frames)
    noKey(h.logs)

    const h2 = harness()
    const live = await startCall(h2)
    live.up.recv({ error: { message: `bad key ${KEY}`, code: 400 } })
    await settle()
    live.up.drop(1008, `API key not valid: ${KEY}`)
    await settle()
    assert.match(live.browser.of('error')[0].message, /bad key \*\*\*/)
    assert.match(live.browser.of('error')[1].message, /API key not valid: \*\*\*/)
    noKey(live.browser.frames)
    noKey(h2.logs)
    noKey(h2.records)
  })

  it('上游 out_text、in_text、tool_call 参数里带 key 均脱敏，audio 帧原样透传', async () => {
    const h = harness()
    const { browser, up } = await startCall(h)
    const cleanAudio = 'QUJDREVGR0hJSktMTU5PUA=='
    up.recv({
      serverContent: { modelTurn: { parts: [{ inlineData: { data: cleanAudio } }] } },
      inputTranscription: { text: `用户提到 ${KEY}` },
    })
    up.recv({
      outputTranscription: { text: `助手复述 ${KEY}` },
      serverContent: { turnComplete: true },
    })
    up.recv({
      toolCall: {
        functionCalls: [
          {
            id: 'c-redact',
            name: 'work_create',
            args: {
              title: `任务 ${KEY}`,
              brief: `说明 ${KEY}`,
              nested: { list: [`嵌套 ${KEY}`, 42, null] },
            },
          },
        ],
      },
    })
    await settle()
    browser.say({ type: 'hangup' })
    await settle()

    assert.deepEqual(browser.of('in_text'), [{ type: 'in_text', text: '用户提到 ***' }])
    assert.deepEqual(browser.of('out_text'), [{ type: 'out_text', text: '助手复述 ***' }])
    assert.deepEqual(browser.of('tool'), [{ type: 'tool', name: 'work_create', summary: '派出：任务 ***' }])
    assert.deepEqual(browser.of('audio'), [{ type: 'audio', data: cleanAudio }])
    assert.equal(h.calls.work_create.length, 1)
    assert.equal(h.calls.work_create[0].title, '任务 ***')
    assert.equal(h.calls.work_create[0].brief, '说明 ***')
    assert.deepEqual(h.calls.work_create[0].nested, { list: ['嵌套 ***', 42, null] })
    assert.ok(h.records.length >= 2)
    assert.deepEqual(h.records.at(-1).turns, [
      { role: 'user', text: '用户提到 ***' },
      { role: 'assistant', text: '助手复述 ***' },
    ])
    assert.deepEqual(h.records.at(-1).works, [{ id: 'w-0001', title: '任务 ***' }])
    noKey(browser.frames)
    noKey(h.records)
    noKey(h.logs)
    noKey(h.calls.work_create)

    // 验证 audio 帧跳过 redact 原样透传（即使载荷恰好含 key 子串也不会被改写），且不进记录与日志
    const h2 = harness()
    const live = await startCall(h2)
    const audioPayload = `PCM_${KEY}_RAW`
    live.up.recv({ serverContent: { modelTurn: { parts: [{ inlineData: { data: audioPayload } }] } } })
    await settle()
    await h2.clock.advance(300)
    live.browser.say({ type: 'hangup' })
    await settle()
    assert.deepEqual(live.browser.of('audio'), [{ type: 'audio', data: audioPayload }])
    noKey(h2.records)
    noKey(h2.logs)
  })
})

describe('voice-call 通话中回报', () => {
  const running = [
    { type: 'work_created', id: 'w-old', title: '旧任务', brief: 'b', ts: T(0) },
    { type: 'work_started', id: 'w-old', sessionId: 's-old', ts: T(1) },
    { type: 'work_created', id: 'w-other', title: '已结束的', brief: 'b', ts: T(0) },
    { type: 'work_result', id: 'w-other', n: 1, outcome: 'completed', preview: '早就完了', notify: true, ts: T(2) },
  ]

  it('开通时在跑的任务出结果：每秒盯一次，模型静默够久才把提示发给它；没关注的任务不提示', async () => {
    const h = harness({ events: running })
    const { browser, up } = await startCall(h)
    await h.clock.advance(5_000)
    assert.deepEqual(browser.of('tasks'), [{ type: 'tasks', running: 1 }])
    const textFrames = () => up.sent.filter((f) => f.realtimeInput?.text && f.realtimeInput.text !== GREETING_TEXT)
    assert.equal(textFrames().length, 0)

    h.ledger.push({ type: 'work_result', id: 'w-old', n: 1, outcome: 'completed', preview: '东京现在是晚上 10 点', notify: true, ts: T(30) })
    h.ledger.push({ type: 'work_created', id: 'w-new', title: '不相干', brief: 'b', ts: T(30) })
    h.ledger.push({ type: 'work_result', id: 'w-new', n: 1, outcome: 'completed', preview: '无关', notify: true, ts: T(31) })
    // 模型刚好在说话：不能插嘴
    await h.clock.advance(900)
    up.recv({ outputTranscription: { text: '正在说' } })
    await settle()
    await h.clock.advance(100)
    assert.equal(textFrames().length, 0, '模型刚出过声，不发')
    await h.clock.advance(2_000)
    assert.equal(textFrames().length, 1)
    assert.match(textFrames()[0].realtimeInput.text, /^\[系统提示\] 任务「旧任务」有结果了/)
    assert.match(textFrames()[0].realtimeInput.text, /东京现在是晚上 10 点/)
    assert.deepEqual(browser.of('tasks').at(-1), { type: 'tasks', running: 0 })
    await h.clock.advance(10_000)
    assert.equal(textFrames().length, 1, '不重复，也不提示没关注的任务')
  })

  it('本通派出的任务也会提示；审批类排在普通结果前面', async () => {
    const h = harness({ events: running })
    const { up } = await startCall(h)
    up.recv({ toolCall: { functionCalls: [{ id: 'c1', name: 'work_create', args: { title: '新活', brief: 'b' } }] } })
    await settle()
    h.ledger.push({ type: 'work_result', id: 'w-old', n: 1, outcome: 'completed', preview: '旧的好了', notify: true, ts: T(30) })
    h.ledger.push({ type: 'action_requested', id: 'w-0001', actionId: 'a-1', by: 'exec', kind: 'approval', question: '要删吗', ts: T(31) })
    await h.clock.advance(10_000)
    const texts = up.sent.filter((f) => f.realtimeInput?.text && f.realtimeInput.text !== GREETING_TEXT).map((f) => f.realtimeInput.text)
    assert.equal(texts.length, 2)
    assert.match(texts[0], /任务「新活」.*等用户决定/)
    assert.match(texts[1], /任务「旧任务」有结果了/)
  })
})

it('开通 IPC 未返回时挂断，迟到应答只释放通话位，关闭控制台等待最终记录', async () => {
  const gate = Promise.withResolvers()
  const h = harness({ open: () => gate.promise })
  const browser = new FakeBrowser()
  h.service.attach(browser)
  browser.say({ type: 'start' })
  browser.say({ type: 'hangup' })
  const closing = h.service.dispose()
  gate.resolve({ apiKeys: [KEY], callId: 'v-00112233', voice: 'Puck', model: 'fake', tools: [] })
  await closing
  assert.equal(h.instances.length, 0)
  assert.deepEqual(
    h.records.map((r) => [r.callId, r.endReason]),
    [['v-00112233', 'hangup']],
  )
  assert.equal(h.clock.pending(), 0)
})

it('守护持续失联时，在守护回收通话位之前关上游', async () => {
  const h = harness({
    browserIdleMs: Infinity,
    board: async () => {
      throw Error('synthetic disconnect')
    },
  })
  const { browser, up } = await startCall(h)
  await h.clock.advance(46000)
  assert.equal(browser.of('error').at(-1).code, 'voice_ipc_lost')
  assert.equal(up.closedWith.code, 1000)
})

it('dispose 在 open 或 record 永不返回时受 2 秒上限约束，并主动关闭对端与上游', async () => {
  const never = () => new Promise(() => {})
  const h = harness({ record: never })
  const { browser, up } = await startCall(h)
  let resolved = false
  const closing = h.service.dispose().then(() => {
    resolved = true
  })
  assert.equal(browser.of('ended')[0].reason, 'error')
  assert.ok(up.closedWith)
  await settle()
  assert.equal(resolved, false)
  await h.clock.advance(2000)
  await closing
  assert.equal(resolved, true)
  assert.equal(h.clock.pending(), 0)
})

it('通话开始前和通话中新到的审批各播一次；答复附本人最近一句话，工具调用后这一轮结束仍有效，又提示了新的事就作废', async () => {
  const calls = []
  const works = [
    { id: 'old', status: 'waiting', title: '旧任务', results: [], pendingAction: { kind: 'approval', actionId: '0123456789', question: '可以执行吗' } },
  ]
  const h = harness({
    board: async () => ({ works: [...works] }),
    tool: async (id, name, args) => {
      calls.push(args)
      return { result: { ok: true } }
    },
  })
  const { up } = await startCall(h)
  const reminders = () => up.sent.map((f) => f.realtimeInput?.text).filter((t) => t?.includes('decision_answer'))
  let n = 0
  const answer = async (code, quote) => {
    const id = `c${++n}`
    up.recv({
      toolCall: { functionCalls: [{ id, name: 'decision_answer', args: { code, choices: ['同意'], quote, voiceEvidence: '伪造', voiceTurn: 99 } }] },
    })
    up.recv({ serverContent: { turnComplete: true } })
    await settle()
    return up.sent.map((f) => f.toolResponse?.functionResponses[0]).find((r) => r?.id === id).response.result
  }
  await h.clock.advance(4000)
  assert.equal(reminders().length, 1)
  assert.match(reminders()[0], /0123456789/)
  up.recv({ inputTranscription: { text: '旧任务' } })
  up.recv({ inputTranscription: { text: '同意' } })
  await settle()
  await answer('0123456789', '旧任务同意')
  await answer('0123456789', '旧任务同意')
  assert.deepEqual(
    calls.map((c) => [c.voiceEvidence, c.voiceTurn]),
    [
      ['旧任务同意', 1],
      ['旧任务同意', 1],
    ],
  )

  works.push({ ...works[0], id: 'new', title: '新任务', pendingAction: { ...works[0].pendingAction, actionId: '1234567890' } })
  await h.clock.advance(6000)
  assert.equal(reminders().length, 2)
  assert.match(reminders()[1], /1234567890/)
  assert.match(await answer('1234567890', '旧任务同意'), /没有听到本人的答复/)
  assert.equal(calls.length, 2)
  up.recv({ inputTranscription: { text: '新任务也同意' } })
  await settle()
  await answer('1234567890', '新任务也同意')
  assert.deepEqual([calls[2].voiceEvidence, calls[2].voiceTurn], ['新任务也同意', 2])
})
