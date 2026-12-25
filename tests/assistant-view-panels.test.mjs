// provenance: synthetic — 内存 KV、固定北京时间与假配置，覆盖 assistant.view 五个只读面板。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const bj = (isoLocal) => Date.parse(`${isoLocal}+08:00`)
const iso = (ms) => new Date(ms).toISOString()

function fixture(t, { now = bj('2026-12-19T10:30:00'), assistant = {} } = {}) {
  const store = new Store(':memory:')
  const clock = { now }
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), ...assistant } }, { role: 'primary' }).assistant
  const a = new Assistant({
    ...recordPorts(store),
    stateDir: tmpRoot(),
    config,
    signal: new AbortController().signal,
    now: () => clock.now,
    report: (e) => {
      throw e
    },
    brain: createScriptedBrain(async () => ({ content: '收到', toolCalls: [] })),
    send: async () => ({ delegationRef: 'd', conversation: 'c', disposition: 'pending' }),
    get: async () => ({ disposition: 'pending' }),
    steps: async () => ({ steps: [] }),
    steer: async () => null,
    cancel: async () => null,
    ack: () => {},
    input: async () => ({ delegationRef: 'd', conversation: 'c', disposition: 'pending' }),
    approve: async () => null,
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  return { a, store, clock }
}

test('assistant.view 不带 panel 保持原形状，非法 panel 或 id 报参数错误', async (t) => {
  const { a } = fixture(t)
  await a.ready

  const base = a.view()
  assert.ok(base.conversation && base.board && Array.isArray(base.actions))

  assert.throws(() => a.view({ panel: 'unknown' }), { code: -32602 })
  assert.throws(() => a.view({ id: 'n-1' }), { code: -32602 })
  assert.throws(() => a.view({ panel: 'todos', id: 't-1' }), { code: -32602 })
  assert.throws(() => a.view({ panel: 'inbox', id: '   ' }), { code: -32602 })
})

test('inbox 面板：未建立 inboxSince 为空；未过目在前按 created 倒序分页；按 id 取正文与找不到报错', async (t) => {
  const { a, store, clock } = fixture(t)
  await a.ready

  // 没有巡查状态（inboxSince 未建立）时 items 为空
  assert.deepEqual(a.view({ panel: 'inbox' }), { items: [], page: 1, pages: 0, total: 0, unread: 0 })
  assert.throws(() => a.view({ panel: 'inbox', id: 'missing' }), { code: -32602 })

  const since = clock.now - 3600000
  store.put('assistant-patrol', 'state', { inboxSince: iso(since), runs: [], escalated: {}, reminders: {} })

  // 过早的通知和 not_requested 的通知不进入收件箱
  store.put('automation-notices', 'too-old', {
    id: 'too-old',
    source: '旧来源',
    title: '旧通知',
    urgency: 'normal',
    text: '不应出现',
    format: 'plain',
    channels: { inbox: 'delivered' },
    created: iso(since - 1000),
  })
  store.put('automation-notices', 'no-inbox', {
    id: 'no-inbox',
    source: '仅飞书',
    title: '不进收件箱',
    urgency: 'normal',
    text: '不应出现',
    format: 'plain',
    channels: { inbox: 'not_requested', feishu: 'sent' },
    created: iso(since + 1000),
  })

  // 插入 25 条通知：其中前 10 条已过目（时间更新），后 15 条未过目（时间较早）
  for (let i = 1; i <= 25; i++) {
    const id = `notice-${String(i).padStart(2, '0')}`
    const isSeen = i > 15
    store.put('automation-notices', id, {
      id,
      source: i % 2 === 0 ? '巡检' : '监控',
      title: `标题 ${i}`,
      urgency: i === 15 ? 'urgent' : 'normal',
      text: `正文 #${i}\n第二行`,
      format: i === 15 ? 'markdown' : 'plain',
      channels: { inbox: 'delivered' },
      created: iso(since + i * 60000),
    })
    if (isSeen) {
      store.put('assistant-inbox', id, { seenAt: iso(since + i * 60000 + 5000), seenIn: `run-${i}` })
    }
  }

  const p1 = a.view({ panel: 'inbox', page: 1 })
  assert.equal(p1.page, 1)
  assert.equal(p1.pages, 2)
  assert.equal(p1.unread, 15)
  assert.equal(p1.items.length, 20)
  // 前 15 条都是未过目，且按 created 倒序（15 -> 1）
  assert.deepEqual(
    p1.items.slice(0, 15).map((x) => x.id),
    Array.from({ length: 15 }, (_, k) => `notice-${String(15 - k).padStart(2, '0')}`),
  )
  assert.ok(p1.items.slice(0, 15).every((x) => x.seen === false && x.seenAt === undefined))
  // 后 5 条是已过目中最新的（25 -> 21）
  assert.deepEqual(
    p1.items.slice(15).map((x) => x.id),
    ['notice-25', 'notice-24', 'notice-23', 'notice-22', 'notice-21'],
  )
  assert.ok(p1.items.slice(15).every((x) => x.seen === true && typeof x.seenAt === 'string'))
  // 列表项不含 text 正文
  assert.equal('text' in p1.items[0], false)

  const p2 = a.view({ panel: 'inbox', page: 2 })
  assert.equal(p2.page, 2)
  assert.equal(p2.pages, 2)
  assert.deepEqual(
    p2.items.map((x) => x.id),
    ['notice-20', 'notice-19', 'notice-18', 'notice-17', 'notice-16'],
  )

  // 按 id 取正文
  const unseenDetail = a.view({ panel: 'inbox', id: 'notice-15' })
  assert.equal(unseenDetail.item.id, 'notice-15')
  assert.equal(unseenDetail.item.urgency, 'urgent')
  assert.equal(unseenDetail.item.format, 'markdown')
  assert.equal(unseenDetail.item.text, '正文 #15\n第二行')
  assert.equal(unseenDetail.item.seen, false)
  assert.equal(unseenDetail.item.seenIn, undefined)

  const seenDetail = a.view({ panel: 'inbox', id: 'notice-25' })
  assert.equal(seenDetail.item.seen, true)
  assert.equal(seenDetail.item.seenIn, 'run-25')
  assert.throws(() => a.view({ panel: 'inbox', id: 'too-old' }), { code: -32602 })
})

test('todos 与 notes 面板：进行中/有效与已结束拆分、排序与分页', async (t) => {
  const { a, store, clock } = fixture(t)
  await a.ready

  // 待办：2 条进行中（故意乱序写入）+ 23 条已结束
  store.put('assistant-todos', 't-late', {
    id: 't-late',
    title: '晚提醒',
    detail: '补充说明',
    status: 'open',
    createdIn: 'user',
    urgency: 'normal',
    remindAt: iso(clock.now + 7200000),
    remindCount: 1,
    lastRemindedAt: iso(clock.now - 3600000),
    createdAt: iso(clock.now - 7200000),
    updatedAt: iso(clock.now - 3600000),
  })
  store.put('assistant-todos', 't-early', {
    id: 't-early',
    title: '早提醒',
    status: 'open',
    createdIn: 'user',
    urgency: 'urgent',
    dueAt: iso(clock.now + 3600000),
    remindAt: iso(clock.now + 1800000),
    remindCount: 0,
    createdAt: iso(clock.now - 1000000),
    updatedAt: iso(clock.now - 1000000),
  })
  for (let i = 1; i <= 23; i++) {
    const id = `t-c${String(i).padStart(2, '0')}`
    const status = i % 3 === 0 ? 'expired' : i % 2 === 0 ? 'cancelled' : 'done'
    store.put('assistant-todos', id, {
      id,
      title: `已结束 ${i}`,
      status,
      createdIn: 'user',
      urgency: 'normal',
      remindAt: iso(clock.now - 1000000),
      remindCount: 2,
      closedAt: iso(clock.now - (30 - i) * 60000),
      closeNote: `原因 ${i}`,
      createdAt: iso(clock.now - 86400000),
      updatedAt: iso(clock.now - (30 - i) * 60000),
    })
  }

  const t1 = a.view({ panel: 'todos', page: 1 })
  assert.deepEqual(
    t1.open.map((x) => x.id),
    ['t-early', 't-late'],
  )
  assert.equal(t1.open[0].urgency, 'urgent')
  assert.equal(t1.open[1].detail, '补充说明')
  assert.equal('note' in t1.open[1], false)
  assert.equal(t1.closed.page, 1)
  assert.equal(t1.closed.pages, 2)
  assert.equal(t1.closed.items.length, 20)
  assert.equal(t1.closed.items[0].id, 't-c23')
  assert.equal(t1.closed.items[0].closeNote, '原因 23')

  const t2 = a.view({ panel: 'todos', page: 2 })
  assert.deepEqual(
    t2.closed.items.map((x) => x.id),
    ['t-c03', 't-c02', 't-c01'],
  )

  // 便签：2 条有效 + 22 条已结束（含已删除和已过期）
  store.put('assistant-notes', 'n-perm', {
    id: 'n-perm',
    title: '长期便签',
    detail: '内容 A',
    createdAt: iso(clock.now - 500000),
    updatedAt: iso(clock.now - 200000),
  })
  store.put('assistant-notes', 'n-future', {
    id: 'n-future',
    title: '未过期便签',
    expiresAt: iso(clock.now + 86400000),
    createdAt: iso(clock.now - 400000),
    updatedAt: iso(clock.now - 100000),
  })
  for (let i = 1; i <= 22; i++) {
    const id = `n-e${String(i).padStart(2, '0')}`
    const endedAt = iso(clock.now - (30 - i) * 60000)
    if (i % 2 === 0) {
      store.put('assistant-notes', id, {
        id,
        title: `已删 ${i}`,
        status: 'removed',
        removedAt: endedAt,
        createdAt: iso(clock.now - 86400000),
        updatedAt: endedAt,
      })
    } else {
      store.put('assistant-notes', id, {
        id,
        title: `过期 ${i}`,
        expiresAt: endedAt,
        createdAt: iso(clock.now - 86400000),
        updatedAt: iso(clock.now - 86400000),
      })
    }
  }

  const n1 = a.view({ panel: 'notes', page: 1 })
  assert.deepEqual(
    n1.active.map((x) => x.id),
    ['n-future', 'n-perm'],
  )
  assert.equal(n1.ended.page, 1)
  assert.equal(n1.ended.pages, 2)
  assert.equal(n1.ended.items.length, 20)
  assert.equal(n1.ended.items[0].id, 'n-e22')
  assert.equal(n1.ended.items[0].status, 'removed')

  const n2 = a.view({ panel: 'notes', page: 2 })
  assert.deepEqual(
    n2.ended.items.map((x) => x.id),
    ['n-e02', 'n-e01'],
  )
  assert.equal(n2.ended.items[1].status, undefined)
})

test('patrol 面板：next 时点、last 最近有条目巡查、recent 24 小时窗口与 text 规则', async (t) => {
  const now = bj('2026-12-19T10:30:00')
  const { a, store } = fixture(t, { now })
  await a.ready

  // 无运行记录时 last 为 null，next 为当天 14:00
  const empty = a.view({ panel: 'patrol' })
  assert.equal(empty.enabled, true)
  assert.deepEqual(empty.times, ['09:00', '14:00', '19:00', '23:00'])
  assert.equal(empty.quietHours, '23:00-09:00')
  assert.equal(empty.timeZone, 'Asia/Shanghai')
  assert.equal(empty.next, '14:00')
  assert.equal(empty.last, null)
  assert.deepEqual(empty.recent, [])

  store.put('assistant-patrol', 'state', {
    inboxSince: iso(now - 48 * 3600000),
    escalated: {},
    reminders: {},
    runs: [
      // 超过 24 小时，不应进 recent，但仍可参与 last（如果有更新的则会覆盖）
      { at: iso(now - 25 * 3600000), trigger: 'slot', items: 1, said: '很久以前的话' },
      // 24 小时内：说了话
      { at: iso(now - 5 * 3600000), trigger: 'due', items: 1, said: '提醒交报告' },
      // 24 小时内：静默
      { at: iso(now - 3 * 3600000), trigger: 'inbox', items: 2, quiet: true, reason: '只是例行无变化' },
      // 24 小时内：空巡查
      { at: iso(now - 2 * 3600000), trigger: 'slot', items: 0 },
      // 24 小时内：失败
      { at: iso(now - 1 * 3600000), trigger: 'due', items: 1, runId: 'r-fail', ended: 'failed' },
      // 24 小时内：未完成（作废/进行中）
      { at: iso(now - 1800000), trigger: 'slot', items: 1, runId: 'r-inflight' },
    ],
  })

  const p = a.view({ panel: 'patrol' })
  // last 应取最近一次已完成且有条目的静默巡查
  assert.deepEqual(p.last, { at: iso(now - 3 * 3600000), quiet: true, reason: '只是例行无变化' })
  // recent 只含最近 24 小时，按倒序排列
  assert.equal(p.recent.length, 5)
  assert.deepEqual(
    p.recent.map((r) => ({ trigger: r.trigger, items: r.items, text: r.text })),
    [
      { trigger: 'slot', items: 1, text: '未完成' },
      { trigger: 'due', items: 1, text: '未完成' },
      { trigger: 'slot', items: 0, text: '无事' },
      { trigger: 'inbox', items: 2, text: '静默：只是例行无变化' },
      { trigger: 'due', items: 1, text: '提醒交报告' },
    ],
  )

  // 关闭巡查时 next 为 null
  const off = fixture(t, { now, assistant: { patrol: { enabled: false } } })
  await off.a.ready
  const offView = off.a.view({ panel: 'patrol' })
  assert.equal(offView.enabled, false)
  assert.equal(offView.next, null)
})

test('settings 面板：tools.origins 与记忆设定，不再含决策器', async (t) => {
  const { a } = fixture(t, {
    assistant: {
      executor: 'cloud/codex',
      maxRunning: 5,
      stallMinutes: 15,
      memory: { enabled: true, recallBudget: 'mid', mcp: 'hindsight' },
    },
  })
  await a.ready

  const s = await a.view({ panel: 'settings' })
  assert.ok(s.persona.length > 0)
  assert.ok(s.rules.length > 0)
  assert.ok(s.executionRules.includes('执行任务'))
  assert.deepEqual(s.brain, { engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' })
  assert.equal(s.executor, 'cloud/codex')
  assert.equal(s.maxRunning, 5)
  assert.equal(s.stallMinutes, 15)
  assert.deepEqual(s.channels, [])
  assert.deepEqual(s.memory, { enabled: true, recallBudget: 'mid', mcp: 'hindsight' })
  assert.equal('decider' in s, false)
  assert.equal(JSON.stringify(s).includes('decider'), false)

  // 工具来源与分组校验
  const byName = new Map(s.tools.map((tool) => [tool.name, tool]))
  assert.deepEqual(byName.get('work_create')?.origins, ['user', 'patrol', 'schedule'])
  assert.equal(byName.get('work_create')?.group, '派发任务')
  assert.deepEqual(byName.get('agents_list')?.origins, ['user'])
  assert.equal(byName.get('agents_list')?.group, '派发任务')
  assert.equal(byName.get('decision_answer')?.group, '等你决定')
  assert.equal(byName.get('decision_show')?.group, '等你决定')
  assert.ok(s.tools.every((tool) => tool.description))
  assert.deepEqual(byName.get('work_propose')?.origins, ['backflow', 'patrol'])
  assert.deepEqual(byName.get('schedule_create')?.origins, ['user'])
  assert.equal(byName.get('schedule_create')?.group, '定时任务')
  assert.deepEqual(byName.get('schedule_stop')?.origins, ['user'])
  assert.deepEqual(byName.get('todo_add')?.origins, ['user', 'backflow', 'patrol', 'schedule'])
  assert.equal(byName.get('todo_add')?.group, '待办事项')
  assert.equal(byName.get('note_add')?.group, '记事便签')
  assert.equal(byName.get('inbox_list')?.group, '收件箱')
  assert.deepEqual(byName.get('stay_quiet')?.origins, ['backflow', 'patrol', 'schedule'])
  assert.equal(byName.get('stay_quiet')?.group, '其他')

  const def = fixture(t)
  await def.a.ready
  const defSettings = await def.a.view({ panel: 'settings' })
  assert.deepEqual(defSettings.channels, [])
  assert.equal('decider' in defSettings, false)
})
