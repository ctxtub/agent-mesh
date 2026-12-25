// provenance: synthetic — 移植 DSH 的脚本化语音用例，使用假时钟、假上游与隔离状态。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createVoiceService, GREETING_TEXT } from '../../../packages/channel/voice-gemini/lib/browser.js'
import { newCallId } from '../../../packages/channel/voice-gemini/lib/store.js'
import { toolSummary } from '../../../packages/channel/voice-gemini/lib/summary.js'
import { foldLedger } from './fixture.mjs'

const KEY = 'AIzaSyFAKE-KEY-0123456789'
const T = (s) => `2026-11-14T10:00:${String(s).padStart(2, '0')}.000Z`
const settle = () => new Promise((resolve) => setImmediate(resolve))

const MAIN_SCHEMAS = [
  {
    name: 'work_create',
    description: '派活',
    parameters: { type: 'object', properties: { title: { type: 'string' }, brief: { type: 'string' } }, required: ['title', 'brief'] },
  },
  { name: 'work_list', description: '清单', parameters: { type: 'object', properties: { filter: { type: 'string' } } } },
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
}

class FakeUpstream {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.closedWith = null
    FakeUpstream.instances.push(this)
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
}
FakeUpstream.instances = []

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
  }
}

function harness({ events = [] } = {}) {
  const logs = []
  const clock = makeClock()
  const ledger = [...events]
  const records = []
  const delivered = []
  const calls = { work_create: [] }
  const coordinator = {
    async dispatchWork(args) {
      calls.work_create.push(args)
      const workId = 'w-golden'
      ledger.push({ type: 'work_created', id: workId, title: args.title, brief: args.brief, via: 'voice', ts: T(1) })
      ledger.push({ type: 'work_started', id: workId, sessionId: `s-${workId}`, ts: T(2) })
      return { ok: true, workId, text: `已创建并派发任务 ${workId}` }
    },
    async readWork() {
      return { ok: true, text: '完整结果全文' }
    },
  }
  FakeUpstream.instances.length = 0
  const config = { apiKeys: [KEY], model: 'gemini-live-1', voice: 'Aoede', bargeIn: 'auto' }
  const over = {}
  const upstream = FakeUpstream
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
  })
  return { service, logs, clock, ledger, records, delivered, calls }
}

// callId 是随机数；归一化成常量后逐字比对。
const norm = (v) =>
  JSON.stringify(v)
    .replace(/v-[0-9a-f]{8}/g, 'v-CALLID')
    .replace(/"seconds":\d+/g, '"seconds":N')

