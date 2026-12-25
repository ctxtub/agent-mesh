// provenance: synthetic — 隔离临时 SQLite 库、真实 Delegations 与 Ledger、受控可计数 rpc 替身，
// 在同库上重建 Ledger/Delegations 实例模拟进程退出与重启，验证重启对账：
// F03（有足够先写证据判未派发，否则待核对）、F04/F05（找回同一委派、不补发）、
// 索引在而委派缺失、没有操作键、共享键、查询抛错、本进程在途跳过、幂等与容量。
// 不连接真实宿主、生产库或网络，不使用固定 sleep。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { DELEGATION_RETENTION_MS } from '@agent-mesh/contracts/retention'
import { NodeInfo } from '@agent-mesh/host/node'
import { S } from '@agent-mesh/kernel/a2a'
import { digest } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import { Ledger } from '../packages/assistant/assistant/lib/ledger.js'
import { DISPATCH_RECONCILE_SAFETY_MS } from '../packages/assistant/assistant/lib/work-dispatch.js'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const NOW = Date.parse('2026-12-18T15:00:00Z')
const SCOPE_ID = 'assistant'
const SCOPE = { id: SCOPE_ID, deliveryMode: 'manual-inbox' }
const UNVERIFIED = '尚未确认任务是否已派发，系统没有自动重发，请勿重复提交'

function bounded(promise, label, timeoutMs = 4000) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`屏障等待超时：${label}`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function assistantConfig(extra = {}) {
  return validateAutomation(
    { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), patrol: { enabled: false }, ...extra } },
    { role: 'primary' },
  ).assistant
}

// 默认返回执行中任务：委派进入 watching（pending），台账停在 running 而非立即完成。
function workingTask(id = 'native-1') {
  return { task: { id, status: { state: S.WORKING, timestamp: new Date(NOW).toISOString() } } }
}

function makeDelegations(store, calls, rpc) {
  const config = { nodeId: 'test', alias: 'test', agents: { one: {} } }
  const delegations = new Delegations({
    config,
    node: new NodeInfo(config),
    store,
    safe: (e) => (e instanceof Error ? e.message : String(e)),
    peer: {},
    localRpc: () => {},
  })
  delegations.rpc = async (record, method, params) => {
    calls[method] = calls[method] ?? []
    calls[method].push({ ref: `delegation:${record.id}`, method, params })
    if (method === 'SendMessage' || method === 'GetTask') return rpc ? rpc(record, method, params) : workingTask()
    return {}
  }
  return delegations
}

