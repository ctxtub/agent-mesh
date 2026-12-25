// provenance: synthetic reports/drivers; HTTP mesh fixture uses the existing two-node harness.

import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { provide } from '@agent-mesh/host'
import { S } from '@agent-mesh/kernel/a2a'
import { $refreshClock } from '../packages/collab/models/lib/api.js'
import { CatalogManager } from '../packages/collab/models/lib/catalog.js'
import { ChannelRefresh, systemClock } from '../packages/collab/models/lib/refresh.js'
import { RemoteChannels } from '../packages/collab/models/lib/remote.js'
import { FixtureDriver, hostFixture, link, node, operator, request, until } from './helpers.mjs'

function fakeClock() {
  let now = 100000,
    serial = 0
  const timers = new Map()
  return {
    now: () => now,
    set(fn, ms) {
      const id = ++serial
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clear(id) {
      timers.delete(id)
    },
    async advance(ms) {
      now += ms
      for (;;) {
        const ready = [...timers].find(([, t]) => t.at <= now)
        if (!ready) break
        timers.delete(ready[0])
        ready[1].fn()
        await Promise.resolve()
        await Promise.resolve()
      }
    },
    get size() {
      return timers.size
    },
  }
}

test('remote reports: per-node single flight, failure isolation, retention and stale boundary', async () => {
  const time = fakeClock()
  const nodes = [
    { alias: 'B', nodeId: 'mesh-b' },
    { alias: 'C', nodeId: 'mesh-c' },
  ]
  let calls = 0,
    fail = false,
    release
  const gate = new Promise((r) => {
    release = r
  })
  const remote = new RemoteChannels({
    nodes: () => nodes,
    now: time.now,
    intervalMs: 1000,
    observe: async (n, section) => {
      calls++
      await gate
      if (n.alias === 'C' || fail) throw new Error('fixture offline')
      return section === 'channels' ? { quotas: { 'B/x': { status: 'healthy', updatedAt: 42 } } } : { models: [{ id: 'b-model', channelAgent: 'x' }] }
    },
  })
  assert.match(remote.quota('B/x').reason, /所属节点 B 尚未上报（未拉取）/)
  const a = remote.refresh(),
    b = remote.refresh('B')
  release()
  await Promise.all([a, b])
  assert.equal(calls, 4)
  assert.equal(remote.snapshot().C.ok, false)
  assert.equal(remote.quota('mesh-b/x').reportedAt, 42)
  assert.equal(remote.models('B/x').models[0].ref, 'B/x')
  await time.advance(3000)
  assert.equal(remote.quota('B/x').stale, false)
  fail = true
  await remote.refresh('B')
  await time.advance(1)
  assert.equal(remote.quota('B/x').stale, true)
  assert.equal(remote.quota('B/x').status, 'healthy')
  assert.equal(remote.snapshot().B.lastErrorAt, 103000)
  assert.match(remote.quota('C/x').reason, /fixture offline/)
})

// 所属节点上报的额度自带旧数据标记（T3 额度缓存未刷新、探测失败沿用上次成功值）时，合并视图要保留它。
test('remote quota keeps the reported stale flag when the fetch itself is fresh; fresh report stays fresh', async () => {
  const time = fakeClock()
  const nodes = [
    { alias: 'B', nodeId: 'mesh-b' },
    { alias: 'C', nodeId: 'mesh-c' },
  ]
  // 真实形状：observe channels 段 quotas 里的额度对象（QuotaManager.getQuota 产出）
  const windows = [
    { window: '5h', remainingPercent: 89, resetAt: 200000 },
    { window: 'weekly', remainingPercent: 74, resetAt: 400000 },
  ]
  const reported = {
    'B/x': {
      agent: 'B/x',
      status: 'healthy',
      allowance: { type: 'subscription', parsedAt: 42, windows },
      updatedAt: 42,
      stale: true,
      reason: 'T3 额度缓存 20 分钟未刷新，显示上次有效值',
    },
    'C/x': { agent: 'C/x', status: 'healthy', allowance: { type: 'subscription', parsedAt: 42, windows }, updatedAt: 42 },
  }
  const remote = new RemoteChannels({
    nodes: () => nodes,
    now: time.now,
    intervalMs: 1000,
    observe: async (_n, section) => (section === 'channels' ? { quotas: reported } : { models: [] }),
  })
  await remote.refresh()
  const stale = remote.quota('B/x')
  assert.equal(stale.stale, true)
  assert.equal(stale.status, 'healthy')
  assert.equal(stale.reason, 'T3 额度缓存 20 分钟未刷新，显示上次有效值')
  assert.equal(stale.reportedAt, 42)
  assert.equal(remote.quota('C/x').stale, false)
  // 拉取本身过期（超过拉取间隔三倍）时，不论上报值如何都标为旧
  await time.advance(3001)
  assert.equal(remote.quota('C/x').stale, true)
  assert.equal(remote.quota('B/x').stale, true)
  assert.equal(remote.quota('B/x').reason, 'T3 额度缓存 20 分钟未刷新，显示上次有效值')
})

test('two nodes expose owner quota/models in CLI and scheduler, retain offline reports, cooldown wins', async (t) => {
  const drivers = (model) => new Map([['codex', Object.assign(new FixtureDriver(), { models: async () => ({ models: [{ id: model, default: true }] }) })]])
  let clock = Date.now()
  const a = await node(t, {
    drivers: drivers('a-only'),
    ports: [provide($refreshClock, { ...systemClock, now: () => clock })],
    config: { alias: 'a', nodeId: 'mesh-a', channel: { remoteSyncIntervalMs: 1000 }, scheduler: { decision: { apiKey: 'test-key-1234567890' } } },
  })
  const b = await node(null, { drivers: drivers('b-only'), config: { alias: 'b', nodeId: 'mesh-b' } })
  let closed = false
  t.after(async () => {
    if (!closed) await b.close()
  })
  link(a, 'b', b, 'codex')

  await Promise.all([a.ctx.meshModels.syncChannel(), b.ctx.meshModels.syncChannel()])
  const quota = { agent: 'b/codex', status: 'healthy', allowance: { type: 'subscription', windows: [] }, updatedAt: 123 }
  b.ctx.meshModels.quota.cachedQuotas.set('b/codex', { quota, at: Date.now() })
  let probes = 0
  b.ctx.meshModels.quota.probes.fake = async () => {
    probes++
    throw new Error('must read cached quota')
  }
  await a.host.command(operator, 'channel.sync', {})
  assert.equal(probes, 0)
  const list = await a.host.command(operator, 'quota.list', {})
  assert.equal(list.quotas['b/codex'].source, 'owner-report')
  assert.equal(list.quotas['b/codex'].reportedAt, 123)
  const channels = await a.host.command(operator, 'channel.list', {})
  assert.deepEqual(
    channels.models.filter((m) => m.node === 'b').map((m) => m.id),
    ['b-only'],
  )
  assert.equal(channels.remote.b.ok, true)
  assert.equal(channels.models.find((m) => m.node === 'a').source, 'local')
  // 调度端口读到的是同一份合并视图：远端模型来自 owner 上报，远端额度带 owner-report 来源
  assert.deepEqual(
    a.ctx.meshModels.modelsFor('a/codex').map((m) => m.id),
    ['a-only'],
  )
  assert.deepEqual(
    a.ctx.meshModels.modelsFor('b/codex').map((m) => m.id),
    ['b-only'],
  )
  const bQuota = await a.ctx.meshModels.quotaFor('b/codex')
  assert.equal(bQuota.source, 'owner-report')
  assert.equal(bQuota.reportedAt, 123)
  assert.deepEqual(a.ctx.meshModels.catalog.list({ agent: 'b/codex' }), [])
  assert.deepEqual((await a.host.observation.local('channels', {})).quotas['b/codex'], undefined)
  assert.deepEqual(
    (await a.host.observation.local('models', {})).models.map((m) => m.id),
    ['a-only'],
  )
  a.ctx.meshModels.quota.recordCooldown('b/codex', 60, 'fixture cooldown')
  assert.equal((await a.ctx.meshModels.quotaFor('b/codex')).status, 'rate_limited')
  assert.equal(a.ctx.meshDispatch.scheduler.options.cooldownFor('b/codex').kind, 'rate_limit')
  assert.equal(a.ctx.meshDispatch.scheduler.options.cooldownFor('a/codex'), null)
  await b.close()
  closed = true
  await a.ctx.meshModels.remote.refresh('b')
  assert.equal(a.ctx.meshModels.remote.quota('b/codex').status, 'healthy')
  assert.equal(a.ctx.meshModels.channelList().remote.b.ok, false)
  clock += 3001
  assert.equal((await a.ctx.meshModels.quotaList()).quotas['b/codex'].status, 'rate_limited')
  assert.equal(a.ctx.meshModels.channelList().remote.b.stale, true)
  assert.equal(a.ctx.meshModels.channelList().models.find((m) => m.node === 'b').stale, true)
})

// 终态通知在存储事务之后的微任务里派发，推进时钟前先让出一轮。
async function modelsFixture(t, driver = new FixtureDriver()) {
  const time = fakeClock()
  const { ctx, store, config } = await hostFixture(t, {
    config: { alias: 'a', nodeId: 'mesh-a', agents: { x: { plugin: 'fake', connector: 'x' } } },
    drivers: new Map([['x', driver]]),
    ports: [provide($refreshClock, time)],
  })
  return { ctx, models: ctx.meshModels, time, store, config }
}

test('offline model startup retries exactly three times with injected timers', async (t) => {
  let calls = 0
  const { models, store, time } = await modelsFixture(
    t,
    Object.assign(new FixtureDriver(), {
      models: async () => {
        calls++
        throw new Error('synthetic offline')
      },
    }),
  )
  const reported = () => store.all('diagnostics').filter((d) => /synthetic offline/.test(d.error)).length
  await models.syncChannel()
  for (let i = 0; i < 3; i++) {
    // 重试期间静默：启动期宿主未就绪属常态，不写诊断。
    assert.equal(reported(), 0)
    await time.advance(60000)
    await until(() => calls === i + 2)
    await until(() => time.size === (i < 2 ? 1 : 0))
  }
  assert.equal(calls, 4)
  await until(() => reported() === 1)
  assert.equal(time.size, 0)
  await time.advance(600000)
  assert.equal(calls, 4)
})

test('local terminal event refreshes quota in background; repeated events merge at 60s', async (t) => {
  const { ctx, models, time } = await modelsFixture(t)
  let calls = 0
  models.quota.getQuota = async (ref, cfg, opts) => {
    assert.equal(ref, 'a/x')
    assert.equal(opts.force, true)
    calls++
    return {}
  }
  ctx.meshEngine.mark(ctx.meshEngine.accept('x', 'owner', request()).id, S.COMPLETED)
  await nextTurn()
  await time.advance(0)
  await until(() => calls === 1)
  for (const state of [S.FAILED, S.CANCELED]) ctx.meshEngine.mark(ctx.meshEngine.accept('x', 'owner', request()).id, state)
  await nextTurn()
  await time.advance(59999)
  assert.equal(calls, 1)
  await time.advance(1)
  await until(() => calls === 2)
  models.refreshQuota('x')
  models.channelRefresh.close()
  await time.advance(60000)
  assert.equal(calls, 2)
})

test('remote delegation settles then pulls after 15s; one node throttles at 60s and errors diagnose', async (t) => {
  const { ctx, models, time, store, config } = await modelsFixture(t)
  config.peers['mesh-b'] = { alias: 'b', baseUrl: 'https://synthetic.invalid' }
  let calls = 0
  models.remote.refresh = async (key) => {
    assert.equal(key, 'mesh-b')
    calls++
  }
  const record = { id: 'fixture-delegation', label: 'b/x', target: 'b/x', phase: 'watching', notify: false }
  store.put('delegations', record.id, record)
  ctx.meshDelegations.update(record.id, {
    task: { id: 'remote-task', contextId: 'ctx', status: { state: S.COMPLETED, timestamp: new Date().toISOString() }, history: [] },
  })
  await nextTurn()
  await time.advance(14999)
  assert.equal(calls, 0)
  await time.advance(1)
  await until(() => calls === 1)
  models.refreshRemoteQuota(record.label)
  models.refreshRemoteQuota(record.label)
  await time.advance(59999)
  assert.equal(calls, 1)
  await time.advance(1)
  await until(() => calls === 2)
  store.put('delegations', 'err', { ...record, id: 'err' })
  ctx.meshDelegations.failObservation('err', new Error('synthetic observation failure'))
  await nextTurn()
  await time.advance(60000)
  await until(() => calls === 3)
  models.refreshRemoteQuota('a/x')
  await time.advance(60000)
  assert.equal(calls, 3)
})

test('catalog public outputs hide internal metaKeys; failed sync retains previous models', async () => {
  const catalog = new CatalogManager({ localNodes: ['A'] })
  await catalog.syncAgent('x', { models: async () => ({ models: [{ id: 'host-model' }] }) })
  for (const item of [catalog.list()[0], catalog.snapshot().models[0]]) assert.equal('metaKeys' in item, false)
  assert.equal(catalog.list({ agent: 'B/x' }).length, 0)
  assert.equal(catalog.list({ agent: 'A/x' }).length, 1)
  await assert.rejects(
    catalog.syncAgent('x', {
      models: async () => {
        throw new Error('offline')
      },
    }),
  )
  assert.equal(catalog.list().length, 1)
})

test('refresh errors stay diagnostic and closing cancels retries', async () => {
  const time = fakeClock(),
    errors = []
  const refresh = new ChannelRefresh((e) => errors.push(e), time)
  refresh.trigger('quota:x', async () => {
    throw new Error('synthetic failed probe')
  })
  await time.advance(0)
  await until(() => errors.length === 1)
  await refresh.models('x', async () => {
    throw new Error('synthetic failed models')
  })
  refresh.close()
  await time.advance(60000)
  // 模型同步首次失败只排重试、不写诊断；close 后重试被取消。
  assert.equal(errors.length, 1)
})
