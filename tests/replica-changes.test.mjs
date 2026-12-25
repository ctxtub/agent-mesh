// provenance: synthetic stores, records, credentials and RPC calls only.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { OBSERVE_BYTE_BUDGET } from '@agent-mesh/host/paging'
import { Store, USER_VERSION } from '@agent-mesh/store'
import { sweepDelegations } from '../packages/collab/delegation/lib/io/retention.js'
import { BRIDGE_TOKEN, node, rpc, tmpRoot } from './helpers.mjs'

const makeTask = (id, text = 'synthetic', timestamp = '2026-11-20T00:00:00.000Z') => ({
  id,
  contextId: `context-${id}`,
  history: [{ role: 'user', parts: [{ text }] }],
  status: { state: 'completed', timestamp },
})

const createTask = (store, id, text) => store.createTask({ task: makeTask(id, text), agent: 'one', owner: 'peer', binding: `binding-${id}` })

test('replica change triggers advance one row per record and ignore untracked buckets', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let notifications = 0
  const unsubscribe = store.onChange(() => notifications++)
  assert.equal(store.changeSeq(), 0)
  assert.deepEqual(store.changesAfter(0, 500), [])

  createTask(store, 'task-a', 'before')
  const inserted = store.changesAfter(0, 500)[0]
  assert.equal(inserted.kind, 'task')
  assert.equal(inserted.key, 'task-a')
  assert.equal(inserted.row.binding, 'binding-task-a')
  assert.equal(inserted.row.value.history[0].parts[0].text, 'before')

  const updatedTask = makeTask('task-a', 'after', '2026-11-20T00:00:01.000Z')
  store.saveTask(updatedTask)
  const updated = store.changesAfter(0, 500)[0]
  assert.ok(updated.seq > inserted.seq)
  assert.equal(store.changesAfter(0, 500).filter((row) => row.kind === 'task').length, 1)
  assert.equal(updated.row.value.history[0].parts[0].text, 'after')

  store.put('delegations', 'delegation-a', { id: 'delegation-a', version: 1 })
  const delegationInsert = store.changeSeq()
  store.put('delegations', 'delegation-a', { id: 'delegation-a', version: 2 })
  const delegationUpdate = store.changesAfter(0, 500).find((row) => row.kind === 'kv:delegations')
  assert.ok(delegationUpdate.seq > delegationInsert)
  assert.equal(delegationUpdate.row.version, 2)
  assert.equal(store.changesAfter(0, 500).filter((row) => row.kind === 'kv:delegations').length, 1)

  store.put('dispatch', 'dispatch-a', { id: 'dispatch-a', at: 1 })
  const beforeUntracked = store.changeSeq()
  store.put('attempts', 'attempt-a', { id: 'attempt-a' })
  assert.equal(store.changeSeq(), beforeUntracked)
  store.del('dispatch', 'dispatch-a')
  const tombstone = store.changesAfter(beforeUntracked, 500).find((row) => row.kind === 'kv:dispatch')
  assert.equal(tombstone.key, 'dispatch-a')
  assert.equal(tombstone.row, null)

  store.db.prepare('DELETE FROM tasks WHERE id=?').run('task-a')
  assert.equal(store.changesAfter(0, 500).find((row) => row.kind === 'task').row, null)
  assert.equal(notifications, 7)
  unsubscribe()
  store.put('attempts', 'attempt-b', { id: 'attempt-b' })
  assert.equal(notifications, 7)

  const plan = store.db.prepare('EXPLAIN QUERY PLAN SELECT seq,kind,key FROM changes WHERE seq>? ORDER BY seq LIMIT ?').all(0, 500)
  t.diagnostic(`changesAfter EXPLAIN QUERY PLAN: ${plan.map((row) => row.detail).join('; ')}`)
  assert.ok(
    plan.some((row) => /SEARCH changes USING INTEGER PRIMARY KEY/.test(row.detail)),
    JSON.stringify(plan),
  )
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, USER_VERSION)
  assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'changes_%'").get().n, 11)
})