function fixture(t, { maxRunning = 3, rpc } = {}) {
  const dir = tmpRoot('mesh-test-dispatch-reconcile-')
  const path = join(dir, 'mesh.db')
  const store = new Store(path)
  const opened = []
  const calls = { send: [], SendMessage: [], GetTask: [], get: [] }
  const config = assistantConfig({ maxRunning, executor: 'test/one' })
  const delegations = makeDelegations(store, calls, rpc)
  opened.push(delegations)
  const ports = (d, c) => ({
    ...recordPorts(store),
    config,
    now: () => NOW,
    signal: new AbortController().signal,
    scope: SCOPE_ID,
    send: async (args, context) => {
      c.send.push({ args, context })
      return (await d.send(SCOPE, args, context)) ?? {}
    },
    lookup: (key) => d.findOperation(SCOPE, key),
    get: async (ref) => {
      c.get.push(ref)
      return d.get(SCOPE, ref, false)
    },
    steps: async () => ({ steps: [] }),
    steer: async () => ({ ok: true }),
    cancel: async () => ({ disposition: 'canceled' }),
    ack: () => {},
    input: async () => ({ disposition: 'pending' }),
    approve: async () => ({ ok: true }),
  })
  const ledger = new Ledger(ports(delegations, calls))
  const reports = []
  const restart = (restartRpc) => {
    const freshCalls = { send: [], SendMessage: [], GetTask: [], get: [] }
    const freshDelegations = makeDelegations(store, freshCalls, restartRpc ?? rpc)
    opened.push(freshDelegations)
    const freshLedger = new Ledger({ ...ports(freshDelegations, freshCalls), report: (error) => reports.push(error.message) })
    return { ledger: freshLedger, delegations: freshDelegations, calls: freshCalls }
  }
  t.after(async () => {
    for (const d of opened) await d.close()
    if (!store.closed) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, path, store, delegations, ledger, calls, restart, reports }
}

function activeCount(store) {
  return store.all('assistant-works').filter((w) => w.state === 'running' || w.state === 'dispatching').length
}

function dispatchingWork(id, key, overrides = {}) {
  return {
    id,
    title: `任务-${id}`,
    brief: '说明',
    origin: 'user',
    delegationRef: '',
    conversation: '',
    to: 'test/one',
    state: 'dispatching',
    createdAt: NOW,
    updatedAt: NOW,
    timeline: [],
    wakeCount: 0,
    events: [],
    dispatch: { key, operation: 'work_create', target: 'test/one', at: NOW, scope: SCOPE_ID },
    ...overrides,
  }
}

test('F03 只写 Work 未写委派：保留期内判未派发并释放名额，保留期外/时间异常/作用域不符只报告', async (t) => {
  const f = fixture(t)
  // 先经真实派发生成一条 Work 与委派，再手工退回到“只写了 Work、未写委派”的退出点。
  const created = await f.ledger.dispatch('保留期内', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-f03-in',
  })
  assert.equal('error' in created, false)
  const storeWork = f.store.get('assistant-works', created.id)
  assert.equal(storeWork.state, 'running')
  assert.equal(f.calls.SendMessage.length, 1, '初始派发提交一次')
  const key = f.calls.send[0].context.operationKey
  f.store.put('assistant-works', created.id, {
    ...storeWork,
    state: 'dispatching',
    delegationRef: '',
    conversation: '',
    timeline: [],
    updatedAt: NOW,
    dispatch: { key, operation: 'work_create', target: 'test/one', at: NOW, scope: SCOPE_ID },
  })
  f.store.del('delegation-operations', digest([SCOPE_ID, key]))
  for (const record of f.store.all('delegations')) f.store.del('delegations', record.id)
  assert.equal(f.store.all('delegations').length, 0)
  assert.equal(f.store.all('delegation-operations').length, 0)

  // 重新构造 Ledger/Delegations 表示进程重启。
  const r = f.restart()
  await r.ledger.check(true)
  assert.equal(r.calls.send.length, 0, '对账不得调 send')
  assert.equal(r.calls.SendMessage.length, 0, '对账不得重发 SendMessage')
  const after = r.ledger.work(created.id)
  assert.equal(after.state, 'failed')
  assert.equal(after.conclusion, '未派发，可重新提交')
  assert.equal(after.timeline.at(-1).text, '确认任务没有派出，可以重新提交')
  assert.equal(after.delegationRef, '', '未派发不伪造委派引用')
  assert.equal(activeCount(f.store), 0, '判未派发后释放名额')
  const again = await r.ledger.dispatch('重新提交', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-f03-retry',
  })
  assert.equal('error' in again, false, '名额释放后可重新提交')
  assert.equal(r.calls.send.length, 1)
  assert.equal(activeCount(f.store), 1)

  // 保留期外：只报告、保持待核对与占位，不自动重派。
  const staleAt = NOW - DELEGATION_RETENTION_MS
  const staleWork = dispatchingWork('stale-work', 'op-f03-out', {
    createdAt: staleAt,
    updatedAt: staleAt,
    dispatch: { key: 'op-f03-out', operation: 'work_create', target: 'test/one', at: staleAt, scope: SCOPE_ID },
  })
  f.store.put('assistant-works', staleWork.id, staleWork)
  const r2 = f.restart()
  await r2.ledger.check(true)
  const kept = r2.ledger.work(staleWork.id)
  assert.equal(kept.state, 'dispatching', '保留期外保持待核对')
  assert.equal(kept.timeline.at(-1).text, UNVERIFIED)
  assert.equal(kept.reconcile, 'absent:超出委派保留期')
  assert.equal(f.reports.at(-1), '助理派发对账待核对：任务 stale-work，原因 absent:超出委派保留期')
  assert.equal(r2.calls.send.length, 0)
  assert.equal(r2.calls.SendMessage.length, 0)
  assert.equal(
    r2.ledger.board().pending.some((w) => w.id === staleWork.id),
    true,
  )

  // 接近保留期上限（安全余量内）同样只报告。
  const nearAt = NOW - (DELEGATION_RETENTION_MS - DISPATCH_RECONCILE_SAFETY_MS)
  const nearWork = dispatchingWork('near-work', 'op-f03-near', {
    createdAt: nearAt,
    updatedAt: nearAt,
    dispatch: { key: 'op-f03-near', operation: 'work_create', target: 'test/one', at: nearAt, scope: SCOPE_ID },
  })
  f.store.put('assistant-works', nearWork.id, nearWork)
  const r3 = f.restart()
  await r3.ledger.check(true)
  const near = r3.ledger.work(nearWork.id)
  assert.equal(near.state, 'dispatching')
  assert.equal(near.reconcile, 'absent:接近委派保留期上限')

  // 时间在未来、作用域不符：都不能证明未派发。
  const futureAt = NOW + DELEGATION_RETENTION_MS
  const future = dispatchingWork('future', 'op-f03-future', {
    createdAt: futureAt,
    updatedAt: futureAt,
    dispatch: { key: 'op-f03-future', operation: 'work_create', target: 'test/one', at: futureAt, scope: SCOPE_ID },
  })
  const wrongScope = dispatchingWork('wrong-scope', 'op-f03-scope', {
    dispatch: { key: 'op-f03-scope', operation: 'work_create', target: 'test/one', at: NOW, scope: 'other-scope' },
  })
  for (const w of [future, wrongScope]) f.store.put('assistant-works', w.id, w)
  const r4 = f.restart()
  await r4.ledger.check(true)
  for (const [id, reason] of [
    ['future', '派发时间晚于当前时间'],
    ['wrong-scope', '派发作用域与当前作用域不一致'],
  ]) {
    const w = r4.ledger.work(id)
    assert.equal(w.state, 'dispatching', `${id} 保持待核对`)
    assert.equal(w.timeline.at(-1).text, UNVERIFIED)
    assert.equal(w.reconcile, `absent:${reason}`)
    assert.equal(f.reports.filter((v) => v.includes(`任务 ${id}，原因 absent:${reason}`)).length, 1)
    assert.ok(!f.reports.some((v) => v.includes(w.title) || v.includes(w.brief)), '诊断不含任务正文')
  }
  assert.equal(r4.calls.send.length, 0)
  assert.equal(r4.calls.SendMessage.length, 0)
  assert.equal(activeCount(f.store), 5, '一条 running 加四条保持待核对各占容量')
})

