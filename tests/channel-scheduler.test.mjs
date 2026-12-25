import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pluginNames, runtimePlugin } from '@agent-mesh/base'
import { CatalogManager } from '../packages/collab/models/lib/catalog.js'
import { buildModelMetaIndex, ModelMetaSource } from '../packages/collab/models/lib/pricing.js'
import { QuotaManager } from '../packages/collab/models/lib/quota.js'
import { validateConfig } from './config.mjs'
import { FixtureDriver, hostFixture, hostPlugins, link, node, operator, pluginResolver, tmpRoot } from './helpers.mjs'
import { modelMetaFixture } from './model-meta.mjs'

// 产品宿主清单里的额度声明，与守护装配时传给 QuotaManager 的相同。
const quotaRows = Object.fromEntries(pluginNames().map((name) => [name, runtimePlugin(name).quota ?? {}]))

test('CatalogManager normalizes models; context/pricing come only from official meta join', async () => {
  // 官方元数据桩：models.dev 形状的查找索引（经 ModelMetaSource 注入）
  const metaStub = {
    // 查询键为 kernel 归一后的合并键（真实 ModelMetaSource 的 lookup 同样按 canon 查）
    lookup: (id) => (id === 'gemini-2-5-pro-high' ? { officialName: 'Gemini 2.5 Pro', contextWindow: 1048576, inputUSD: 1.25, outputUSD: 10 } : null),
  }
  const catalog = new CatalogManager({ metaSource: metaStub })

  const efforts = [{ id: 'Host-Low', name: 'Low' }, { id: 'ultra' }]
  const m1 = catalog.normalizeModel({ id: 'gemini-2.5-pro-high', efforts, defaultEffort: 'Host-Low' }, 'one')
  assert.equal(m1.id, 'gemini-2.5-pro-high')
  assert.equal(Object.hasOwn(m1, 'reasoningEffort'), false)
  assert.deepEqual(m1.efforts, efforts)
  assert.equal(m1.defaultEffort, 'Host-Low')

  const m2 = catalog.normalizeModel({ id: 'claude-3-5-haiku-lite' }, 'one')
  assert.equal(Object.hasOwn(m2, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(m2, 'efforts'), false)
  assert.equal(Object.hasOwn(m2, 'defaultEffort'), false)

  const [joined, unknown] = await catalog.syncAgent('one', { models: async () => ({ models: [m1, m2] }) })
  assert.equal(catalog.snapshot().total, 2)
  // 命中官方目录：上下文与价格为官方数据，原名缺失时采用官方显示名
  assert.equal(joined.contextWindow, 1048576)
  assert.deepEqual(joined.pricing, { inputUSD: 1.25, outputUSD: 10 })
  // 未命中官方目录：字段如实为 null（展示「—」），不做名字猜测；raw 传入的 contextWindow 也不采用
  assert.equal(unknown.contextWindow, null)
  assert.equal(unknown.pricing, null)
})

test('ModelMetaSource builds index from models.dev api.json shape and retains its index on network failure', async () => {
  // Synthetic boundary data for canonicalization and optional metadata fields.
  const apiJson = {
    deepseek: {
      id: 'deepseek',
      name: 'DeepSeek',
      models: {
        'deepseek-v4.1-flash': {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          reasoning: true,
          limit: { context: 1048576, output: 393216 },
          cost: { input: 0.15, output: 0.6 },
          description: '快速的通用模型',
          release_date: '2026-10-01',
          family: 'deepseek-v4',
        },
      },
    },
    google: {
      id: 'google',
      name: 'Google',
      models: {
        'gemini-4-argon': { id: 'gemini-4-argon', name: 'Gemini 4 Argon', limit: { context: 1048576 }, cost: { input: 0, output: 0 } },
      },
    },
  }
  const index = buildModelMetaIndex(apiJson)
  assert.equal(index.size, 2)
  // 索引键为 canon(id)（`.`/`_` 归一为 `-`）
  assert.deepEqual(index.get('deepseek-v4-1-flash'), {
    officialName: 'DeepSeek V4.1 Flash',
    contextWindow: 1048576,
    inputUSD: 0.15,
    outputUSD: 0.6,
    reasoning: true,
    description: '快速的通用模型',
    releaseDate: '2026-10-01',
    family: 'deepseek-v4',
    provider: 'deepseek',
  })
  // 大小写与 `.`/`-` 写法归一查找；未命中为 null
  const src = new ModelMetaSource({ url: 'http://127.0.0.1:1/unused' })
  src.index = index
  assert.equal(src.lookup('DeepSeek-V4.1-Flash')?.contextWindow, 1048576)
  assert.equal(src.lookup('deepseek-v4-1-flash')?.contextWindow, 1048576)
  assert.equal(src.lookup('no-such-model'), null)
  // 同步失败（不可达端点）保留原索引并如实返回失败原因
  const failed = await src.sync()
  assert.equal(failed.ok, false)
  assert.equal(src.lookup('deepseek-v4.1-flash')?.inputUSD, 0.15)
})

test('ModelMetaSource pulls a recorded catalog over HTTP and restores it from disk', async (t) => {
  let requests = 0
  let available = true
  const server = createServer((_req, res) => {
    requests++
    res.writeHead(available ? 200 : 503, { 'content-type': 'application/json' })
    res.end(available ? JSON.stringify(modelMetaFixture) : '{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const options = {
    url: `http://127.0.0.1:${server.address().port}/api.json`,
    cachePath: join(tmpRoot(), 'models-dev.json'),
  }
  const source = new ModelMetaSource(options)
  assert.equal(source.lookup('deepseek-v4-flash'), null)
  assert.deepEqual(await source.sync(), { ok: true, count: 3 })
  const recorded = modelMetaFixture.deepseek.models['deepseek-v4-flash']
  const expected = source.lookup(recorded.id)
  assert.equal(expected.contextWindow, recorded.limit.context)
  assert.equal(expected.inputUSD, recorded.cost.input)
  assert.ok(source.lastSync > 0)
  const restored = new ModelMetaSource(options)
  assert.equal(requests, 1)
  assert.deepEqual(restored.lookup(recorded.id), expected)
  assert.equal(restored.lastSync, source.lastSync)
  available = false
  assert.deepEqual(await restored.sync(), { ok: false, reason: 'HTTP 503' })
  assert.equal(requests, 2)
  assert.deepEqual(restored.lookup(recorded.id), expected)
  assert.equal(restored.lastSync, source.lastSync)
  assert.deepEqual(new ModelMetaSource(options).lookup(recorded.id), expected)
})

test('QuotaManager tracks 429 rate limit cooldown correctly', () => {
  const quota = new QuotaManager({ cooldownSeconds: 1000 })

  assert.equal(quota.isCoolingDown('test/agent'), false)

  // Record 429
  quota.recordCooldown('test/agent', 500, 'HTTP 429 Too Many Requests')
  assert.equal(quota.isCoolingDown('test/agent'), true)

  assert.equal(quota.cooldowns.get('test/agent').reason, 'HTTP 429 Too Many Requests')
  assert.ok(quota.getCooldownSeconds('test/agent') > 0)
})

test('QuotaManager returns unknown instead of fabricated allowance for unlisted plugins and remote targets', async () => {
  const quota = new QuotaManager()

  // 本节点 agent 且插件未列入探测支持表：unknown，不伪造额度
  const local = await quota.getQuota('mac/custom', { plugin: 'custom' })
  assert.equal(local.status, 'unknown')
  assert.equal(local.allowance, null)
  assert.match(local.reason, /本地无探测通道/)

  // 远端目标（无配置）：本节点不代查
  const remote = await quota.getQuota('cloud/alpha', null)
  assert.equal(remote.status, 'unknown')
  assert.equal(remote.allowance, null)
  assert.match(remote.reason, /本地无探测通道/)

  // unknown 结果照常进缓存：TTL 内重复读取返回同一对象
  assert.equal(await quota.getQuota('cloud/alpha', null), remote)
})

test('probe support marks T3 DSH unsupported: no allowance, cached, below rate_limited', async () => {
  // T3 只登记一个探测入口，由入口返回 DSH ACP 的额度支持状态。
  assert.deepEqual(Object.fromEntries(Object.entries(quotaRows).map(([name, row]) => [name, row.support])), { caller: 'unsupported', t3: 'probeable' })
  // 调用方返回不支持的原因，接单插件按实例读取宿主额度。
  for (const row of Object.values(quotaRows)) assert.equal(typeof row.probe, 'function')

  const quota = new QuotaManager({ quotaRows })
  const q = await quota.getQuota('mac/dsh', { plugin: 't3', host: 'dsh' })
  assert.equal(q.status, 'unsupported')
  assert.equal(q.allowance, null)
  assert.equal(q.reason, 'DSH 的额度属于背后的模型服务，宿主本身没有额度')

  // unsupported 与 unknown 一样照常进缓存：TTL 内重复读取返回同一对象
  assert.equal(await quota.getQuota('mac/dsh', { plugin: 't3', host: 'dsh' }), q)

  // 冷却判断优先级不变：rate_limited 覆盖 unsupported（不做探测也不读缓存）
  quota.recordCooldown('mac/dsh', 500, 'HTTP 429 Too Many Requests')
  const limited = await quota.getQuota('mac/dsh', { plugin: 't3', host: 'dsh' })
  assert.equal(limited.status, 'rate_limited')
  assert.ok(limited.coolDownSeconds > 0)
  assert.equal(limited.allowance, null)
})

test('QuotaManager cooldown: record shape, exact seconds remaining and release after the window', async () => {
  const quota = new QuotaManager()
  const NOW = 1_761_600_000_000
  const real = Date.now
  Date.now = () => NOW
  try {
    // recordCooldown 返回 {until, reason, recordedAt}；未到期的冷却如实报剩余秒数
    assert.deepEqual(quota.recordCooldown('a/one', 240, 'HTTP 429 Too Many Requests'), {
      until: NOW + 240_000,
      reason: 'HTTP 429 Too Many Requests',
      recordedAt: NOW,
    })
    assert.equal(quota.getCooldownSeconds('a/one'), 240)
    assert.equal(quota.getCooldownSeconds('a/two'), 0)
    assert.equal(quota.isCoolingDown('a/two'), false)
    // 冷却中的 getQuota 直接如实 rate_limited，不做探测也不读缓存
    const limited = await quota.getQuota('a/one', { plugin: 'alpha' })
    assert.equal(limited.status, 'rate_limited')
    assert.equal(limited.coolDownSeconds, 240)
    // 窗口期满即释放：冷却记录清除、状态回 healthy
    Date.now = () => NOW + 241_000
    assert.equal(quota.isCoolingDown('a/one'), false)
    assert.equal(quota.getCooldownSeconds('a/one'), 0)
    assert.equal(quota.isCoolingDown('a/one'), false)
  } finally {
    Date.now = real
  }
})

test('QuotaManager takes probes from the quota rows and passes the agent config through', async () => {
  const calls = []
  const allowance = { type: 'subscription', windows: [] }
  const probe = async (...args) => {
    calls.push(args)
    return { ok: true, allowance }
  }
  const quota = new QuotaManager({ quotaRows: { ...quotaRows, alpha: { probe }, beta: {} } })
  assert.deepEqual(Object.keys(quota.probes).sort(), ['alpha', 'caller', 't3'])
  const config = { plugin: 'alpha' }
  assert.equal((await quota.getQuota('local/custom-name', config)).allowance, allowance)
  assert.deepEqual(calls, [['local/custom-name', config, quota.options]])
  assert.equal((await quota.getQuota('local/no-probe', { plugin: 'beta' })).reason, '本地无探测通道')
})

test('probe dispatch goes by explicit plugin; remote or unconfigured targets never probe locally', async () => {
  const quota = new QuotaManager()
  const probes = []
  quota.probes.alpha = async (_ref, config) => {
    probes.push([config.command, config.cwd])
    return {
      ok: true,
      allowance: {
        type: 'subscription',
        parsedAt: Date.now(),
        windows: [{ category: 'Gemini Models', window: '5h', remainingPercent: 90, usedPercent: 10, resetTime: '', resetAt: null }],
      },
    }
  }
  await quota.getQuota('cloud/alpha', null)
  assert.deepEqual(probes, [])
  // 显式插件名决定探测入口，核心原样传递配置。
  await quota.getQuota('mac/alpha', { plugin: 'alpha', command: '/usr/local/bin/alpha', cwd: '/Users/me/alpha-home' })
  await quota.getQuota('mac/agy2', { plugin: 'alpha' })
  assert.deepEqual(probes, [
    ['/usr/local/bin/alpha', '/Users/me/alpha-home'],
    [undefined, undefined],
  ])

  // 探测成功 → healthy
  const healthy = await quota.getQuota('mac/agy3', { plugin: 'alpha', cwd: '/tmp/alpha-home' })
  assert.equal(healthy.status, 'healthy')
  assert.deepEqual(probes[2], [undefined, '/tmp/alpha-home'])
})

test('quota.list merges peers while observe channels remains local', async (t) => {
  const a = await node(t, { drivers: new Map([['alpha', new FixtureDriver()]]), config: { scheduler: { cooldownSeconds: 77 } } })
  const b = await node(t, { drivers: new Map([['alpha', new FixtureDriver()]]), config: { nodeId: 'cloud-primary', alias: 'cloud' } })
  link(a, 'cloud', b, 'alpha')
  await a.ctx.meshDirectory.refresh()
  // 等待启动期后台 syncChannel 收敛并清缓存，使后续 quota.list 必走本次打桩探测
  await a.ctx.meshModels.syncChannel()
  a.ctx.meshModels.quota.cachedQuotas.clear()
  const probes = []
  a.ctx.meshModels.quota.probes.fake = async (_ref, config) => {
    probes.push([config.command, config.cwd])
    return { ok: false, reason: 'fixture probe failed' } // 模拟本机探测失败
  }

  // scheduler.cooldownSeconds 传给 QuotaManager
  assert.equal(a.ctx.meshModels.quota.cooldownSeconds, 77)

  const res = await a.host.command(operator, 'quota.list', {})
  // 本节点 agent：完整引用 test/alpha 命中配置，配置原样传给探测插件。
  // （macOS 会把 /var/folders 解析为 /private/var/folders，两侧都按 realpath 对齐）
  assert.deepEqual(probes, [[a.test.input.agents.alpha.command, realpathSync(a.test.input.agents.alpha.cwd)]])
  assert.equal(res.quotas['test/alpha'].status, 'unknown')
  assert.equal(res.quotas['test/alpha'].allowance, null)

  // 远端没有缓存时也返回 unknown，且不代为探测。
  assert.deepEqual(Object.keys(res.quotas), ['test/alpha', 'cloud/alpha'])
  assert.equal(res.quotas['cloud/alpha'].source, 'owner-report')

  // observe 的 channels 分区只含本节点 agents
  const channels = await a.host.observation.local('channels', {})
  assert.deepEqual(Object.keys(channels.quotas), ['test/alpha'])
})

test('channel.sync is operator-gated and returns the refreshed catalog snapshot', async (t) => {
  const d = new FixtureDriver()
  d.models = async () => ({ models: [{ id: 'fixture-model-a' }] })
  const n = await node(t, { drivers: new Map([['one', d]]) })
  await n.ctx.meshModels.syncChannel()

  // 非 operator 触发同步被拒：channel.sync 仅限 operator
  await assert.rejects(
    () => n.host.command({ id: 'session', deliveryMode: 'manual-inbox' }, 'channel.sync', {}),
    (err) => err.code === -32004 && /Operator command required/.test(err.message),
  )

  // operator 触发：先执行一次重新同步，再返回目录快照
  const startedAt = Date.now()
  const res = await n.host.command(operator, 'channel.sync', {})
  assert.equal(res.total, 1)
  assert.equal(res.models.length, res.total)
  assert.equal(res.models[0].id, 'fixture-model-a')
  assert.equal(res.models[0].channelAgent, 'one')
  // lastSync 在本次调用窗口内推进：证明返回前确实重新同步过
  assert.ok(res.lastSync >= startedAt)
  assert.equal(res.lastSync, n.ctx.meshModels.catalog.lastSync)
})

test('CatalogManager defaults syncIntervalMs to 15min, prunes removed models per host and preserves failed host models', async () => {
  const catalog = new CatalogManager()
  assert.equal(catalog.syncIntervalMs, 15 * 60 * 1000)

  let alphaModels = [{ id: 'alpha-old' }, { id: 'alpha-keep' }]
  let dshFail = false
  let dshModels = [{ id: 'dsh-v1' }]
  const drivers = {
    alpha: { models: async () => ({ models: alphaModels }) },
    dsh: {
      models: async () => {
        if (dshFail) throw new Error('dsh offline')
        return { models: dshModels }
      },
    },
  }
  const syncAll = () => Promise.allSettled(Object.entries(drivers).map(([id, driver]) => catalog.syncAgent(id, driver)))

  await syncAll()
  assert.deepEqual(
    catalog
      .list()
      .map((m) => `${m.channelAgent}:${m.id}`)
      .sort(),
    ['alpha:alpha-keep', 'alpha:alpha-old', 'dsh:dsh-v1'],
  )

  // 第二次同步：alpha 删掉 alpha-old 新增 alpha-new（必须 prune）；dsh 失败（必须保留 dsh-v1）
  alphaModels = [{ id: 'alpha-keep' }, { id: 'alpha-new' }]
  dshFail = true
  await syncAll()
  assert.deepEqual(
    catalog
      .list()
      .map((m) => `${m.channelAgent}:${m.id}`)
      .sort(),
    ['alpha:alpha-keep', 'alpha:alpha-new', 'dsh:dsh-v1'],
  )
  assert.ok(!catalog.list({ agent: 'alpha' }).some(({ id }) => id === 'alpha-old'))
})

test('QuotaManager defaults TTL to 15min, honors quotaCacheTtlMs, supports force re-probe while keeping cooldown priority', async () => {
  const qDefault = new QuotaManager()
  assert.equal(qDefault.cacheTtlMs, 15 * 60 * 1000)
  assert.equal(new QuotaManager({ quotaCacheTtlMs: 60000 }).cacheTtlMs, 60000)

  let probeCount = 0
  qDefault.probes.alpha = async () => {
    probeCount += 1
    return {
      ok: true,
      allowance: {
        type: 'subscription',
        parsedAt: Date.now(),
        windows: [{ category: 'Gemini', window: '5h', remainingPercent: 100 - probeCount, usedPercent: probeCount, resetTime: '', resetAt: null }],
      },
    }
  }

  const first = await qDefault.getQuota('local/alpha', { plugin: 'alpha' })
  assert.equal(probeCount, 1)
  assert.equal(first.allowance.windows[0].remainingPercent, 99)

  // TTL 内不传 force：命中缓存，不重探
  const cached = await qDefault.getQuota('local/alpha', { plugin: 'alpha' })
  assert.equal(probeCount, 1)
  assert.equal(cached, first)

  // force=true：跳过 TTL 重探并写回缓存
  const forced = await qDefault.getQuota('local/alpha', { plugin: 'alpha' }, { force: true })
  assert.equal(probeCount, 2)
  assert.equal(forced.allowance.windows[0].remainingPercent, 98)
  assert.equal(await qDefault.getQuota('local/alpha', { plugin: 'alpha' }), forced)
  assert.equal(probeCount, 2)

  // allQuotas 透传 force=true
  const allForced = await qDefault.allQuotas(['local/alpha'], { 'local/alpha': { plugin: 'alpha' } }, { force: true })
  assert.equal(probeCount, 3)
  assert.equal(allForced['local/alpha'].allowance.windows[0].remainingPercent, 97)

  // 冷却优先于 TTL 与 force=true：冷却中绝不触发探测
  qDefault.recordCooldown('local/alpha', 120, '429 cooldown')
  const cooling = await qDefault.getQuota('local/alpha', { plugin: 'alpha' }, { force: true })
  assert.equal(cooling.status, 'rate_limited')
  assert.equal(probeCount, 3)
})

test('QuotaManager probe-failure results cache 60s only; healthy/unsupported/structural-unknown keep full TTL; quotaFailureCacheTtlMs configurable', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  assert.equal(new QuotaManager().failureCacheTtlMs, 60000)

  // 1) 端口探测失败（ok:false 且非 unsupported）：59s 内命中缓存不重探，61s 后重探
  const q = new QuotaManager()
  let codexCalls = 0
  q.probes.t3 = async () => {
    codexCalls += 1
    return { ok: false, reason: '网络失败：请求超时（10000ms）' }
  }
  const fail1 = await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal(fail1.status, 'unknown')
  assert.equal(codexCalls, 1)
  now += 59_000
  await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal(codexCalls, 1)
  now += 2_000
  const fail2 = await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal(fail2.status, 'unknown')
  assert.equal(codexCalls, 2)

  // 2) healthy：61s 仍命中缓存，15min 后才重探
  const qh = new QuotaManager()
  let alphaCalls = 0
  qh.probes.alpha = async () => {
    alphaCalls += 1
    return {
      ok: true,
      allowance: {
        type: 'subscription',
        parsedAt: Date.now(),
        windows: [{ category: 'Gemini', window: '5h', remainingPercent: 99, usedPercent: 1, resetTime: '', resetAt: null }],
      },
    }
  }
  const healthy = await qh.getQuota('local/alpha', { plugin: 'alpha' })
  assert.equal(healthy.status, 'healthy')
  assert.equal(alphaCalls, 1)
  now += 61_000
  assert.equal(await qh.getQuota('local/alpha', { plugin: 'alpha' }), healthy)
  assert.equal(alphaCalls, 1)
  now += 15 * 60_000
  await qh.getQuota('local/alpha', { plugin: 'alpha' })
  assert.equal(alphaCalls, 2)

  // 3) unsupported 不算失败：support 分支与端口返回 unsupported 各一，61s 仍命中缓存
  const qu = new QuotaManager({ quotaRows: { none: { support: 'unsupported' } } })
  const unsupSupport = await qu.getQuota('local/mcp', { plugin: 'none' })
  assert.equal(unsupSupport.status, 'unsupported')
  now += 61_000
  assert.equal(await qu.getQuota('local/mcp', { plugin: 'none' }), unsupSupport)

  let unsupProbeCalls = 0
  qu.probes.t3 = async () => {
    unsupProbeCalls += 1
    return { ok: false, unsupported: true, reason: '该宿主无额度概念' }
  }
  const unsupProbe = await qu.getQuota('local/codex', { plugin: 't3' })
  assert.equal(unsupProbe.status, 'unsupported')
  now += 61_000
  assert.equal(await qu.getQuota('local/codex', { plugin: 't3' }), unsupProbe)
  assert.equal(unsupProbeCalls, 1)

  // 4) 「本地无探测通道」结构性 unknown：61s 仍命中缓存
  const qs = new QuotaManager()
  const structural = await qs.getQuota('local/custom', { plugin: 'custom' })
  assert.equal(structural.status, 'unknown')
  now += 61_000
  assert.equal(await qs.getQuota('local/custom', { plugin: 'custom' }), structural)

  // 5) quotaFailureCacheTtlMs 可配置：5000ms，6s 后重探
  const qc = new QuotaManager({ quotaFailureCacheTtlMs: 5000 })
  assert.equal(qc.failureCacheTtlMs, 5000)
  let cCalls = 0
  qc.probes.t3 = async () => {
    cCalls += 1
    return { ok: false, reason: '网络失败' }
  }
  await qc.getQuota('local/codex', { plugin: 't3' })
  now += 6_000
  await qc.getQuota('local/codex', { plugin: 't3' })
  assert.equal(cCalls, 2)
})

test('QuotaManager passes a stale probe result through as last-known-good with the short TTL, never as lastGood; a refresh restores normal caching', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const allowance = {
    type: 'subscription',
    parsedAt: now - 20 * 60_000,
    windows: [
      { window: '5h', remainingPercent: 89, resetAt: now + 20 * 60_000 },
      { window: 'weekly', remainingPercent: 74, resetAt: now + 86400_000 },
    ],
  }
  const q = new QuotaManager()
  let calls = 0
  q.probes.t3 = async () => {
    calls += 1
    return { ok: true, allowance, stale: true, reason: 'T3 额度缓存 20 分钟未刷新，显示上次有效值' }
  }
  // 1) 宿主缓存的旧值：healthy + stale + reason，不写 lastGood
  const stale = await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal(stale.status, 'healthy')
  assert.equal(stale.stale, true)
  assert.equal(stale.reason, 'T3 额度缓存 20 分钟未刷新，显示上次有效值')
  assert.equal(q.lastGood.has('local/codex'), false)
  // 2) 短 TTL：59s 内命中缓存，61s 后重探
  assert.equal(q.cachedQuotas.get('local/codex').ttl, Math.min(q.failureCacheTtlMs, q.cacheTtlMs))
  now += 59_000
  assert.equal(await q.getQuota('local/codex', { plugin: 't3' }), stale)
  assert.equal(calls, 1)
  now += 2_000
  await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal(calls, 2)
  // 3) 宿主刷新后回到正常值：不带 stale，按完整 TTL 缓存并写入 lastGood
  now += 61_000
  q.probes.t3 = async () => ({ ok: true, allowance: { ...allowance, parsedAt: now } })
  const fresh = await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal('stale' in fresh, false)
  assert.equal(q.cachedQuotas.get('local/codex').ttl, q.cacheTtlMs)
  assert.equal(q.lastGood.get('local/codex'), fresh)
  now += 61_000
  assert.equal(await q.getQuota('local/codex', { plugin: 't3' }), fresh)
  // 4) 之后的探测失败沿用 lastGood 里那条正常值，而不是先前的旧值
  now += 15 * 60_000
  q.probes.t3 = async () => ({ ok: false, reason: '网络失败' })
  const fallback = await q.getQuota('local/codex', { plugin: 't3' })
  assert.equal(fallback.status, 'healthy')
  assert.equal(fallback.stale, true)
  assert.match(fallback.reason, /^沿用上次探测结果（本次失败：网络失败）$/)
  assert.equal(fallback.allowance.parsedAt, fresh.allowance.parsedAt)
})

test('syncChannel and channel.sync share a singleflight promise and refresh catalog, meta and quota concurrently', async (t) => {
  let modelCalls = 0
  let releaseGate
  const gate = new Promise((resolve) => {
    releaseGate = resolve
  })
  const d = new FixtureDriver()
  d.models = async () => {
    modelCalls += 1
    await gate
    return { models: [{ id: `m-${modelCalls}`, default: true }] }
  }

  const n = await node(t, {
    drivers: new Map([['one', d]]),
    config: { channel: { modelMeta: { url: 'http://127.0.0.1:1/', timeoutMs: 200 } } },
  })
  // 放行启动期的首次同步并等待收敛
  releaseGate()
  await n.ctx.meshModels.syncChannel()

  // 准备受控慢同步：验证并发调用 syncChannel 与 command('channel.sync') 只跑一轮
  let releaseRound2
  const gate2 = new Promise((resolve) => {
    releaseRound2 = resolve
  })
  let round2ModelCalls = 0
  let round2MetaCalls = 0
  let round2QuotaForceCalls = 0
  d.models = async () => {
    round2ModelCalls += 1
    await gate2
    return { models: [{ id: 'fresh-model', default: true }] }
  }
  n.ctx.meshModels.modelMeta.sync = async () => {
    round2MetaCalls += 1
    await gate2
    return { ok: true, count: 0 }
  }
  n.ctx.meshModels.quota.probes.fake = async () => {
    round2QuotaForceCalls += 1
    await gate2
    return { ok: false, reason: 'fixture probe failed' }
  }

  const p1 = n.ctx.meshModels.syncChannel()
  const p2 = n.ctx.meshModels.syncChannel()
  const p3 = n.host.command(operator, 'channel.sync', {})
  assert.equal(p1, p2)

  releaseRound2()
  const [, , snap] = await Promise.all([p1, p2, p3])
  assert.equal(round2ModelCalls, 1)
  assert.equal(round2MetaCalls, 1)
  assert.equal(round2QuotaForceCalls, 1)
  assert.equal(snap.models[0].id, 'fresh-model')
})

test('config validation covers channel.syncIntervalMs and channel.quotaCacheTtlMs', () => {
  const base = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'node-test',
    alias: 'test',
    stateDir: join(tmpdir(), 'mesh-channel-config-test'),
    listen: { host: '127.0.0.1', port: 9900 },
    agents: { one: { plugin: 'fake', cwd: tmpdir() } },
  }

  // 未配置 channel 时不往顶层注入空对象
  const noChannel = validateConfig(base, process.env, { plugins: pluginResolver() })
  assert.equal('channel' in noChannel, false)

  // 配置空 channel 对象时补齐 15min 默认值
  const withEmptyChannel = validateConfig({ ...base, channel: {} }, process.env, { plugins: pluginResolver() })
  assert.equal(withEmptyChannel.channel.syncIntervalMs, 900000)
  assert.equal(withEmptyChannel.channel.quotaCacheTtlMs, 900000)

  const custom = validateConfig({ ...base, channel: { syncIntervalMs: 60000, quotaCacheTtlMs: 120000 } }, process.env, { plugins: pluginResolver() })
  assert.equal(custom.channel.syncIntervalMs, 60000)
  assert.equal(custom.channel.quotaCacheTtlMs, 120000)

  // 非法形状与越界拒绝
  assert.equal(validateConfig({ ...base, channel: {} }, process.env, { plugins: pluginResolver() }).channel.remoteSyncIntervalMs, 300000)
  for (const value of [1000, 86400000])
    assert.equal(
      validateConfig({ ...base, channel: { remoteSyncIntervalMs: value } }, process.env, { plugins: pluginResolver() }).channel.remoteSyncIntervalMs,
      value,
    )
  for (const value of [999, 86400001, 1.5, '1000'])
    assert.throws(() => validateConfig({ ...base, channel: { remoteSyncIntervalMs: value } }, process.env, { plugins: pluginResolver() }), /integer/)
  assert.throws(() => validateConfig({ ...base, channel: 'bad' }, process.env, { plugins: pluginResolver() }), /channel must be an object/)
  assert.throws(
    () => validateConfig({ ...base, channel: { syncIntervalMs: 500 } }, process.env, { plugins: pluginResolver() }),
    /integer must be 1000\.\.86400000/,
  )
  assert.throws(
    () => validateConfig({ ...base, channel: { syncIntervalMs: 86400001 } }, process.env, { plugins: pluginResolver() }),
    /integer must be 1000\.\.86400000/,
  )
  assert.throws(
    () => validateConfig({ ...base, channel: { quotaCacheTtlMs: 999 } }, process.env, { plugins: pluginResolver() }),
    /integer must be 1000\.\.86400000/,
  )
  assert.throws(
    () => validateConfig({ ...base, channel: { cacheTtlMs: 1000 } }, process.env, { plugins: pluginResolver() }),
    /channel\.cacheTtlMs is not supported/,
  )

  // quotaFailureCacheTtlMs：缺省补 60000，合法值保留，越界拒绝
  assert.equal(validateConfig({ ...base, channel: {} }, process.env, { plugins: pluginResolver() }).channel.quotaFailureCacheTtlMs, 60000)
  assert.equal(
    validateConfig({ ...base, channel: { quotaFailureCacheTtlMs: 120000 } }, process.env, { plugins: pluginResolver() }).channel.quotaFailureCacheTtlMs,
    120000,
  )
  assert.throws(
    () => validateConfig({ ...base, channel: { quotaFailureCacheTtlMs: 999 } }, process.env, { plugins: pluginResolver() }),
    /integer must be 1000\.\.86400000/,
  )
})

test('the models plugin wires every host manifest prober into quota.probes', async (t) => {
  const { ctx } = await hostFixture(t, { plugins: hostPlugins, config: { agents: { one: { plugin: 'caller', connector: 'one' } } } })
  for (const [plugin, { probe }] of Object.entries(quotaRows)) assert.equal(ctx.meshModels.quota.probes[plugin], probe, `缺少 ${plugin} 的额度探测`)
})
