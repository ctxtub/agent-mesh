import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { Store } from '@agent-mesh/store'
import { RETENTION_MS } from '@agent-mesh/store/retention'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { Inbox } from '../packages/collab/delegation/lib/inbox.js'
import { sweepDelegations } from '../packages/collab/delegation/lib/io/retention.js'
import { dispatchRecords } from '../packages/collab/dispatch/lib/records.js'

// provenance: synthetic；所有数据只在内存库中生成。
function setup(t) {
  const store = new Store(':memory:')
  const config = { nodeId: 'local' }
  const d = new Delegations({ store, safe: String, config, node: new NodeInfo(config) })
  t.after(async () => {
    d.watchers.clear()
    await d.close()
    store.close()
  })
  return { store, d }
}
const sweep = (store, now) => sweepDelegations(store, { now, limit: 500 })

test('inPhase matches all plus filter in SQLite key order, including multiple phases and Unicode', (t) => {
  const { store } = setup(t)
  for (const [key, phase] of [
    ['z', 'settled'],
    ['a', 'watching'],
    ['Z', 'auth-paused'],
    ['ä', 'watching'],
    ['\u{10000}', 'watching'],
    ['\ue000', 'auth-paused'],
  ]) {
    store.put('delegations', key, { id: key, key: 'stored-key', phase, payload: { text: 'synthetic' } })
  }
  store.put('delegations', 'missing-phase', { id: 'missing-phase' })
  for (const phases of [[], ['watching'], ['auth-paused', 'watching'], ['watching', 'watching'], ['absent']]) {
    assert.deepEqual(
      store.inPhase('delegations', phases),
      store.all('delegations').filter((r) => phases.includes(r.phase)),
    )
    assert.deepEqual(store.inPhase('missing-bucket', phases), [])
  }
  for (const phases of [['watching'], ['watching', 'auth-paused']]) {
    const sql = `SELECT key,value FROM kv WHERE bucket=? AND json_extract(value,'$.phase') IN (${phases.map(() => '?').join(',')})`
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('delegations', ...phases)
    assert.match(plan.map((r) => r.detail).join('\n'), /USING INDEX kv_phase/)
  }
})

test('tick with only settled history never calls all or parses a record', (t) => {
  const { store, d } = setup(t)
  for (let i = 0; i < 500; i++) store.put('delegations', String(i), { id: String(i), phase: 'settled', payload: 'x'.repeat(5400) })
  t.mock.method(store, 'all', () => {
    assert.fail('settled tick must not read a bucket')
  })
  const parse = t.mock.method(JSON, 'parse')
  d.tick()
  assert.equal(parse.mock.callCount(), 0)
})

test('tick reads callbacks once, preserving candidate order, watcher guards and backoff', async (t) => {
  const { store, d } = setup(t)
  const now = Date.now()
  for (const [id, extra] of [
    ['a', {}],
    ['b', { phase: 'auth-paused' }],
    ['c', {}],
    ['d', {}],
    ['e', { observationFailures: 2, lastErrorAt: now }],
    ['f', { notify: false }],
    ['g', { remoteTaskId: null }],
    ['h', { phase: 'input-paused' }],
  ])
    store.put('delegations', id, { id, phase: 'watching', notify: true, remoteTaskId: id, ...extra })
  store.put('callbacks', 'cb', { delegationId: 'c', enabled: true, registered: true })
  d.watchers.set('d', true)
  const calls = []
  t.mock.method(d, 'pollOne', async (id) => {
    calls.push(id)
  })
  const all = t.mock.method(store, 'all')
  d.tick()
  await new Promise(setImmediate)
  assert.deepEqual(calls, ['a', 'b'])
  assert.deepEqual(
    all.mock.calls.map((c) => c.arguments),
    [['callbacks']],
  )
  d.watchers.delete('d')
})