test('F04 委派记录已写、rpc 未执行即退出：重启对账绑定同一 delegationRef，不新增任务', async (t) => {
  const f = fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.delegations.rpc = async (record, method, params) => {
    f.calls[method] = f.calls[method] ?? []
    f.calls[method].push({ ref: `delegation:${record.id}`, method, params })
    if (method === 'SendMessage') {
      entered.resolve()
      await release.promise
      // 进程退出前请求未得到确认：释放测试中的挂起调用，不留下长等待定时器。
      throw new Error('synthetic exit before rpc confirmation')
    }
    return workingTask('native-f04')
  }
  // 使用真实 Delegations 在落库后、提交前停住，模拟“委派已写、rpc 未执行即退出”。
  const sending = f.delegations.send(SCOPE, { to: 'test/one', text: 'F04 委派正文', waitMs: 600000 }, { operationKey: 'op-f04' })
  await bounded(entered.promise, 'F04 停在 SendMessage')
  assert.equal(f.calls.SendMessage.length, 1)
  assert.equal(f.store.all('delegations').length, 1, '委派记录在提交前已落库')
  const delegationId = f.store.all('delegations')[0].id
  const delegationRef = `delegation:${delegationId}`
  assert.ok(f.store.get('delegation-operations', digest([SCOPE_ID, 'op-f04'])))
  // 同一事务写出的 Work 处于待派占位，尚未回填。
  f.store.put('assistant-works', 'f04-work', dispatchingWork('f04-work', 'op-f04'))

  try {
    // 模拟进程退出：在同一库上重建 Ledger/Delegations 实例。
    const r = f.restart()
    await r.ledger.check(true)
    assert.equal(r.calls.send.length, 0)
    assert.equal(r.calls.SendMessage.length, 0, '对账不得重发 SendMessage')
    assert.equal(r.calls.GetTask.length, 0, '委派仍在 dispatching，查询返回本地 envelope 不访问远端')
    const bound = r.ledger.work('f04-work')
    assert.equal(bound.state, 'running')
    assert.equal(bound.delegationRef, delegationRef, '绑定同一 delegationRef')
    assert.equal(bound.timeline.at(-1).text, '已找回之前派出的任务，继续跟进')
    assert.equal(f.store.all('delegations').length, 1, '不得新建第二条委派')
    assert.equal(f.store.all('delegation-operations').length, 1, '索引保持一条')
    // 再次对账幂等：已是 running，不追加对账时间线，也不新增委派。
    const timelineLength = bound.timeline.length
    await r.ledger.check(true)
    assert.equal(r.ledger.work('f04-work').timeline.length, timelineLength)
    assert.equal(f.store.all('delegations').length, 1)
  } finally {
    release.resolve()
    await bounded(sending, 'F04 原发送收尾').catch(() => {})
  }
})

