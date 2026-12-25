import assert from 'node:assert/strict'
import test from 'node:test'
import { budgetMark, OBSERVE_BYTE_BUDGET, pageByBytes, pageByBytesFromEnd } from '@agent-mesh/host/paging'
import { budgetNotice } from '../apps/web/src/lib/byte-budget.js'
import { observeTranscript } from '../packages/collab/tasks/lib/observe.js'
import { hostFixture, node } from './helpers.mjs'

test('byte budget helpers: boundaries, oversized first item and newest tail', () => {
  assert.deepEqual(pageByBytes([]), { items: [], truncated: false })
  assert.deepEqual(pageByBytes(['a'], 3), { items: ['a'], truncated: false })
  assert.deepEqual(pageByBytes(['a', 'b'], 6), { items: ['a', 'b'], truncated: false })
  assert.deepEqual(pageByBytes(['long', 'b'], 1), { items: ['long'], truncated: true })
  assert.deepEqual(pageByBytes(['a', 'b', 'c'], 6), { items: ['a', 'b'], truncated: true })
  const input = ['a', 'b', 'c']
  assert.deepEqual(pageByBytesFromEnd(input, 6), { items: ['b', 'c'], truncated: true })
  assert.deepEqual(input, ['a', 'b', 'c'])
  assert.deepEqual(budgetMark(2), { reason: 'byte-budget', budgetBytes: OBSERVE_BYTE_BUDGET, returned: 2 })
  assert.equal(budgetNotice(2), '超出单页字节预算（1.5 MiB），本页只显示 2 条')
})

test('observe byte budget: real store events/tasks/audit pagination and small shapes', async (t) => {
  const mesh = await node(t)
  const read = (section, params) => mesh.host.observation.local(section, params)
  const text = '合'.repeat(7000)
  const task = { id: 'budget-events', contextId: 'ctx', status: { state: 'completed', timestamp: new Date(0).toISOString() } }
  mesh.store.createTask({ task, agent: 'one', owner: 'peer', binding: 'b' })
  for (let i = 0; i < 200; i++) mesh.store.event(task.id, { text, i })
  const seqs = []
  let cursor = 0
  for (;;) {
    const page = await read('events', { taskId: task.id, cursor })
    if (!page.events.length) break
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= OBSERVE_BYTE_BUDGET + Buffer.byteLength(JSON.stringify(page.events[0])))
    if (page.truncated) assert.deepEqual(page.truncated, budgetMark(page.events.length))
    else assert.equal('truncated' in page, false)
    seqs.push(...page.events.map((e) => e.seq))
    cursor = page.nextCursor
  }
  assert.equal(seqs.length, 200)
  for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1)

  for (let i = 0; i < 100; i++) {
    const value = { ...task, id: `task-${i}`, history: [{ role: 'user', parts: [{ text }] }] }
    mesh.store.createTask({ task: value, agent: 'one', owner: 'peer', binding: 'b' })
    mesh.store.put('delegations', `d-${i}`, { id: `d-${i}`, created: i, phase: 'settled', task: value })
  }
  for (const kind of ['received', 'delegated']) {
    const ids = []
    let offset = 0
    for (;;) {
      const page = await read('tasks', { kind, limit: 200, offset })
      ids.push(...page.items.map((x) => x.id ?? x.delegationRef))
      if (!page.truncated) {
        assert.equal('nextCursor' in page, false)
        break
      }
      assert.deepEqual(page.truncated, budgetMark(page.items.length))
      offset = page.nextCursor
    }
    assert.equal(ids.length, kind === 'received' ? 101 : 100)
    assert.equal(new Set(ids).size, ids.length)
    const small = await read('tasks', { kind, limit: 1 })
    assert.equal('truncated' in small || 'nextCursor' in small, false)
  }
  for (let i = 0; i < 100; i++) mesh.store.audit('skill_audit', 'synthetic', 'put', { text })
  const ids = []
  let before = Number.MAX_SAFE_INTEGER
  for (;;) {
    const page = await read('audit', { domain: 'skill', before, limit: 1000 })
    ids.push(...page.items.map((x) => x.seq))
    if (!page.truncated) {
      assert.equal('nextCursor' in page, false)
      break
    }
    assert.deepEqual(page.truncated, budgetMark(page.items.length))
    before = page.nextCursor
  }
  assert.equal(ids.length, 100)
  assert.equal(new Set(ids).size, 100)
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] < ids[i - 1])
  const small = await read('audit', { domain: 'skill', limit: 1 })
  assert.equal('truncated' in small || 'nextCursor' in small, false)
  const empty = await read('events', { taskId: 'empty' })
  assert.equal('truncated' in empty, false)
})

test('shell budget keeps newest audit in original order and leaves sessions intact', async (t) => {
  const rows = Array.from({ length: 100 }, (_, seq) => ({ seq, text: 'x'.repeat(20000) }))
  const sessions = [{ id: 'synthetic' }]
  const { host, ctx } = await hostFixture(t)
  t.mock.method(ctx.meshShell, 'sessions', () => ({ sessions }))
  t.mock.method(ctx.meshShell.records, 'sync', () => {})
  rows.forEach((event, n) => host.store.put('shell-records', String(n), { n, event }))
  host.store.put('shell-live', 'current', { sessions })
  const page = await host.observation.local('shell', { limit: 100 })
  assert.deepEqual(page.sessions, sessions)
  assert.ok(page.audit.length < rows.length)
  assert.deepEqual(page.auditTruncated, budgetMark(page.audit.length))
  assert.deepEqual(page.audit, rows.slice(-page.audit.length))
  assert.equal('auditTruncated' in (await host.observation.local('shell', { limit: 1 })), false)
})

test('transcript shared budget preserves scannedTo and only adds a mark when truncated', () => {
  const events = Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, text: 'x'.repeat(20000) }))
  const store = { task: () => ({}) }
  const read = (items) => observeTranscript({ transcriptForward: () => ({ events: items, scannedTo: 999 }) }, store, 'synthetic', { taskId: 'synthetic' })
  const page = read(events)
  assert.deepEqual(page.truncated, budgetMark(page.events.length))
  assert.equal(page.scannedTo, page.events.at(-1).seq)
  const small = read(events.slice(0, 1))
  assert.equal(small.scannedTo, 999)
  assert.equal('truncated' in small, false)
})

test('tasks offset boundaries: beyond total yields empty page, invalid offset is -32602', async (t) => {
  const mesh = await node(t)
  const read = (section, params) => mesh.host.observation.local(section, params)
  for (const kind of ['received', 'delegated']) {
    const page = await read('tasks', { kind, offset: 1e6 })
    assert.deepEqual(page.items, [])
    assert.equal('truncated' in page || 'nextCursor' in page, false)
    for (const offset of [-1, 1.5, '3']) {
      await assert.rejects(
        () => Promise.resolve().then(() => read('tasks', { kind, offset })),
        (e) => e.code === -32602,
      )
    }
  }
})