test('远程执行记录和技能审计的增删改都留下最新变更，写审计会唤醒等待的一方', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const last = () => store.changesAfter(0, 500).at(-1)
  store.put('shell-records', '1', { n: 1 })
  store.put('shell-live', 'current', { sessions: [] })
  store.put('shell-records', '1', { n: 1001 })
  assert.deepEqual([last().kind, last().key, last().row], ['kv:shell-records', '1', { n: 1001 }])
  assert.equal(store.changesAfter(0, 500).length, 2, '同一个键只留最新一条')

  let woken = 0
  store.onChange(() => woken++)
  const seq = store.audit('skill_audit', 'node:skl_a', 'create', { title: '第一版' })
  assert.equal(woken, 1)
  assert.deepEqual([last().kind, last().key], ['skill_audit', String(seq)])
  assert.deepEqual([last().row.ref, last().row.op, JSON.parse(last().row.value)], ['node:skl_a', 'create', { title: '第一版' }])
  store.db.prepare('DELETE FROM skill_audit WHERE seq=?').run(seq)
  assert.deepEqual([last().key, last().row], [String(seq), null])
})

test('打开没有登记过技能审计变更的库时补上已有的，只补一次', (t) => {
  const path = join(tmpRoot(), 'mesh.sqlite')
  let store = new Store(path)
  for (const title of ['甲', '乙']) store.audit('skill_audit', 'node:skl_a', 'overwrite', { title })
  store.db.exec("DELETE FROM changes WHERE kind='skill_audit'")
  store.close()
  store = new Store(path)
  assert.deepEqual(
    store.changesAfter(0, 500).map(({ kind, key }) => [kind, key]),
    [
      ['skill_audit', '1'],
      ['skill_audit', '2'],
    ],
  )
  const seq = store.changeSeq()
  store.close()
  store = new Store(path)
  t.after(() => store.close())
  assert.equal(store.changeSeq(), seq)
})

test('delegation retention pruning leaves a replica tombstone and daemon creates a stable epoch', async (t) => {
  const mesh = await node(t)
  const epoch = mesh.store.get('system', 'replica-epoch')
  assert.equal(typeof epoch, 'string')
  assert.ok(epoch.length >= 32)
  const after = mesh.store.changeSeq()
  mesh.store.put('delegations', 'expired', { id: 'expired', phase: 'settled', created: 0, lastActivityAt: 0 })
  assert.equal(sweepDelegations(mesh.store, { now: Date.now(), limit: 500 }).delegations, 1)
  const change = mesh.store.changesAfter(after, 500).find((row) => row.kind === 'kv:delegations' && row.key === 'expired')
  assert.equal(change.row, null)
  await assert.rejects(
    () => mesh.host.nodeRpc('unknown', 'mesh.replica.changes', {}),
    (error) => error.code === -32004 && error.message === 'Authentication required',
  )
})

function secondary(t) {
  return node(t, {
    config: {
      topology: { primary: 'peer-node' },
      peers: {
        peer: { alias: 'peer-node', baseUrl: 'http://127.0.0.1:9', secretEnv: 'TEST_TOKEN', inboundSecretEnv: 'TEST_TOKEN' },
        edge: { alias: 'another-edge', inboundSecretEnv: 'BRIDGE_TOKEN' },
      },
    },
  })
}

test('replica changes accepts only the configured primary peer on a secondary', async (t) => {
  const source = await secondary(t)
  assert.equal((await rpc(source, null, 'mesh.replica.changes')).data.result.epoch, source.store.get('system', 'replica-epoch'))
  const primary = await node(t, { config: { topology: { primary: 'test' } } })
  const standalone = await node(t)
  for (const [mesh, token] of [
    [source, BRIDGE_TOKEN],
    [primary, undefined],
    [standalone, undefined],
  ]) {
    const response = await rpc(mesh, null, 'mesh.replica.changes', {}, token)
    assert.equal(response.status, 200)
    assert.equal(response.data.error.code, -32004)
  }
})

