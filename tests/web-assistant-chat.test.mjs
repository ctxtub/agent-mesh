// provenance: synthetic — 按 assistant.view 契约构造的会话视图，不含真实对话。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admitFiles,
  backgroundText,
  canSend,
  chatRows,
  dayLabel,
  foldTurns,
  MAX_ATTACHMENT_BYTES,
  stoppableTurn,
} from '../apps/web/src/features/assistant/assistant-chat-model.js'

const NOW = new Date(2026, 11, 22, 15, 0).getTime()
const at = (d, h, m) => new Date(2026, 11, d, h, m).getTime()
const user = (id, time, input, reply = '好的', extra = {}) => ({ id, at: time, origin: 'user', input, reply, ...extra })
const shape = (rows) => rows.map((r) => [r.kind, r.text ?? r.label ?? r.card?.title])

test('消息行：日期分隔、用户、助理正文与后台卡依次排列', () => {
  const rows = chatRows({
    now: NOW,
    turns: [
      user('t1', at(21, 9, 0), '查磁盘', '剩 120 GB'),
      { id: 't2', at: at(22, 9, 0), origin: 'patrol', reply: '有一封账单要看', card: { title: '巡查', items: [{ title: '账单', text: '明天到期' }] } },
      { id: 't3', at: at(22, 9, 30), origin: 'patrol', reply: '无', quiet: true, card: { title: '巡查', items: [] } },
    ],
  })
  assert.deepEqual(shape(rows), [
    ['day', '昨天'],
    ['user', '查磁盘'],
    ['reply', '剩 120 GB'],
    ['day', '今天'],
    ['card', '巡查'],
    ['reply', '有一封账单要看'],
    ['card', '巡查'],
  ])
  assert.equal(dayLabel(at(3, 9, 0), NOW), '12 月 3 日')
  assert.equal(dayLabel(new Date(2025, 11, 3).getTime(), NOW), '2025 年 12 月 3 日')
})

test('连续的用户消息收成一组，时间只留在最后一条', () => {
  const rows = chatRows({
    now: NOW,
    active: [
      { id: 'a', at: at(22, 14, 50), input: '第一句', state: 'running', partial: '' },
      { id: 'b', at: at(22, 14, 51), input: '第二句', state: 'queued' },
    ].map((t) => ({ ...t, state: 'queued' })),
  }).filter((r) => r.kind === 'user')
  assert.deepEqual(
    rows.map((r) => [r.tight, r.time]),
    [
      [false, ''],
      [true, '14:51'],
    ],
  )
  const apart = chatRows({
    now: NOW,
    active: [
      { id: 'a', at: at(22, 14, 0), input: '1', state: 'queued' },
      { id: 'b', at: at(22, 14, 20), input: '2', state: 'queued' },
    ],
  }).filter((r) => r.kind === 'user')
  assert.deepEqual(
    apart.map((r) => r.time),
    ['14:00', '14:20'],
  )
})

test('在途轮次：处理中显示逐步回复，排队的可取消，写入历史后不重复', () => {
  const active = [
    { id: 't1', at: NOW, input: '写周报', state: 'running', partial: '本周完成' },
    { id: 't2', at: NOW, input: '再查天气', state: 'queued' },
  ]
  const rows = chatRows({ now: NOW, active, busy: true })
  assert.deepEqual(shape(rows), [
    ['day', '今天'],
    ['user', '写周报'],
    ['reply', '本周完成'],
    ['user', '再查天气'],
  ])
  assert.equal(rows[2].live, true)
  assert.equal(rows[3].queued, true)
  assert.equal(rows[3].note, '排队中')
  const waiting = chatRows({ now: NOW, active: [{ ...active[0], partial: undefined }], busy: true })
  assert.deepEqual(waiting.at(-1), { kind: 'working', key: 'working', text: '正在处理' })
  const both = chatRows({ now: NOW, turns: [user('t1', NOW, '写周报', '完成')], active, busy: true })
  assert.equal(both.filter((r) => r.id === 't1').length, 1)
  // 同一轮的逐步回复与最终回复用同一个键，完成时不会闪一下
  assert.equal(rows[2].key, both.find((r) => r.kind === 'reply').key)
})

test('刚发出的消息立即出现，视图里有了同一编号后让位', () => {
  const pending = [{ key: 'local-1', input: '你好', at: NOW, files: [{ id: 'u1', kind: 'image', name: 'a.png', url: 'blob:1' }] }]
  const sent = chatRows({ now: NOW, pending })
  assert.equal(sent[1].note, '发送中')
  assert.equal(sent[1].files[0].url, 'blob:1')
  const known = chatRows({ now: NOW, pending: [{ ...pending[0], id: 't9' }], active: [{ id: 't9', at: NOW, input: '你好', state: 'queued' }] })
  assert.equal(known.filter((r) => r.kind === 'user').length, 1)
})

