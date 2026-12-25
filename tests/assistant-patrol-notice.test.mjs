// provenance: synthetic — 假渠道、脚本大脑、固定北京时间；通知与收件箱走真实插件，飞书直发由替身应答。
import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantHost, CHANNELS } from './helpers/assistant-host.mjs'
import { createScriptedBrain } from './helpers/scripted-brain.mjs'

const time = (hm, day = 19) => Date.parse(`2026-12-${day}T${hm}:00+08:00`)
const iso = (ms) => new Date(ms).toISOString()
const call = (name, args) => ({ content: '', toolCalls: [{ id: 'x', function: { name, arguments: JSON.stringify(args) } }] })
const schedule = { jobId: 'j', title: '标题', text: '内容', runId: 'r' }
const SOURCE = 'agent:cloud/assistant'
const FALLBACK = '微信推送失败，改发飞书群'

/** send 是微信发送前执行的动作，抛错即发送失败；pushed 收集发到飞书的通知。 */
async function fixture(t, { hm = '09:00', wechat = false, send } = {}) {
  const clock = { now: time(hm) }
  const replies = []
  const pushed = []
  const brain = createScriptedBrain(async () => replies.shift() ?? { content: '回复', toolCalls: [] })
  let f
  const problems = () => f.store.all('assistant-logs').filter((row) => row.level !== 'info')
  // 先于夹具自己的清理登记，关完助理、库还开着时核对日志。
  t.after(async () => {
    await f?.host.close()
    assert.deepEqual(
      problems().filter((row) => !row.text.startsWith(FALLBACK)),
      [],
    )
  })
  f = await assistantHost(t, {
    alias: 'cloud',
    brain,
    clock: { now: () => clock.now },
    channels: { wechat: { ...CHANNELS.wechat, enabled: wechat }, feishu: CHANNELS.feishu },
    assistant: { push: 'wechat' },
    automation: { notify: {} },
    noticeSend: async (message) => {
      pushed.push(message)
      return { status: 'sent' }
    },
    hook: (action, _kind, ...args) => (action === 'send' ? send?.(...args) : undefined),
  })
  const { store } = f
  const { assistant: a } = f.facade
  const tick = async () => {
    await a.tick()
    await a.idle()
  }
  const todo = (id = 't-a', x = {}) =>
    store.put('assistant-todos', id, { id, title: id, status: 'open', remindAt: iso(clock.now), urgency: 'normal', remindCount: 0, ...x })
  const notice = (id, urgency = 'normal') =>
    store.put('automation-notices', id, { id, source: '来源', urgency, channels: { inbox: 'sent' }, title: '通知', text: '正文', created: iso(clock.now) })
  return {
    ...f,
    a,
    clock,
    pushed,
    tick,
    todo,
    notice,
    replies,
    problems,
    records: () => store.all('automation-notices').filter((n) => n.source === SOURCE),
    inbox: () => a.ledger.notices.entries(),
  }
}

test('巡查推微信成功：一条通知只记 wechat delivered，不进收件箱', async (t) => {
  const f = await fixture(t, { wechat: true })
  f.todo()
  await f.tick()
  const [n] = f.records()
  assert.equal(f.records().length, 1)
  assert.equal(n.deliveryId, `${SOURCE}:assistant:${f.a.history().turns[0].id}`)
  assert.equal(n.source, SOURCE)
  assert.equal(n.text, '回复')
  assert.deepEqual(n.channels, { wechat: 'delivered' })
  assert.equal(n.pushError, undefined)
  assert.deepEqual(f.sends(), [['send', { kind: 'wechat', ref: CHANNELS.wechat.ownerUserId }, '回复']])
  assert.equal(f.pushed.length, 0)
  f.notice('inbox-1')
  assert.deepEqual(
    f.inbox().map((x) => x.id),
    ['inbox-1'],
  )
  // 收件箱只按 channels.inbox 过滤，微信通知不进收件箱。
  assert.equal(
    f.a.ledger.notices.entries().some((x) => x.source === SOURCE),
    false,
  )
})