test('F05 接收端已确认、Work 回填前退出：重启后关联原委派，委派只有一条', async (t) => {
  const f = fixture(t)
  const call = f.ledger.dispatch('F05 任务', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-f05',
  })
  const result = await bounded(call, 'F05 派发返回')
  assert.equal('error' in result, false)
  assert.equal(f.calls.SendMessage.length, 1, '接收端已收到一次提交')
  assert.equal(f.store.all('delegations').length, 1)
  assert.equal(f.store.all('delegation-operations').length, 1)
  const delegationRef = `delegation:${f.store.all('delegations')[0].id}`

  // 模拟 Work 回填前退出：委派记录与远端任务已确认，Work 停留在待派占位。
  f.store.put('assistant-works', result.id, {
    ...f.store.get('assistant-works', result.id),
    state: 'dispatching',
    delegationRef: '',
    conversation: '',
    timeline: [],
    updatedAt: NOW,
    dispatch: {
      key: 'op-f05',
      operation: 'work_create',
      target: 'test/one',
      at: NOW,
      scope: SCOPE_ID,
    },
  })

  const r = f.restart()
  await r.ledger.check(true)
  assert.equal(r.calls.send.length, 0)
  assert.equal(r.calls.SendMessage.length, 0, '接收端确认不得因对账再次发送')
  assert.equal(f.store.all('delegations').length, 1, '委派记录只有一条')
  const bound = r.ledger.work(result.id)
  assert.equal(bound.state, 'running')
  assert.equal(bound.delegationRef, delegationRef, '关联原委派')
  assert.equal(bound.taskId, 'native-1')
  assert.equal(bound.timeline.at(-1).text, '已找回之前派出的任务，继续跟进')
  // 同键再次派发复用原 Work，不生成第二条委派。
  const duplicate = await r.ledger.dispatch('F05 任务', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-f05',
  })
  assert.equal(duplicate.id, result.id)
  assert.equal(f.store.all('delegations').length, 1)
  assert.equal(f.store.all('delegation-operations').length, 1)
  assert.equal(r.calls.SendMessage.length, 0)
})

