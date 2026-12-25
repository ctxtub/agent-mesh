// provenance: synthetic；内存库、可计数 rpc 替身与受控 Promise 调度器，不连接真实宿主或网络。
import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { S } from '@agent-mesh/kernel/a2a'
import { digest } from '@agent-mesh/kernel/crypto'
import { MeshError } from '@agent-mesh/kernel/errors'
import { Store } from '@agent-mesh/store'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { sweepDelegations } from '../packages/collab/delegation/lib/io/retention.js'
import { until } from './helpers.mjs'

function setup(t, { scheduler = null } = {}) {
  const store = new Store(':memory:')
  const config = { nodeId: 'local', alias: 'local', agents: { target: {} } }
  const d = new Delegations({ config, node: new NodeInfo(config), store, safe: String, peer: {}, localRpc: () => {} })
  d.setAutoDispatch(scheduler)
  const sent = []
  d.rpc = async (record, method, params) => {
    sent.push({ record, method, params })
    return { task: { id: `native-${sent.length}`, status: { state: S.COMPLETED, timestamp: new Date().toISOString() } } }
  }
  t.after(async () => {
    await d.close()
    store.close()
  })
  return { store, d, sent }
}

const indexEntries = (store) => store.db.prepare("SELECT key FROM kv WHERE bucket='delegation-operations'").all()

test('同键同参串行复用原记录、原 messageId，只提交一次', async (t) => {
  const { store, d, sent } = setup(t)
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const args = { to: 'local/target', text: 'work', waitMs: 0 }
  const first = await d.send(scope, args, { operationKey: 'op-1' })
  const second = await d.send(scope, { ...args }, { operationKey: 'op-1' })
  assert.equal(sent.length, 1)
  assert.equal(store.all('delegations').length, 1)
  assert.equal(second.delegationRef, first.delegationRef)
  const record = store.all('delegations')[0]
  assert.equal(sent[0].params.message.messageId, record.messageId)
})

test('同键同参并发：两个请求都进入调度后才放行，只提交一次且共用 messageId', async (t) => {
  const gate = (() => {
    let release
    const promise = new Promise((resolve) => {
      release = resolve
    })
    return { promise, release }
  })()
  let started = 0
  const scheduler = {
    async dispatch() {
      started++
      await gate.promise
      return { id: `decision-${started}`, target: 'local/target', node: 'local', agent: 'target', model: null, difficulty: 1, reason: 'synthetic' }
    },
  }
  const { store, d, sent } = setup(t, { scheduler })
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const args = { to: 'auto', text: 'work', waitMs: 0 }
  const calls = [d.send(scope, { ...args }, { operationKey: 'op-concurrent' }), d.send(scope, { ...args }, { operationKey: 'op-concurrent' })]
  await until(() => started === 2)
  gate.release()
  const [first, second] = await Promise.all(calls)
  assert.equal(started, 2)
  assert.equal(sent.length, 1)
  assert.equal(store.all('delegations').length, 1)
  assert.equal(second.delegationRef, first.delegationRef)
  const record = store.all('delegations')[0]
  assert.equal(sent[0].params.message.messageId, record.messageId)
  assert.equal(indexEntries(store).length, 1)
})

test('同键异参报冲突且不再次提交', async (t) => {
  const { store, d, sent } = setup(t)
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const first = await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0 }, { operationKey: 'op-conflict' })
  await assert.rejects(
    () => d.send(scope, { to: 'local/target', text: 'different work', waitMs: 0 }, { operationKey: 'op-conflict' }),
    (error) => {
      assert.ok(error instanceof MeshError)
      assert.equal(error.code, -32004)
      assert.equal(error.reason, 'OPERATION_KEY_CONFLICT')
      assert.match(error.message, /参数不一致/)
      return true
    },
  )
  assert.equal(sent.length, 1)
  assert.equal(store.all('delegations').length, 1)
  assert.equal((await d.get(scope, first.delegationRef, false)).delegationRef, first.delegationRef)
})

test('跨作用域同键各自提交、互不影响', async (t) => {
  const { store, d, sent } = setup(t)
  const args = { to: 'local/target', text: 'work', waitMs: 0 }
  const a = await d.send({ id: 'scope-a', deliveryMode: 'manual-inbox' }, { ...args }, { operationKey: 'op-shared' })
  const b = await d.send({ id: 'scope-b', deliveryMode: 'manual-inbox' }, { ...args }, { operationKey: 'op-shared' })
  assert.equal(sent.length, 2)
  assert.equal(store.all('delegations').length, 2)
  assert.notEqual(a.delegationRef, b.delegationRef)
  assert.equal(indexEntries(store).length, 2)
})