describe('voice 黄金测试：一通脚本化通话的完整输出', () => {
  it('浏览器帧、上游帧、记录、投递、日志全部逐字一致', async () => {
    const h = harness()
    const browser = new FakeBrowser()
    h.service.attach(browser)
    browser.say({ type: 'start' })
    await settle()
    const up = FakeUpstream.instances.at(-1)
    up.open()
    up.recv({ setupComplete: {} })
    await settle()

    browser.say({ type: 'ping' })
    browser.say({ type: 'duplex', device: 'mobile', duplex: 'half' })
    // 上行：一帧有声、一帧全零、静音（通知上游话说完了）、静音期间一帧（不上行）、取消静音再来一帧
    await h.clock.advance(300)
    const loud = Buffer.alloc(3200)
    loud.writeInt16LE(5000, 10)
    browser.say({ type: 'audio', data: loud.toString('base64') })
    browser.say({ type: 'audio', data: Buffer.alloc(3200).toString('base64') })
    browser.say({ type: 'mute', muted: true })
    browser.say({ type: 'audio', data: loud.toString('base64') })
    browser.say({ type: 'mute', muted: false })
    browser.say({ type: 'audio', data: 'R0hJ' })

    // 下行：用户转写、开口的音频、助手转写、打断（丢掉还没放的）、接着说、轮次结束
    await h.clock.advance(500)
    up.recv({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'FIRST_CHUNK_' } }] } }, inputTranscription: { text: '东京现在几点' } })
    up.recv({ outputTranscription: { text: '我去查' } })
    up.recv({ serverContent: { interrupted: true } })
    up.recv({
      outputTranscription: { text: '马上' },
      serverContent: { modelTurn: { parts: [{ inlineData: { data: 'SECOND_CHUNK' } }] }, turnComplete: true },
    })
    await settle()

    // 工具调用：work_create 立即应答，任务进入关注集
    up.recv({ toolCall: { functionCalls: [{ id: 'c1', name: 'work_create', args: { title: '东京时间', brief: '查东京现在几点' } }] } })
    await settle()

    // 台账出现该任务的结果 → tick 把提示发给上游（模型安静够久）
    h.ledger.push({ type: 'work_result', id: 'w-golden', n: 1, outcome: 'completed', preview: '东京现在是晚上 10 点', notify: true, ts: T(30) })
    await h.clock.advance(4_000)

    browser.say({ type: 'hangup' })
    await settle()

    // ── 浏览器收到的帧 ──
    assert.deepEqual(browser.frames.map(norm), [
      '{"type":"ready","callId":"v-CALLID","model":"gemini-live-1","bargeIn":"auto"}',
      '{"type":"pong"}',
      '{"type":"in_text","text":"东京现在几点"}',
      '{"type":"out_text","text":"我去查"}',
      '{"type":"interrupted"}',
      '{"type":"out_text","text":"马上"}',
      '{"type":"audio","data":"SECOND_CHUNK"}',
      '{"type":"turn_complete"}',
      '{"type":"tool","name":"work_create","summary":"派出：东京时间"}',
      '{"type":"tasks","running":1}',
      '{"type":"tasks","running":0}',
      '{"type":"ended","reason":"hangup"}',
    ])
    assert.deepEqual(browser.closed, { code: 1000, reason: 'hangup' })

    // ── 上游收到的帧 ──
    const upFrames = up.sent.map((f) => {
      const n = JSON.parse(JSON.stringify(f))
      if (n.setup) n.setup = '<setup>'
      if (n.realtimeInput?.text === GREETING_TEXT) n.realtimeInput.text = '<greeting>'
      if (n.realtimeInput?.audio) n.realtimeInput.audio.data = `<pcm:${n.realtimeInput.audio.data.length}>`
      return n
    })
    assert.deepEqual(
      upFrames.map((f, i) => `${i}:${JSON.stringify(f).replace(/v-[0-9a-f]{8}/g, 'v-CALLID')}`),
      [
        '0:{"setup":"<setup>"}',
        '1:{"realtimeInput":{"text":"<greeting>"}}',
        `2:{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"<pcm:${loud.toString('base64').length}>"}}}`,
        `3:{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"<pcm:${Buffer.alloc(3200).toString('base64').length}>"}}}`,
        '4:{"realtimeInput":{"audioStreamEnd":true}}',
        '5:{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"<pcm:4>"}}}',
        '6:{"toolResponse":{"functionResponses":[{"id":"c1","response":{"result":"已创建并派发任务 w-golden"},"scheduling":"SILENT","name":"work_create"}]}}',
        '7:{"realtimeInput":{"text":"[系统提示] 任务「东京时间」有结果了。结果：\\n东京现在是晚上 10 点\\n请在电话里把用户问的这件事答完整：先说结论，再把用户关心的要点和数字说清楚，用口语串起来，不念 Markdown 符号和链接。不要让用户去「助手事务」或别处看，也不要提「助手事务」。内容很长（比如几十项的清单）时，说总数和最要紧的几项，问用户要不要接着往下念，用户要就接着念。数字、时间、名字照上面的结果说，以它为准，你之前说过的不一致就纠正；不要编造，不要为此再派任务。"}}',
      ],
    )
    // 静音期间那一帧没上行
    assert.equal(up.sent.filter((f) => f.realtimeInput?.audio).length, 3)
    assert.deepEqual(up.closedWith, { code: 1000, reason: 'call ended' })

    // ── 通话记录（最后一次）──
    const rec = JSON.parse(norm(h.records.at(-1)))
    assert.deepEqual(rec, {
      v: 1,
      callId: 'v-CALLID',
      startedAt: '1970-01-01T00:16:40.000Z',
      endedAt: '1970-01-01T00:16:44.800Z',
      endReason: 'hangup',
      model: 'gemini-live-1',
      voice: 'Aoede',
      turns: [
        { role: 'user', text: '东京现在几点' },
        { role: 'assistant', text: '我去查马上' },
      ],
      tools: [{ name: 'work_create', summary: '派出：东京时间' }],
      works: [{ id: 'w-golden', title: '东京时间' }],
      delivered: false,
    })
    // turn_complete 时落过一次进度
    assert.ok(h.records.length >= 2)

    // ── 投递进主会话的入参 ──
    assert.equal(h.delivered.length, 1)
    assert.equal(norm(h.delivered[0].callId), '"v-CALLID"')

    // ── voice_* 日志事件序列 ──
    assert.deepEqual(
      h.logs.map((e) => norm(e)),
      [
        '{"event":"voice_call_connecting","callId":"v-CALLID","model":"gemini-live-1","voice":"Aoede","ms":0}',
        '{"event":"voice_call_ready","callId":"v-CALLID","model":"gemini-live-1","ms":0}',
        '{"event":"voice_tool","callId":"v-CALLID","name":"work_create","ms":0}',
        '{"event":"voice_note_sent","callId":"v-CALLID","key":"result:w-golden:1"}',
        '{"event":"voice_call_ended","callId":"v-CALLID","reason":"hangup","seconds":N,"turns":2,"works":1,"upFrames":3,"upLoud":2,"interrupted":1,"dialMs":800,"replyMs":500,"replyMaxMs":500,"bargeIn":"auto","device":"mobile","duplex":"half","echoTurns":0,"foreignTurns":0}',
      ],
    )
  })

  it('忙线：第二通收到 ended busy 并被关，第一通不受影响', async () => {
    const h = harness()
    const first = new FakeBrowser()
    h.service.attach(first)
    first.say({ type: 'start' })
    await settle()
    const second = new FakeBrowser()
    h.service.attach(second)
    assert.deepEqual(second.frames.map(norm), ['{"type":"ended","reason":"busy"}'])
    assert.deepEqual(second.closed, { code: 1000, reason: 'busy' })
    assert.equal(FakeUpstream.instances.length, 1)
    assert.equal(first.frames.filter((f) => f.type === 'ended').length, 0)
  })

  it('browser_lost：20 秒没收到浏览器帧就结束，上游跟着关', async () => {
    const h = harness()
    const browser = new FakeBrowser()
    h.service.attach(browser)
    browser.say({ type: 'start' })
    await settle()
    const up = FakeUpstream.instances.at(-1)
    up.open()
    up.recv({ setupComplete: {} })
    await settle()
    await h.clock.advance(18_000)
    browser.say({ type: 'ping' })
    await h.clock.advance(18_000)
    assert.equal(browser.closed, null)
    await h.clock.advance(4_000)
    assert.deepEqual(
      browser.frames.filter((f) => f.type === 'ended'),
      [{ type: 'ended', reason: 'browser_lost' }],
    )
    assert.deepEqual(up.closedWith, { code: 1000, reason: 'call ended' })
    assert.equal(h.logs.at(-1).reason, 'browser_lost')
  })
})
