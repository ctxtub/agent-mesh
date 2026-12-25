// provenance: synthetic — 假渠道、假模型、假语音上游与假宿主；审批卡与四个入口走 dist 里的真实代码。
import assert from 'node:assert/strict'
import { assistantVoicePorts, channelDeclarations } from '@agent-mesh/base'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../../packages/assistant/assistant/lib/service.js'
import { AssistantVoice } from '../../packages/assistant/assistant/lib/voice-bridge.js'
import { createLiveService } from '../../packages/channel/voice-gemini/lib/session.js'
import { validateAutomation } from '../config.mjs'
import { tmpRoot } from '../helpers.mjs'
import { recordPorts } from './record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './scripted-brain.mjs'

export const CHANNELS = {
  feishu: { kind: 'feishu', ref: 'fs-chat' },
  wechat: { kind: 'wechat', ref: 'wx-owner' },
}
const START = Date.parse('2026-12-18T03:00:00Z')
const MINUTE = 60_000
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** direct 为真时配置飞书个人对话，会话就是 CHANNELS.feishu；主动回复按 push 先推指定渠道。 */
export function harness(t, { direct = false, push } = {}) {
  const clock = { now: START }
  const approvals = [],
    inputs = [],
    sent = [],
    errors = [],
    offered = []
  const hooks = { model: null, approve: null, send: null }
  const store = new Store(':memory:')
  const channel = (kind) => ({
    kind,
    start() {},
    close: async () => {},
    typing: async () => {},
    // 真实发送要花时间，之后到达的消息才晚于送达。
    send: async (to, text) => {
      await hooks.send?.(to, text)
      clock.now += 1
      sent.push({ kind, text })
    },
    status: () => ({ kind, enabled: true, state: 'connected' }),
  })
  const channels = { feishu: channel('feishu'), wechat: channel('wechat') }
  const config = validateAutomation(
    { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), voice: { enabled: true, apiKeys: ['env:LIVE'] } } },
    { role: 'primary' },
  ).assistant
  config.channels = {
    wechat: { enabled: true, ownerUserId: CHANNELS.wechat.ref },
    ...(direct ? { feishu: { enabled: true, ownerChatId: CHANNELS.feishu.ref } } : {}),
  }
  if (push) config.push = push
  const brain = createScriptedBrain(async (messages, tools) => {
    offered.push(tools.map((x) => x.function.name))
    return (await hooks.model?.(messages, tools)) ?? { content: '好的', toolCalls: [] }
  })
  let dispatched = 0
  const p = {
    ...recordPorts(store),
    config,
    brain,
    stateDir: tmpRoot(),
    now: () => clock.now,
    signal: new AbortController().signal,
    timers: { set: () => 0, clear: () => {} },
    channels: { get: (kind) => channels[kind], statuses: () => Object.values(channels).map((c) => c.status()) },
    declarations: channelDeclarations,
    report: (e) => errors.push(e.message),
    ...(direct ? { direct: CHANNELS.feishu } : {}),
    // 与通知服务一样，发进个人对话的消息前后都告诉助理；没有配置个人对话的进群。
    speak: async ({ text, direct: pushed }) => {
      if (pushed?.state === 'delivered') return { [pushed.channel]: 'delivered' }
      if (!direct) return { feishu: 'sent' }
      await h.interject({ text, inHistory: true })
      return { direct: 'sent' }
    },
    send: async () => {
      const n = ++dispatched
      return {
        delegationRef: 'delegation:' + n,
        conversation: 'c' + n,
        disposition: 'auth-required',
        task: {
          id: 't' + n,
          status: { state: 'TASK_STATE_AUTH_REQUIRED', timestamp: '2026-12-18T02:00:00Z' },
          metadata: { approval: { id: 'approval-' + n, message: '批准发布？' } },
        },
      }
    },
    approve: async (...args) => {
      approvals.push(args)
      await hooks.approve?.(...args)
    },
    input: async (...args) => {
      inputs.push(args)
      return { disposition: 'pending' }
    },
  }
  const a = new Assistant(p)
  const instances = [a]
  let live
  const voice = new AssistantVoice(a, assistantVoicePorts, { LIVE: 'synthetic-live-key' })
  t.after(async () => {
    live?.end('hangup')
    voice.close()
    for (const instance of instances) await instance.close()
    store.close()
  })

  const h = {
    a,
    p,
    clock,
    approvals,
    inputs,
    sent,
    errors,
    offered,
    hooks,
    voice,
    /** 通知服务往会话里发了一条消息；state 是发送结果，during 在发送途中执行。 */
    async interject({ text = '磁盘快满了', to = CHANNELS.feishu, state = 'sent', inHistory = false, during } = {}) {
      a.interjected(to, 'sending')
      await during?.()
      clock.now += 1
      if (state === 'sent') sent.push({ kind: to.kind, text })
      a.interjected(to, state, inHistory)
    },
    advance: (ms) => {
      clock.now += ms
    },
    // 模拟守护重启：同一个库上重建助理。
    restart: () => {
      const next = new Assistant(p)
      instances.push(next)
      return next
    },
    // 按创建顺序返回卡片，已答的也保留，便于拼卡号。
    cards: () => store.all('assistant-actions').sort((x, y) => x.createdAt - y.createdAt),
    code: (i = 0) => h.cards()[i].id.slice(0, 10),
    // 宿主收到的审批：A0 = 批准第一张卡，D1 = 拒绝第二张卡，- = 零提交。
    submissions() {
      assert.equal(inputs.length, 0, '审批卡不应走补充输入')
      return (
        approvals
          .map(([ref, id, decision]) => {
            const n = Number(ref.split(':')[1])
            assert.equal(id, 'approval-' + n)
            assert.ok(['approve', 'decline'].includes(decision))
            return (decision === 'approve' ? 'A' : 'D') + (n - 1)
          })
          .join('+') || '-'
      )
    },
    async say(entry, text) {
      if (entry === 'web') a.turn(text)
      else a.fromChannel({ text, channel: CHANNELS[entry] })
      await a.idle()
    },
    reply: () => a.history().turns.at(-1)?.reply,
    async dispatch(count = 1) {
      for (let i = 0; i < count; i++) {
        h.advance(1)
        await a.ledger.dispatch('发布' + '甲乙丙'[h.cards().length], '测试')
      }
      await a.idle()
    },
    // 用户在这个会话里让助理派活，那一轮直接产生审批卡。
    async ask(entry) {
      let done = false
      hooks.model = async () => {
        if (done) return
        done = true
        return { content: '', toolCalls: [{ id: 'w', type: 'function', function: { name: 'work_create', arguments: '{"title":"发布","brief":"发布"}' } }] }
      }
      await h.say(entry, '帮我发布')
      hooks.model = null
    },
    // 渠道卡要先有该渠道的本人消息，卡才会绑定并推送过去；网页卡不能有渠道联系记录。
    async push(entry, count = 1) {
      if (CHANNELS[entry]) await h.say(entry, '你好')
      await h.dispatch(count)
    },
    // 模型调用一次 decision_answer，quote 照抄本轮原话。
    decide(text, { card = 0, approve = true, choices } = {}) {
      let called = false
      hooks.model = async (_messages, tools) => {
        if (called || !tools.some((x) => x.function.name === 'decision_answer')) return
        called = true
        return {
          content: '',
          toolCalls: [
            {
              id: 'd',
              type: 'function',
              function: {
                name: 'decision_answer',
                arguments: JSON.stringify({ code: h.code(card), choices: choices ?? [approve ? '同意' : '拒绝'], quote: text }),
              },
            },
          ],
        }
      }
    },
    // 经真实 Live 会话：字幕帧与工具调用帧由假上游推入，证据的拼接和清除走 session.ts。
    async call() {
      let up, ready, tick
      const texts = []
      const waiting = new Map()
      const opened = new Promise((resolve) => {
        ready = resolve
      })
      let callId
      const command = (method, args = {}) => voice.command('assistant.voice.' + method, args, 'operator')
      const service = createLiveService({
        WebSocket: class {
          readyState = 1
          constructor() {
            up = this
            ready()
          }
          send(raw) {
            const text = JSON.parse(raw).realtimeInput?.text
            if (text) texts.push(text)
            for (const r of JSON.parse(raw).toolResponse?.functionResponses ?? []) waiting.get(r.id)?.(r.response.result)
          }
          close() {
            this.readyState = 3
          }
        },
        open: async () => {
          const result = await command('open')
          callId = result.callId
          return result
        },
        tool: (id, name, args) => command('tool', { callId: id, name, args }),
        board: (id) => command('board', { callId: id }),
        record: async () => {},
        now: () => clock.now,
        setInterval: (fn) => ((tick = fn), 0),
        clearInterval: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
      })
      const frames = []
      live = service.attach({ sendAudio() {}, sendEvent: (f) => frames.push(f), close() {} }, { greet: false })
      live.start()
      await opened
      const recv = async (obj) => {
        up.onmessage({ data: JSON.stringify(obj) })
        await settle()
      }
      await recv({ setupComplete: {} })
      assert.ok(live.isLive())
      let seq = 0
      return {
        frames,
        callId: () => callId,
        notes: () => texts,
        // 台账轮询后静默一秒才放出提示。
        async tick() {
          h.advance(1000)
          tick()
          await settle()
          await settle()
        },
        heard: (text) => recv({ inputTranscription: { text } }),
        turnComplete: () => recv({ serverContent: { turnComplete: true } }),
        interrupted: () => recv({ serverContent: { interrupted: true } }),
        typed: async (text) => {
          live.sendText(text)
          await settle()
        },
        async decide(quote, { card = 0, approve = true, choices, extra = {} } = {}) {
          const id = 'call-' + ++seq
          const result = new Promise((resolve) => waiting.set(id, resolve))
          up.onmessage({
            data: JSON.stringify({
              toolCall: {
                functionCalls: [
                  { id, name: 'decision_answer', args: { code: h.code(card), choices: choices ?? [approve ? '同意' : '拒绝'], quote, ...extra } },
                ],
              },
            }),
          })
          return await result
        },
        // 守护按心跳续租，推进时钟时逐段读台账，保持同一通话。
        async wait(ms) {
          for (let left = ms; left > 0; left -= MINUTE / 2) {
            h.advance(Math.min(left, MINUTE / 2))
            await command('board', { callId })
          }
        },
      }
    },
  }
  return h
}