test('索引存在但委派记录缺失、查询抛错：只报告不猜测不重派', async (t) => {
  const f = fixture(t)
  const missing = dispatchingWork('missing-record', 'op-missing-index')
  const missingIndexKey = digest([SCOPE_ID, 'op-missing-index'])
  f.store.put('delegation-operations', missingIndexKey, { delegationId: 'gone-delegation', snapshot: 'synthetic', created: NOW })
  f.store.put('assistant-works', missing.id, missing)

  const r = f.restart()
  await r.ledger.check(true)
  assert.equal(r.calls.send.length, 0)
  assert.equal(r.calls.SendMessage.length, 0)
  const w = r.ledger.work(missing.id)
  assert.equal(w.state, 'dispatching', '保持待核对')
  assert.equal(w.timeline.at(-1).text, UNVERIFIED)
  assert.equal(w.reconcile, 'missing')
  assert.equal(f.reports.length, 1)
  assert.equal(f.store.all('assistant-works').length, 1, '不得新建 Work')
  assert.ok(f.store.get('delegation-operations', missingIndexKey), '索引不因对账被删除')
  // 重复对账不追加时间线，也不重复报诊断。
  await r.ledger.check(true)
  assert.equal(r.ledger.work(missing.id).timeline.length, w.timeline.length)
  assert.equal(f.reports.length, 1)

  // lookup 抛错：保持原状，不写时间线，不改状态。
  const beforeThrow = structuredClone(r.ledger.work(missing.id))
  const rThrow = f.restart()
  rThrow.ledger.p.lookup = async () => {
    throw new Error('lookup exploded')
  }
  await rThrow.ledger.check(true)
  assert.deepEqual(rThrow.ledger.work(missing.id), beforeThrow)
  assert.equal(rThrow.calls.send.length, 0)
  assert.equal(rThrow.calls.SendMessage.length, 0)
})

