// provenance: synthetic — 内存 KV、固定北京时间、模型、通知和 jobs 端口替身。
import assert from 'node:assert/strict'
import test from 'node:test'
import { channelDeclarations } from '@agent-mesh/base'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateJob } from '../packages/assistant/automation/lib/jobs.js'
import { noticeId } from '../packages/collab/notify/lib/notices.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const time = (hm, day = 19) => Date.parse(`2026-12-${day}T${hm}:00+08:00`)
const iso = (ms) => new Date(ms).toISOString()
const call = (name, args) => ({ content: '', toolCalls: [{ id: 'x', function: { name, arguments: JSON.stringify(args) } }] })
const schedule = { jobId: 'j', title: '标题', text: '内容', runId: 'r' }
/** wechat 给出先推微信时的发送结果：ok、error，off 是没启用；不给就不先推微信。 */
function fixture(t, hm = '09:00', patrol = {}, wechat) {
  const store = new Store(':memory:')
  const diagnostics = [],
    sent = [],
    seen = [],
    push = [],
    replies = [],
    errors = [],
    jobs = [{ kind: 'program', id: 'other' }],
    disabled = []
  const clock = { now: time(hm) }
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), patrol } }, { role: 'primary' }).assistant
  if (wechat) config.push = 'wechat'
  if (wechat && wechat !== 'off') config.channels = { wechat: { enabled: true, ownerUserId: 'owner' } }
  const brain = createScriptedBrain(async (messages) => {
    seen.push(structuredClone(messages))
    const next = replies.shift()
    if (next instanceof Error) throw next
    return next ?? { content: '回复', toolCalls: [] }
  })
  const a = new Assistant({
    ...recordPorts(store, { now: () => clock.now }),
    stateDir: tmpRoot(),
    config,
    signal: new AbortController().signal,
    now: () => clock.now,
    declarations: channelDeclarations,
    channels: {
      get: () => ({
        send: async (ref, text) => {
          if (wechat === 'error') throw Error('offline')
          sent.push({ ref, text })
        },
      }),
      statuses: () => [],
    },
    report: (e) => (e.message === '微信推送失败，改发通知' ? diagnostics.push(e) : errors.push(e)),
    speak: async (args) => (push.push(args), { feishu: 'sent' }),
    brain,
    send: async () => ({ delegationRef: 'd', conversation: 'c', disposition: 'pending' }),
    get: async () => ({ disposition: 'pending' }),
    steps: async () => ({ steps: [] }),
    jobs: {
      list: () => jobs,
      add: async (job, note) => {
        assert.equal(note, job.title)
        jobs.push(job)
      },
      disable: async (id) => disabled.push(id),
    },
  })
  t.after(async () => {
    await a.close()
    store.close()
    assert.deepEqual(errors, [])
  })
  const tick = async () => {
    await a.tick()
    await a.idle()
  }
  const todo = (id = 't-a', x = {}) =>
    store.put('assistant-todos', id, { id, title: id, status: 'open', remindAt: iso(clock.now), urgency: 'normal', remindCount: 0, ...x })
  const notice = (id, x = {}) =>
    a.p.notices.post({
      deliveryId: id,
      source: '来源',
      urgency: 'urgent',
      format: 'plain',
      channels: { inbox: 'delivered' },
      title: '通知',
      text: '正文',
      ...x,
    })
  const mark = (id) => store.get('assistant-inbox', noticeId(id))
  return { errors, diagnostics, sent, a, store, clock, seen, push, replies, jobs, disabled, tick, todo, notice, mark, state: () => a.patrol.state() }
}
test('空时点、去重、补漏边界和关闭巡查', async (t) => {
  const f = fixture(t)
  await f.tick()
  await f.tick()
  assert.equal(f.state().lastSlot, iso(time('09:00')))
  assert.equal(f.state().runs.length, 1)
  assert.equal(f.state().runs[0].items, 0)
  assert.equal(f.seen.length, 0)
  f.clock.now = time('15:01')
  await f.tick()
  assert.equal(f.state().runs.length, 1)
  const off = fixture(t, '09:00', { enabled: false })
  off.todo()
  await off.tick()
  assert.equal(off.state(), undefined)
})
test('用户让路只推一次，到点待办优先', async (t) => {
  const f = fixture(t)
  f.a.turn('你好')
  await f.a.idle()
  await f.tick()
  assert.equal(f.state().deferred.until, time('09:30'))
  f.clock.now = time('09:29')
  f.a.turn('再问')
  await f.a.idle()
  await f.tick()
  assert.equal(f.state().runs.length, 0)
  f.clock.now += 60000
  await f.tick()
  assert.equal(f.state().runs.length, 1)
  const g = fixture(t)
  g.a.turn('刚说过')
  await g.a.idle()
  g.todo()
  await g.tick()
  assert.equal(g.state().runs[0].trigger, 'slot')
  assert.equal(g.push.length, 1)
})
test('夜间待办、到期退避、最后一次与模型改时', async (t) => {
  const f = fixture(t, '02:00')
  f.todo()
  await f.tick()
  assert.equal(f.seen.length, 0)
  f.todo('t-u', { urgency: 'urgent' })
  await f.tick()
  assert.equal(f.state().runs[0].trigger, 'due')
  assert.equal(f.push[0].urgency, 'urgent')
  assert.equal(f.store.get('assistant-todos', 't-u').remindCount, 1)
  assert.equal(f.store.get('assistant-todos', 't-a').remindCount, 0)
  f.clock.now = time('11:00')
  f.todo('t-last', { firstRemindedAt: iso(time('09:00', 12)), remindCount: 4 })
  f.replies.push(call('todo_update', { id: 't-a', remind_at: '2026-12-20 11:30' }))
  await f.tick()
  assert.equal(f.store.get('assistant-todos', 't-a').remindCount, 0)
  assert.equal(f.store.get('assistant-todos', 't-last').status, 'expired')
  assert.match(f.a.history().turns.at(-1).input, /先不提了/)
})
test('失败后半小时重试，成功再计次', async (t) => {
  const f = fixture(t, '11:00')
  f.todo()
  f.replies.push(Error('offline'))
  await f.tick()
  assert.equal(f.errors.shift().message, 'offline')
  assert.equal(f.state().dueRetryAt, iso(time('11:30')))
  assert.equal(f.push.length, 0)
  f.clock.now = time('11:29')
  await f.tick()
  assert.equal(f.seen.length, 1)
  f.clock.now += 60000
  await f.tick()
  assert.equal(f.store.get('assistant-todos', 't-a').remindCount, 1)
})
test('急事合成一轮，写入失败的留给例行巡查；几小时内的同一件事不再单独说', async (t) => {
  const f = fixture(t, '07:00')
  await f.tick()
  f.notice('a')
  f.notice('b', { title: '另一件' })
  f.replies.push(call('note_add', {}))
  await f.tick()
  assert.deepEqual([f.state().runs[0].trigger, f.state().runs[0].items], ['inbox', 2])
  assert.equal(f.mark('a').retry.count, 1)
  f.notice('c')
  await f.tick()
  assert.equal(f.state().runs.length, 1)
  f.clock.now = time('09:00')
  await f.tick()
  assert.equal(f.state().runs[1].items, 3)
  const { input } = f.a.history().turns.at(-1)
  assert.match(input, /上次处理时有写入失败/)
  assert.match(input, /紧急 · 已告诉用户\] 通知/)
  assert.match(input, /紧急 · 重复\] 通知/)
  for (const id of ['a', 'b', 'c']) assert.ok(f.mark(id).seenAt)
})
test('决策卡等待两小时，巡查拒绝直接派活', async (t) => {
  const f = fixture(t)
  for (const [id, age] of [
    ['old', 7200000],
    ['young', 7199999],
  ])
    f.store.put('assistant-actions', id, {
      id,
      title: id,
      brief: '决定',
      createdAt: f.clock.now - age,
      questions: [
        {
          id: 'decision',
          kind: 'single',
          prompt: '决定',
          options: [
            { id: '去办', label: '去办' },
            { id: '不办', label: '不办' },
          ],
        },
      ],
    })
  f.replies.push(call('work_create', { title: '不可', brief: '不可' }))
  await f.tick()
  assert.match(f.a.history().turns[0].input, /old/)
  assert.doesNotMatch(f.a.history().turns[0].input, /young/)
  assert.match(f.seen[1].at(-1).content, /工具参数无效/)
  assert.equal(f.a.ledger.all().length, 0)
  assert.equal(f.state().reminders.old.count, 1)
})
test('四种来源工具表、定时创建停用和派活来源', async (t) => {
  const { a, jobs, disabled } = fixture(t)
  const common =
    'work_list work_read work_message schedule_list todo_add todo_update todo_list todo_read note_add note_update note_list note_read inbox_list inbox_read'.split(
      ' ',
    )
  for (const origin of ['user', 'backflow', 'patrol', 'schedule']) {
    const tools = a.ledger.tools(origin === 'user', () => {}, origin)
    const extra =
      origin === 'user'
        ? ['work_create', 'work_stop', 'agents_list', 'schedule_create', 'schedule_stop']
        : origin === 'schedule'
          ? ['stay_quiet', 'work_create']
          : ['stay_quiet', 'work_propose', ...(origin === 'patrol' ? ['work_create'] : [])]
    if (origin !== 'schedule') extra.push('work_recheck')
    assert.deepEqual([...tools.keys()].sort(), [...common, ...extra].sort())
    assert.equal(a.chat.quietAllowedFor({ origin }), origin !== 'user')
    if (origin === 'schedule') await tools.get('work_create').run(JSON.stringify({ title: '派活', brief: '执行' }))
  }
  assert.equal(a.ledger.all()[0].origin, 'schedule')
  const tools = a.ledger.tools(true, () => {})
  const run = (name, args = {}) => tools.get(name).run(JSON.stringify(args))
  const { id } = await run('schedule_create', { title: '标题', text: '内容', rrule: 'RRULE:FREQ=DAILY' })
  assert.match(id, /^assistant-[a-f0-9]{8}$/)
  assert.equal(jobs[1].rrule, 'DTSTART;TZID=Asia/Shanghai:20261219T090000\nRRULE:FREQ=DAILY')
  assert.equal(jobs[1].kind, 'assistant')
  assert.deepEqual(jobs[1].run, { text: '内容' })
  assert.equal(jobs[1].mutating, false)
  // 真实 Jobs 校验接受助理建的事项，且回读后再写（jobs.set 整份替换）仍然合法。
  const valid = validateJob(jobs[1], 'jobs[1]', ['inbox'])
  assert.equal(valid.kind, 'assistant')
  assert.equal(valid.deliver, undefined)
  assert.deepEqual(validateJob(valid, 'jobs[1]', ['inbox']), valid)
  assert.deepEqual(await run('schedule_list'), [jobs[1]])
  assert.ok((await run('schedule_stop', { id: 'other' })).error)
  await run('schedule_stop', { id })
  assert.deepEqual(disabled, [id])
})
test('定时入队、静默、用户和夜间不外推', async (t) => {
  const f = fixture(t)
  f.a.turn('你好')
  await f.a.idle()
  assert.equal(f.push.length, 0)
  const { turnId } = f.a.schedule(schedule)
  await f.a.idle()
  assert.equal(f.a.history().turns[1].origin, 'schedule')
  assert.equal(f.a.history().turns[1].input, '<schedule id="j" title="标题">内容</schedule>')
  assert.deepEqual(f.push, [{ text: '回复', urgency: 'normal', dedupeKey: 'assistant:' + turnId, backup: true }])
  f.replies.push(call('stay_quiet', { reason: '无事' }))
  f.a.schedule(schedule)
  await f.a.idle()
  assert.ok(f.a.history().turns.at(-1).quiet)
  f.clock.now = time('23:01')
  f.a.schedule(schedule)
  await f.a.idle()
  assert.equal(f.push.length, 1)
})
test('同轮写入重试成功后不再保留收件，静默也计次', async (t) => {
  const f = fixture(t, '11:00')
  await f.tick()
  f.notice('one', { urgency: 'normal' })
  f.clock.now = time('14:00')
  f.replies.push(call('note_add', {}), call('note_add', { title: '补记' }), call('stay_quiet', { reason: '已记下' }))
  await f.tick()
  assert.ok(f.mark('one').seenAt)
  assert.equal(f.state().runs.at(-1).reason, '已记下')
  assert.equal(f.push.length, 0)
})
test('忙时巡查只排一次，超时作废，过期的排队项不能再运行', async (t) => {
  const f = fixture(t, '11:00')
  const gate = Promise.withResolvers()
  f.replies.push(gate.promise)
  f.a.turn('占用')
  f.todo()
  try {
    await f.a.tick()
    await f.a.tick()
    assert.equal(f.state().runs.length, 1)
    f.clock.now += 1800001
    await f.a.tick()
    assert.equal(f.state().runs[0].ended, 'failed')
  } finally {
    gate.resolve({ content: '结束', toolCalls: [] })
    await f.a.idle()
  }
  assert.equal(f.a.history().turns.length, 1)
  assert.equal(f.store.get('assistant-todos', 't-a').remindCount, 0)
})
test('外推异常只记诊断，轮次已保存', async (t) => {
  const f = fixture(t)
  const errors = []
  f.a.p.report = (e) => errors.push(e)
  f.a.p.speak = async () => {
    throw Error('offline')
  }
  f.a.schedule(schedule)
  await f.a.idle()
  assert.equal(errors[0].message, 'offline')
  assert.equal(f.a.history().turns[0].reply, '回复')
})
test('卡住提醒与非用户结果可静默，混入用户终态结果则不可', async (t) => {
  const f = fixture(t)
  const { id } = await f.a.ledger.dispatch('任务', '说明')
  const work = f.a.ledger.work(id)
  const allowed = () => f.a.chat.quietAllowedFor({ origin: 'backflow', card: { items: f.a.ledger.work(id).events } })
  f.a.ledger.save(work, '21 分钟没有新进展', true)
  assert.equal(allowed(), true)
  work.origin = 'schedule'
  work.state = 'done'
  f.a.ledger.save(work, '定时任务的结果', true)
  assert.equal(allowed(), true)
  work.origin = 'user'
  work.state = 'unknown'
  f.a.ledger.save(work, '结果待核对', true)
  assert.equal(allowed(), false)
})
test('卡住按最近活动判定，时点提醒按键退避，最多保存六十次巡查', async (t) => {
  const f = fixture(t, '09:00', { times: ['09:00', '10:00'] })
  const { id } = await f.a.ledger.dispatch('磁盘', '检查')
  const work = f.a.ledger.work(id)
  work.activity = f.clock.now - 21 * 60000
  work.wakeCount = 2
  f.a.ledger.save(work)
  await f.tick()
  assert.match(f.a.history().turns[0].input, /21 分钟没动静/)
  assert.equal(f.state().reminders['s-' + id + '-' + work.updatedAt].count, 1)
  f.clock.now = time('10:00')
  await f.tick()
  assert.equal(f.state().runs.at(-1).items, 0)
  f.store.del('assistant-works', id)
  for (let i = 0; i < 61; i++) {
    f.clock.now += 86400000
    await f.tick()
  }
  assert.equal(f.state().runs.length, 60)
  assert.deepEqual(f.state().reminders, {})
})

