import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { connect } from '@agent-mesh/infra/ipc'
import { S } from '@agent-mesh/kernel/a2a'
import { cliMain, node, operator } from './helpers.mjs'

// 以当前时间为基准：太旧的委派会被启动时的过期清理删掉。
const BASE = Date.now()
const scope = { id: 'fixture-caller', agentId: 'one' }

function record(id, options = {}) {
  return {
    id,
    scope: scope.id,
    phase: 'settled',
    created: BASE,
    remoteTaskId: 'remote-' + id,
    task: { id: 'remote-' + id, contextId: 'fixture-context', status: { state: S.COMPLETED } },
    target: { nodeId: 'node-test', agentId: 'two' },
    deliveryMode: 'manual-inbox',
    ...options,
  }
}

function put(mesh, row) {
  mesh.store.put('delegations', row.id, row)
}

function refs(result) {
  return result.items.map((item) => item.delegationRef)
}

test('task.list defaults to 20 and traverses stable descending pages', async (t) => {
  const mesh = await node(t)
  for (let index = 0; index < 117; index++) {
    const id = String(index).padStart(3, '0')
    // Adjacent IDs share an activity timestamp. Older records only have created.
    const timestamp = BASE + 2 + Math.floor(index / 2)
    put(mesh, record(id, index % 2 ? { lastActivityAt: timestamp } : { created: timestamp }))
  }
  const list = (args) => mesh.host.command(scope, 'task.list', args)
  assert.equal((await list({})).items.length, 20)
  const first = await list({ limit: 50 })
  assert.equal(first.items.length, 50)
  assert.equal(first.total, 117)
  assert.equal(first.nextCursor, 50)
  assert.equal(first.hasMore, true)
  const second = await list({ limit: 50, cursor: first.nextCursor })
  assert.equal(second.nextCursor, 100)
  const last = await list({ limit: 50, cursor: second.nextCursor })
  assert.equal(last.items.length, 17)
  assert.equal(last.hasMore, false)
  assert.equal(Object.hasOwn(last, 'nextCursor'), false)
  assert.deepEqual(
    [...refs(first), ...refs(second), ...refs(last)],
    Array.from({ length: 117 }, (_, index) => 'delegation:' + String(116 - index).padStart(3, '0')),
  )
  assert.deepEqual(await list({ cursor: Number.MAX_SAFE_INTEGER }), { items: [], total: 117, hasMore: false })
})