test('sweep boundary, activity fallback, phases and linked callbacks', (t) => {
  const { store } = setup(t)
  const now = 2 * RETENTION_MS
  const cutoff = now - RETENTION_MS
  const records = {
    expired: { phase: 'settled', lastActivityAt: cutoff - 1 },
    error: { phase: 'error', lastActivityAt: cutoff - 1 },
    uncertain: { phase: 'uncertain', lastActivityAt: cutoff - 1 },
    boundary: { phase: 'settled', lastActivityAt: cutoff },
    created: { phase: 'settled', created: cutoff - 1 },
    zero: { phase: 'settled', lastActivityAt: 0, created: now },
    missing: { phase: 'settled' },
    recent: { phase: 'settled', lastActivityAt: now, created: cutoff - 1 },
    recentInput: { phase: 'input-paused', created: cutoff + 1 },
    active: { phase: 'watching', lastActivityAt: cutoff - 1 },
    watching: { phase: 'watching', created: 0 },
    dispatching: { phase: 'dispatching', created: 0 },
    input: { phase: 'input-paused', created: 0 },
    auth: { phase: 'auth-paused', created: 0 },
  }
  for (const [id, record] of Object.entries(records)) {
    store.put('delegations', id, { id, ...record })
    store.put('callbacks', `callback-${id}`, { delegationId: id, enabled: false })
  }
  store.put('callbacks', 'unrelated', { delegationId: 'other' })
  const removed = ['created', 'error', 'expired', 'uncertain', 'zero', 'watching', 'input', 'dispatching', 'auth', 'active']
  const first = sweep(store, now)
  assert.deepEqual([first.delegations, first.callbacks], [removed.length, removed.length])
  assert.deepEqual(
    store.all('delegations').map((r) => r.id),
    Object.keys(records)
      .filter((id) => !removed.includes(id))
      .sort(),
  )
  for (const id of Object.keys(records)) assert.equal(Boolean(store.get('callbacks', `callback-${id}`)), !removed.includes(id))
  assert.ok(store.get('callbacks', 'unrelated'))
  assert.equal(sweep(store, now).delegations, 0)
})

test('sweep rolls back delegations and callbacks together on failure', (t) => {
  const { store } = setup(t)
  store.put('delegations', 'old', { id: 'old', phase: 'settled', created: 0 })
  store.put('callbacks', 'cb', { delegationId: 'old' })
  store.db.exec(`CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON kv WHEN OLD.bucket='delegations'
    BEGIN SELECT RAISE(ABORT,'synthetic delete failure'); END`)
  assert.throws(() => sweep(store, RETENTION_MS + 1), /synthetic delete failure/)
  assert.ok(store.get('delegations', 'old'))
  assert.ok(store.get('callbacks', 'cb'))
})

test('swept delegation leaves receipts and console dispatch reads usable', (t) => {
  const { store, d } = setup(t)
  const inbox = new Inbox(store)
  const scope = { id: 'caller' }
  const record = { id: 'old', scope: scope.id, phase: 'error', created: 0, error: 'synthetic failure', label: 'local/target' }
  store.put('delegations', record.id, record)
  inbox.deliverDispatch(record, 'failed')
  store.put('dispatch', 'decision', { id: 'decision', at: Date.now(), delegationId: record.id })
  const before = store.all('inbox')
  assert.equal(before.length, 1)
  assert.equal(sweep(store, RETENTION_MS + 1).delegations, 1)
  assert.deepEqual(store.all('inbox'), before)
  assert.throws(() => inbox.ack({ id: 'other' }, before[0].id), { code: -32001 })
  const source = { store, node: { nodeId: 'synthetic', alias: 'synthetic' } }
  for (const params of [{}, { q: 'decision' }]) {
    const result = dispatchRecords(source, params, {
      delegation: (id) => store.get('delegations', id),
      disposition: (record) => d.envelope(record).disposition,
    })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].delegation, null)
  }
  assert.equal(inbox.ack(scope, before[0].id).status, 'acknowledged')
})

for (const operation of ['observe', 'get', 'cancel'])
  test(`${operation} tolerates sweeping while RPC is pending without resurrecting the record`, async (t) => {
    const { store, d } = setup(t)
    const task = { id: 'remote', status: { state: 'TASK_STATE_COMPLETED' } }
    store.put('delegations', 'old', { id: 'old', scope: 'caller', phase: 'settled', created: 0, remoteTaskId: task.id, task })
    let release
    d.rpc = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const promise = operation === 'observe' ? d.observe('old') : d[operation]({ id: 'caller' }, 'old')
    await new Promise(setImmediate)
    assert.equal(sweep(store, RETENTION_MS + 1).delegations, 1)
    release(task)
    await promise
    assert.equal(store.get('delegations', 'old'), undefined)
    assert.deepEqual(store.all('inbox'), [])
  })