test('未传 operationKey 时相同参数两次各自提交', async (t) => {
  const { store, d, sent } = setup(t)
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const first = await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0 })
  const second = await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0 })
  assert.equal(sent.length, 2)
  assert.equal(store.all('delegations').length, 2)
  assert.notEqual(first.delegationRef, second.delegationRef)
  assert.equal(indexEntries(store).length, 0)
})

test('args 内伪造的 operationKey 不生效', async (t) => {
  const { store, d, sent } = setup(t)
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const first = await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0, operationKey: 'op-forged' })
  const second = await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0, operationKey: 'op-forged' })
  assert.equal(sent.length, 2)
  assert.equal(store.all('delegations').length, 2)
  assert.notEqual(first.delegationRef, second.delegationRef)
  assert.equal(indexEntries(store).length, 0)
})

test('dryRun 带 operationKey 也不写索引、不落委派、零任务', async (t) => {
  const scheduler = {
    async dispatch() {
      return { id: 'decision-dry', target: 'local/target', node: 'local', agent: 'target', model: null, difficulty: 1, reason: 'synthetic' }
    },
  }
  const { store, d, sent } = setup(t, { scheduler })
  const result = await d.send({ id: 'scope-a', deliveryMode: 'manual-inbox' }, { to: 'auto', text: 'work', dryRun: true }, { operationKey: 'op-dry' })
  assert.equal(result.dryRun, true)
  assert.equal(sent.length, 0)
  assert.equal(store.all('delegations').length, 0)
  assert.equal(indexEntries(store).length, 0)
})

test('decision 复用路径同键查重：同参复用、异参冲突，均不重复提交', async (t) => {
  let reuseCalls = 0
  const scheduler = {
    reuseDecision() {
      reuseCalls++
      return { id: 'decision-reuse', target: 'local/target', node: 'local', agent: 'target', model: null, difficulty: 1, reason: 'synthetic' }
    },
  }
  const { store, d, sent } = setup(t, { scheduler })
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const args = { to: 'auto', text: 'work', decision: 'decision-reuse', waitMs: 0 }
  const first = await d.send(scope, { ...args }, { operationKey: 'op-decision' })
  const second = await d.send(scope, { ...args }, { operationKey: 'op-decision' })
  assert.equal(sent.length, 1)
  assert.equal(reuseCalls, 1)
  assert.equal(second.delegationRef, first.delegationRef)
  await assert.rejects(
    () => d.send(scope, { ...args, text: 'changed' }, { operationKey: 'op-decision' }),
    (error) => error.code === -32004 && error.reason === 'OPERATION_KEY_CONFLICT',
  )
  assert.equal(sent.length, 1)
  assert.equal(store.all('delegations').length, 1)
})

test('索引存在而委派记录缺失时报待核对错误且不重发', async (t) => {
  const { store, d, sent } = setup(t)
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  const args = { to: 'local/target', text: 'work', waitMs: 0 }
  await d.send(scope, args, { operationKey: 'op-lost' })
  assert.equal(sent.length, 1)
  const record = store.all('delegations')[0]
  const indexKey = digest(['scope-a', 'op-lost'])
  assert.equal(store.get('delegation-operations', indexKey).delegationId, record.id)
  store.del('delegations', record.id)
  await assert.rejects(
    () => d.send(scope, { ...args }, { operationKey: 'op-lost' }),
    (error) => {
      assert.ok(error instanceof MeshError)
      assert.equal(error.code, -32004)
      assert.equal(error.reason, 'OPERATION_PENDING_VERIFICATION')
      assert.match(error.message, /待核对/)
      return true
    },
  )
  assert.equal(sent.length, 1)
  assert.equal(store.all('delegations').length, 0)
  assert.ok(store.get('delegation-operations', indexKey))
})

test('索引与委派记录同生命周期：随委派清理，异常孤立索引按保留期清理', async (t) => {
  const { store, d } = setup(t)
  const scope = { id: 'scope-a', deliveryMode: 'manual-inbox' }
  await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0 }, { operationKey: 'op-prune' })
  const record = store.all('delegations')[0]
  const indexKey = digest(['scope-a', 'op-prune'])
  store.put('delegations', record.id, { ...record, created: 0, lastActivityAt: 0 })
  const now = Date.now()
  assert.equal(sweepDelegations(store, { now, limit: 500 }).delegations, 1)
  assert.equal(store.get('delegations', record.id), undefined)
  assert.equal(store.get('delegation-operations', indexKey), undefined)

  const orphanKey = digest(['scope-a', 'op-orphan'])
  store.put('delegation-operations', orphanKey, { delegationId: 'missing', snapshot: 'x', created: 0 })
  const counts = sweepDelegations(store, { now: now + 1, limit: 500 })
  assert.equal(counts['delegation-operations'], 1)
  assert.equal(store.get('delegation-operations', orphanKey), undefined)
})