test('附件按轮次和编号取，刚传上去的图用本地预览；助理发出的排在回复下面，没有回复也显示', () => {
  const image = (id) => ({ id, kind: 'image', name: 'a.png' })
  const turns = [
    user('t/1', NOW, '', '看到了', { files: [image('f&1'), image('f2')], sent: [image('f3')] }),
    { id: 't2', origin: 'schedule', at: NOW, reply: '', card: { title: '定时任务', items: [] }, sent: [image('f4')] },
  ]
  const rows = chatRows({ now: NOW, turns, previews: new Map([['f2', 'blob:2']]) })
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['day', 'user', 'reply', 'files', 'card', 'files'],
  )
  assert.deepEqual(
    rows[1].files.map((f) => f.url),
    ['/api/assistant/file?turn=t%2F1&file=f%261', 'blob:2'],
  )
  assert.equal(rows[3].files[0].url, '/api/assistant/file?turn=t%2F1&file=f3')
})

test('只有后台轮次时写明在做什么', () => {
  assert.equal(chatRows({ now: NOW, background: '巡查', busy: true }).at(-1).text, '正在巡查')
  assert.equal(chatRows({ now: NOW, busy: true }).at(-1).text, '正在处理')
  assert.equal(backgroundText('通话记录'), '正在整理通话记录')
  assert.deepEqual(chatRows({ now: NOW }), [])
})

test('已停止与失败的轮次有标注，单纯的「已停止。」不重复成一段回复', () => {
  const rows = chatRows({ now: NOW, turns: [user('t1', NOW, '写周报', '已停止。', { stopped: true }), user('t2', NOW, '查天气', '没查到', { failed: true })] })
  assert.deepEqual(shape(rows), [
    ['day', '今天'],
    ['user', '写周报'],
    ['user', '查天气'],
    ['reply', '没查到'],
  ])
  assert.equal(rows[1].note, '已停止')
  assert.equal(rows[2].note, '没有处理成功')
  const partial = chatRows({ now: NOW, turns: [user('t1', NOW, '派活', '已停止。任务已派出，照常进行。', { stopped: true })] })
  assert.equal(partial.at(-1).kind, 'reply')
})

test('历史拼接：最新一页前移时保留已看到的，离开太久则从最新一页重新开始', () => {
  const page = (ids, nextBefore) => ({ turns: ids.map((id) => ({ id })), nextBefore })
  const first = foldTurns(null, page(['t3', 't4'], 't3'))
  const older = { turns: [{ id: 't1' }, { id: 't2' }, ...first.turns], nextBefore: null }
  const next = foldTurns(older, page(['t4', 't5'], 't4'))
  assert.deepEqual(
    next.turns.map((t) => t.id),
    ['t1', 't2', 't3', 't4', 't5'],
  )
  assert.equal(next.nextBefore, null)
  const reset = foldTurns(next, page(['t90', 't91'], 't90'))
  assert.deepEqual(
    reset.turns.map((t) => t.id),
    ['t90', 't91'],
  )
  assert.equal(reset.nextBefore, 't90')
  assert.deepEqual(foldTurns(null, undefined), { turns: [], nextBefore: null })
})

test('停止作用于处理中的轮次，其次最早排队的，已停止的不再列入', () => {
  assert.equal(
    stoppableTurn([
      { id: 'a', state: 'stopped' },
      { id: 'b', state: 'queued' },
      { id: 'c', state: 'running' },
    ]).id,
    'c',
  )
  assert.equal(
    stoppableTurn([
      { id: 'a', state: 'stopped' },
      { id: 'b', state: 'queued' },
    ]).id,
    'b',
  )
  assert.equal(stoppableTurn([{ id: 'a', state: 'stopped' }]), null)
  assert.equal(stoppableTurn(undefined), null)
})

test('附件：数量、大小与空文件限制，未传完不能发送', () => {
  const file = (name, size) => ({ name, size })
  assert.deepEqual(
    admitFiles([file('a', 1), file('b', 1)], 5).accepted.map((f) => f.name),
    ['a'],
  )
  assert.match(admitFiles([file('a', 1), file('b', 1)], 5).reason, /最多 6 个/)
  assert.match(admitFiles([file('大', MAX_ATTACHMENT_BYTES + 1)], 0).reason, /超过 30 MB/)
  assert.match(admitFiles([file('空', 0)], 0).reason, /空文件/)
  assert.equal(canSend('你好', []), true)
  assert.equal(canSend(' ', []), false)
  assert.equal(canSend('', [{ status: 'done' }]), true)
  assert.equal(canSend('你好', [{ status: 'uploading' }]), false)
  assert.equal(canSend('你好', [{ status: 'failed' }]), false)
})

test('有步骤的轮次在回复前多一行处理过程；处理中有步骤时不再另显示「正在处理」', () => {
  const rows = chatRows({ now: NOW, turns: [{ ...user('t1', NOW, '写周报', '完成'), steps: 3 }] })
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['day', 'user', 'process', 'reply'],
  )
  assert.deepEqual([rows[2].id, rows[2].steps, rows[2].live], ['t1', 3, false])
  const active = [{ id: 't2', at: NOW, input: '查一下', state: 'running', steps: 1 }]
  assert.deepEqual(
    chatRows({ now: NOW, active, busy: true }).map((row) => row.kind),
    ['day', 'user', 'process'],
  )
  const card = chatRows({ now: NOW, turns: [{ id: 'b1', origin: 'patrol', at: NOW, reply: '', quiet: true, card: { title: '巡查', items: [] }, steps: 2 }] })
  assert.deepEqual(
    card.map((row) => [row.kind, row.steps]),
    [
      ['day', undefined],
      ['card', 2],
    ],
  )
})