test('mesh.replica.changes validates input and returns incremental rows, limits, tombstones and epoch resets', async (t) => {
  const mesh = await secondary(t)
  const call = (params = {}, owner = 'peer') => mesh.host.nodeRpc(owner, 'mesh.replica.changes', params)
  const epoch = mesh.store.get('system', 'replica-epoch')
  const empty = await call()
  assert.deepEqual(empty, { epoch, seq: 0, changes: [], more: false })
  for (const params of [{ after: -1 }, { after: 1.5 }, { limit: 0 }, { limit: 501 }, { waitMs: -1 }, { waitMs: 25001 }, { epoch: 1 }]) {
    await assert.rejects(
      () => call(params),
      (error) => error.code === -32602,
    )
  }

  for (const id of ['task-a', 'task-b', 'task-c']) createTask(mesh.store, id)
  const first = await call({ limit: 2 })
  assert.equal(first.changes.length, 2)
  assert.equal(first.more, true)
  assert.equal(first.seq, 3)
  assert.deepEqual(
    first.changes.map((row) => row.key),
    ['task-a', 'task-b'],
  )
  const second = await call({ after: first.changes.at(-1).seq, limit: 2, epoch })
  assert.equal(second.more, false)
  assert.equal(second.reset, undefined)
  assert.deepEqual(
    second.changes.map((row) => row.key),
    ['task-c'],
  )
  mesh.store.db.prepare('DELETE FROM tasks WHERE id=?').run('task-c')
  const deleted = await call({ after: second.changes[0].seq })
  assert.equal(deleted.changes.length, 1)
  assert.equal(deleted.changes[0].key, 'task-c')
  assert.equal(deleted.changes[0].row, null)

  const reset = await call({ after: 999, epoch: 'different-epoch', waitMs: 25000 })
  assert.deepEqual(reset, { epoch, reset: true, seq: 0, changes: [], more: true })
  const http = await rpc(mesh, null, 'mesh.replica.changes', { after: deleted.seq })
  assert.equal(http.status, 200)
  assert.equal(http.data.result.epoch, epoch)
  assert.equal((await rpc(mesh, null, 'mesh.replica.changes', {}, 'wrong')).status, 401)
})

test('mesh.replica.changes reuses the observe byte budget and keeps at least one row', async (t) => {
  const mesh = await secondary(t)
  const text = 'x'.repeat(900 * 1024)
  createTask(mesh.store, 'large-a', text)
  createTask(mesh.store, 'large-b', text)
  const first = await mesh.host.nodeRpc('peer', 'mesh.replica.changes', { limit: 500 })
  assert.equal(first.changes.length, 1)
  assert.equal(first.changes[0].key, 'large-a')
  assert.equal(first.more, true)
  assert.ok(Buffer.byteLength(JSON.stringify(first.changes)) <= OBSERVE_BYTE_BUDGET + Buffer.byteLength(JSON.stringify(first.changes[0])))
  const second = await mesh.host.nodeRpc('peer', 'mesh.replica.changes', { after: first.changes[0].seq })
  assert.equal(second.changes.length, 1)
  assert.equal(second.changes[0].key, 'large-b')
  assert.equal(second.more, false)
})

test('mesh.replica.changes long polling wakes on writes, times out empty and aborts with daemon stop', async (t) => {
  const mesh = await secondary(t)
  const started = Date.now()
  const pending = mesh.host.nodeRpc('peer', 'mesh.replica.changes', { after: 0, waitMs: 5000 })
  const writeTimer = setTimeout(() => createTask(mesh.store, 'wake-up'), 50)
  const woken = await pending
  clearTimeout(writeTimer)
  assert.ok(Date.now() - started < 1000)
  assert.equal(woken.changes[0].key, 'wake-up')

  const timeoutStarted = Date.now()
  const timedOut = await mesh.host.nodeRpc('peer', 'mesh.replica.changes', { after: woken.seq, waitMs: 40 })
  assert.ok(Date.now() - timeoutStarted >= 20)
  assert.deepEqual(timedOut.changes, [])
  assert.equal(timedOut.more, false)

  const stopping = mesh.host.nodeRpc('peer', 'mesh.replica.changes', { after: woken.seq, waitMs: 25000 })
  const rejected = assert.rejects(stopping, (reason) => reason === mesh.host.signal.reason)
  await mesh.close()
  await rejected
})