test('task.list filters all dispositions and validates pagination parameters', async (t) => {
  const mesh = await node(t)
  const rows = [
    ['pending', 'dispatching', S.WORKING],
    ['completed', 'settled', S.COMPLETED],
    ['failed', 'settled', S.FAILED],
    ['canceled', 'settled', S.CANCELED],
    ['uncertain', 'settled', S.WORKING, { executionObservation: 'uncertain' }],
    ['input-required', 'input-paused', S.INPUT_REQUIRED],
    ['auth-required', 'auth-paused', S.AUTH_REQUIRED],
  ]
  for (const [id, phase, state, metadata] of rows) {
    const row = record(id, { phase })
    row.task.status.state = state
    row.task.metadata = metadata
    put(mesh, row)
  }
  const list = (args) => mesh.host.command(scope, 'task.list', args)
  for (const [state] of rows) {
    const page = await list({ state })
    assert.equal(page.total, 1)
    assert.equal(page.items[0].disposition, state)
    assert.deepEqual(refs(page), ['delegation:' + state])
  }
  for (const args of [
    { state: 'working' },
    { state: null },
    { state: 'x'.repeat(33) },
    { limit: 0 },
    { limit: 201 },
    { limit: '50' },
    { limit: 1.5 },
    { cursor: -1 },
    { cursor: '0' },
    { cursor: 0.5 },
    { cursor: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(list(args), { code: -32602 })
  }
  await assert.rejects(list({ state: 'working' }), { message: 'Invalid task state' })
})

test('task.list totals and cursor are scoped to the caller unless operator', async (t) => {
  const mesh = await node(t)
  put(mesh, record('own-old', { phase: 'working' }))
  put(mesh, record('other', { scope: 'other-caller', phase: 'working', created: BASE + 3 }))
  put(mesh, record('own-new', { phase: 'working', created: BASE + 2 }))
  put(mesh, record('own-completed'))
  const list = (as, options = {}) => mesh.host.command(as, 'task.list', { state: 'pending', ...options })
  const first = await list(scope, { limit: 1 })
  assert.equal(first.total, 2)
  assert.deepEqual(refs(first), ['delegation:own-new'])
  const last = await list(scope, { cursor: first.nextCursor })
  assert.deepEqual(refs(last), ['delegation:own-old'])
  assert.equal(last.hasMore, false)
  const all = await list(operator)
  assert.equal(all.total, 3)
  assert.deepEqual(refs(all), ['delegation:other', 'delegation:own-new', 'delegation:own-old'])
})

test('task.list summarizes message shapes and reply and preserves compact task.get behavior', async (t) => {
  const mesh = await node(t)
  const text = '你好'.repeat(11000)
  const row = record('summary', {
    source: { nodeId: 'node-test', agentId: 'one' },
    conversation: 'fixture-conversation',
    schedulerDecision: { id: 'fixture-decision' },
  })
  row.task.status.message = { parts: [{ text }] }
  row.task.artifacts = [{ name: 'reply', parts: [{ text }] }]
  row.task.history = [{ role: 'ROLE_AGENT', parts: [{ text: 'old reply' }] }]
  row.task.metadata = { failureCode: 'fixture-code', mesh: { source: row.source } }
  for (const message of [text, { text }, { parts: [{ text: text.slice(0, 200) }, { text }], role: 'ROLE_AGENT' }, null]) {
    put(mesh, { ...row, message })
    const {
      items: [item],
    } = await mesh.host.command(scope, 'task.list')
    const textExpected = message?.parts ? message.parts.map((part) => part.text).join('\n') : text
    assert.deepEqual(item.message, message === null ? null : { text: textExpected.slice(0, 500), truncated: true })
    assert.deepEqual(item.task.status.message, { text: text.slice(0, 500), truncated: true })
    assert.deepEqual(item.task.reply, { text: text.slice(0, 500), truncated: true })
    assert.equal(Object.hasOwn(item.task, 'history'), false)
    assert.equal(Object.hasOwn(item.task, 'artifacts'), false)
    assert.deepEqual(item.task.metadata, row.task.metadata)
    assert.deepEqual(item.source, row.source)
    assert.deepEqual(item.target, row.target)
    assert.deepEqual(item.schedulerDecision, row.schedulerDecision)
    assert.equal(item.conversation, row.conversation)
    assert.equal(item.taskRef, 'task:summary')
  }
  const details = await mesh.host.command(scope, 'task.get', { ref: 'task:summary', refresh: false, compact: true })
  assert.equal(details.task.status.message.text, text.slice(0, 2000) + '…')
  assert.equal(details.task.reply.text, text.slice(0, 20000) + '…')
  const precomputed = record('precomputed')
  precomputed.task.reply = { text: 'saved reply', truncated: true }
  put(mesh, precomputed)
  const { items } = await mesh.host.command(scope, 'task.list')
  assert.deepEqual(items.find((item) => item.taskRef === 'task:precomputed').task.reply, precomputed.task.reply)
})

test('task.list over real IPC cuts the page by UTF-8 bytes and makes progress with an oversized first row', async (t) => {
  const mesh = await node(t)
  const peer = await connect(mesh.socket, { role: 'operator', token: mesh.adminToken })
  t.after(() => peer.close())
  const list = (cursor) => peer.request('command', { method: 'task.list', args: { limit: 200, cursor } })
  const rows = Array.from({ length: 6 }, (_, index) => {
    const row = record('large-' + index, { created: BASE + index })
    row.task.history = [{ role: 'ROLE_AGENT', parts: [{ text: '旧'.repeat(120_000) }] }]
    row.task.metadata = { hostError: '错'.repeat(index === 0 ? 550_000 : 240_000) }
    return row
  })
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > 4 * 1024 * 1024)
  for (const row of rows) put(mesh, row)
  const seen = []
  const counts = []
  let cursor = 0
  do {
    const page = await list(cursor)
    assert.equal(page.total, rows.length)
    assert.equal(page.truncated, true)
    counts.push(page.items.length)
    seen.push(...refs(page))
    if (page.hasMore) {
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1_500_000)
      assert.equal(page.nextCursor, cursor + page.items.length)
    } else {
      assert.ok(Buffer.byteLength(JSON.stringify(page)) > 1_500_000)
    }
    cursor = page.nextCursor
  } while (cursor !== undefined)
  assert.deepEqual(counts, [2, 2, 1, 1])
  assert.deepEqual(
    seen,
    rows.toReversed().map((row) => 'delegation:' + row.id),
  )
})

test('CLI task list forwards limit, cursor and state over IPC (in-process main)', async (t) => {
  const mesh = await node(t)
  put(mesh, record('done', { created: BASE + 5 }))
  for (const id of ['pending-a', 'pending-b', 'pending-c']) put(mesh, record(id, { phase: 'working' }))
  const cli = (...args) => cliMain(['task', 'list', '--socket', mesh.socket, '--admin-file', join(mesh.config.stateDir, 'operator.json'), '--json', ...args])
  const page = JSON.parse((await cli('--limit', '1', '--cursor', '1', '--state', 'pending')).stdout)
  assert.deepEqual(refs(page), ['delegation:pending-b'])
  assert.equal(page.total, 3)
  assert.equal(page.nextCursor, 2)
  assert.equal(JSON.parse((await cli()).stdout).total, 4)
  for (const [key, value] of [
    ['limit', '-1'],
    ['limit', '2.0'],
    ['cursor', '1e2'],
    ['cursor', '9007199254740992'],
  ]) {
    await assert.rejects(cli('--' + key, value), (error) => error.code === -32602 && error.message.includes('non-negative safe integer'))
  }
  await assert.rejects(cli('--state', 'working'), (error) => error.code === -32602 && error.message.includes('Invalid task state'))
})