test('先推微信：时点播报、紧急提级和到点待办都先推，未启用或发送失败记诊断并改发默认去处', async (t) => {
  for (const mode of ['off', 'error', 'ok']) {
    const f = fixture(t, '09:00', {}, mode)
    f.todo()
    await f.tick()
    f.clock.now += 60000
    f.notice('urgent')
    await f.tick()
    f.clock.now += 60000
    f.todo('another')
    await f.tick()
    assert.deepEqual(
      f.state().runs.map((r) => r.trigger),
      ['slot', 'inbox', 'due'],
    )
    // 微信送达与回落都经 speak 落同一条记录，带上微信结果。
    assert.equal(f.push.length, 3)
    for (const p of f.push)
      assert.deepEqual(p.direct, {
        channel: 'wechat',
        ...(mode === 'ok' ? { state: 'delivered' } : { state: 'failed', error: mode === 'error' ? 'offline' : '微信渠道未启用' }),
      })
    assert.equal(f.diagnostics.length, mode === 'ok' ? 0 : 3)
    assert.equal(f.sent.length, mode === 'ok' ? 3 : 0)
    for (const s of f.sent) assert.deepEqual(s, { ref: { kind: 'wechat', ref: 'owner' }, text: '回复' })
  }
})

test('没有个人对话时，Agent 的急事群里收到了就不再说，发群失败才由助理补告', async (t) => {
  const f = fixture(t, '11:00')
  await f.tick()
  const inbox = () => f.state().runs.filter((r) => r.trigger === 'inbox').length
  const post = (id, feishu) => f.notice(id, { source: 'agent:mac/dsh', title: id, channels: { feishu, inbox: 'delivered' } })
  post('told', 'sent')
  post('sending', 'unknown')
  await f.tick()
  assert.equal(inbox(), 0)
  post('missed', 'failed')
  await f.tick()
  assert.equal(inbox(), 1)
  const { input } = f.a.history().turns.at(-1)
  assert.match(input, /missed/)
  assert.doesNotMatch(input, /told|sending/)
  f.clock.now = time('14:00')
  await f.tick()
  assert.match(f.a.history().turns.at(-1).input, /紧急\] told/)
})