test('本进程 in-flight 待派不被对账，周期 check(false) 不处理，连续两次 check(true) 幂等且容量正确', async (t) => {
  const f = fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.delegations.rpc = async (record, method, params) => {
    f.calls[method] = f.calls[method] ?? []
    f.calls[method].push({ ref: `delegation:${record.id}`, method, params })
    if (method === 'SendMessage') {
      entered.resolve()
      await release.promise
      return workingTask('native-inflight')
    }
    return workingTask('native-inflight')
  }
  let lookupCalls = 0
  const originalLookup = f.ledger.p.lookup
  f.ledger.p.lookup = (key) => {
    lookupCalls++
    return originalLookup(key)
  }
  const call = f.ledger.dispatch('在途任务', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-inflight',
  })
  await bounded(entered.promise, 'in-flight 进入 send')
  const inFlightWork = f.store.all('assistant-works')[0]
  assert.equal(inFlightWork.state, 'dispatching')
  // 本进程 check(true) 与 check(false) 都必须跳过仍在 send 中的记录。
  await f.ledger.check(true)
  await f.ledger.check(false)
  assert.equal(lookupCalls, 0, 'in-flight 记录不得触发 lookup')
  assert.equal(f.store.get('assistant-works', inFlightWork.id).state, 'dispatching')
  assert.deepEqual(f.store.get('assistant-works', inFlightWork.id).timeline, [], 'in-flight 不写对账时间线')
  release.resolve()
  const result = await bounded(call, 'in-flight 返回')
  assert.equal('error' in result, false)
  assert.equal(f.store.get('assistant-works', inFlightWork.id).state, 'running')

  // 重启后（无 in-flight）构造 F03 情形，验证周期 check(false) 不处理、check(true) 幂等。
  const f03Work = dispatchingWork('f03-idempotent', 'op-idempotent')
  f.store.put('assistant-works', f03Work.id, f03Work)
  const r = f.restart()
  await r.ledger.check(false)
  assert.equal(r.ledger.work(f03Work.id).state, 'dispatching', 'check(false) 不处理待派对账')
  assert.equal(r.ledger.work(f03Work.id).timeline.length, 0)
  await r.ledger.check(true)
  await r.ledger.check(true)
  const reconciled = r.ledger.work(f03Work.id)
  assert.equal(reconciled.state, 'failed')
  assert.equal(reconciled.conclusion, '未派发，可重新提交')
  assert.equal(reconciled.timeline.length, 1, '重复 check(true) 不重复追加时间线')
  assert.equal(reconciled.reconcile, 'unwritten')
  assert.equal(r.calls.send.length, 0)
  assert.equal(r.calls.SendMessage.length, 0)
  assert.equal(r.ledger.actions().length, 0, '对账不建恢复卡')
  assert.equal(activeCount(f.store), 1, '仅剩一条 running 占用名额')

  // 对账后容量正确：可证未派发的释放名额。
  const released = fixture(t, { maxRunning: 1 })
  released.store.put('assistant-works', f03Work.id, f03Work)
  const rr = released.restart()
  await rr.ledger.check(true)
  assert.equal(rr.ledger.work(f03Work.id).state, 'failed')
  assert.equal(activeCount(released.store), 0)
  const accepted = await rr.ledger.dispatch('名额释放后', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-after-release',
  })
  assert.equal('error' in accepted, false)
  assert.equal(rr.calls.send.length, 1)
  assert.equal(activeCount(released.store), 1)

  // 对账后容量正确：无法证明未派发的待核对仍占名额，拒绝超发。
  const capped = fixture(t, { maxRunning: 1 })
  const staleAt = NOW - DELEGATION_RETENTION_MS
  capped.store.put(
    'assistant-works',
    'stale-capacity',
    dispatchingWork('stale-capacity', 'op-stale-capacity', {
      createdAt: staleAt,
      updatedAt: staleAt,
      dispatch: { key: 'op-stale-capacity', operation: 'work_create', target: 'test/one', at: staleAt, scope: SCOPE_ID },
    }),
  )
  const rc = capped.restart()
  await rc.ledger.check(true)
  assert.equal(rc.ledger.work('stale-capacity').state, 'dispatching')
  assert.equal(activeCount(capped.store), 1)
  const refused = await rc.ledger.dispatch('满额检查', '说明', undefined, false)
  assert.equal(refused.error, '已有 1 件在跑', '保留待核对占位仍占容量')
  assert.equal(rc.calls.send.length, 0)
})

test('作用域跨调用不串用：同键异作用域查询不匹配时不猜绑定，仅返回 found 时绑定', async (t) => {
  const f = fixture(t)
  // 模拟某记录的操作键在当前作用域下无索引（例如另一作用域写入的同键），lookup 返回 absent。
  const foreign = dispatchingWork('foreign-key', 'op-foreign')
  f.store.put('assistant-works', foreign.id, foreign)
  const r = f.restart()
  await r.ledger.check(true)
  const kept = r.ledger.work(foreign.id)
  assert.equal(kept.state, 'failed')
  assert.equal(kept.conclusion, '未派发，可重新提交')
  assert.equal(r.calls.send.length, 0)
  assert.equal(r.calls.SendMessage.length, 0)
  // 另一作用域写入同键委派后，当前作用域仍看不到它，重启后不会误绑定。
  const other = { id: 'other-scope', deliveryMode: 'manual-inbox' }
  await f.delegations.send(other, { to: 'test/one', text: '别的调用者', waitMs: 0 }, { operationKey: 'op-shared-scope' })
  const sharedKey = 'op-shared-scope'
  const work = dispatchingWork('scope-isolated', sharedKey)
  f.store.put('assistant-works', work.id, work)
  const r2 = f.restart()
  await r2.ledger.check(true)
  const after = r2.ledger.work(work.id)
  assert.equal(after.state, 'failed', '别的作用域同键不得被本作用域绑定')
  assert.equal(after.delegationRef, '')
  assert.equal(r2.calls.SendMessage.length, 0)
  assert.equal(f.store.all('delegations').length, 1)
})