test('巡查推微信失败：同一条通知记 wechat failed、脱敏原因和飞书结果，不产生第二条', async (t) => {
  const f = await fixture(t, {
    wechat: true,
    send: async () => {
      throw Error(`offline token sk-abcdefghijklmnop for ${CHANNELS.wechat.ownerUserId}`)
    },
  })
  f.todo()
  await f.tick()
  const [n] = f.records()
  assert.equal(f.records().length, 1)
  assert.deepEqual(n.channels, { wechat: 'failed', feishu: 'sent' })
  assert.match(n.pushError, /^offline/)
  assert.doesNotMatch(n.pushError, /sk-abcdefghijklmnop|owner/)
  assert.ok([...n.pushError].length <= 200)
  assert.equal(f.pushed.length, 1)
  assert.ok(f.problems().some((row) => row.text.startsWith(FALLBACK)))
})

test('微信渠道未启用：原因固定为「微信渠道未启用」并改发飞书群', async (t) => {
  const f = await fixture(t)
  f.todo()
  await f.tick()
  const [n] = f.records()
  assert.equal(f.records().length, 1)
  assert.deepEqual(n.channels, { wechat: 'failed', feishu: 'sent' })
  assert.equal(n.pushError, '微信渠道未启用')
})

test('系统通知已经发到飞书的，助理不再转告；没送达或一分钟后还不确定的由助理补告', async (t) => {
  for (const [state, age, told] of [
    ['sent', 0, true],
    ['failed', 0, false],
    ['unknown', 0, true],
    ['unknown', 60_000, false],
  ]) {
    const f = await fixture(t, { hm: '10:30', wechat: true })
    await f.tick()
    const before = f.sends().length
    f.ctx.meshNotify.inbox.post({
      deliveryId: 'system',
      source: 'Agent Mesh',
      urgency: 'urgent',
      channels: { feishu: state, inbox: 'delivered' },
      title: '登录已失效',
      text: '请重新登录',
      format: 'plain',
    })
    f.clock.now += age
    await f.tick()
    assert.equal(f.sends().length - before, told ? 0 : 1, `${state} ${age}`)
  }
})

test('安静时段与 stay_quiet 的回复不推送，在轮次和巡查记录上标明原因', async (t) => {
  const f = await fixture(t, { hm: '23:01' })
  f.a.schedule(schedule)
  await f.a.idle()
  assert.equal(f.records().length, 0)
  assert.equal(f.a.history().turns.at(-1).notPushed, 'quiet-hours')
  f.replies.push(call('stay_quiet', { reason: '无事' }))
  f.a.schedule(schedule)
  await f.a.idle()
  assert.equal(f.a.history().turns.at(-1).notPushed, 'quiet')
  assert.equal(f.records().length, 0)
  const g = await fixture(t)
  g.replies.push(call('stay_quiet', { reason: '无事' }))
  g.todo()
  await g.tick()
  assert.equal(g.a.patrol.state().runs.at(-1).notPushed, 'quiet')
  assert.equal(g.records().length, 0)
})

test('只读命令不写 assistant.command 诊断，assistant.turn 照写', async (t) => {
  const { call: command, idle, audits } = await assistantHost(t)
  for (let i = 0; i < 4; i++) await command('assistant.view')
  await assert.rejects(command('assistant.voice.board', { callId: 'none' }))
  assert.deepEqual(audits(), [])
  const { turnId } = await command('assistant.turn', { text: '测试正文' })
  assert.equal((await idle()).conversation.turns[0].id, turnId)
  assert.deepEqual(
    audits().map((x) => [x.method, x.by]),
    [['assistant.turn', 'operator']],
  )
  assert.doesNotMatch(JSON.stringify(audits()), /测试正文/)
})
