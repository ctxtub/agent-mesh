import assert from 'node:assert/strict'
import test from 'node:test'
import { provide } from '@agent-mesh/host'
import { NodeInfo } from '@agent-mesh/host/node'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { compactEnvelope } from '../packages/collab/delegation/lib/envelope.js'
import { $decisionFetch } from '../packages/collab/dispatch/lib/api.js'
import {
  buildFailureRequest,
  FAILURE_CAUSES,
  FAILURE_MESSAGE_CHARS,
  judgeFailure,
  QUOTA_UNMATCHED_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
} from '../packages/collab/dispatch/lib/failure-judge.js'
import { DISPATCH_RETAIN } from '../packages/collab/dispatch/lib/scheduler.js'
import { HOST_FAULT_LADDER_MS, QuotaManager } from '../packages/collab/models/lib/quota.js'
import { fakeJev, GEMINI, input, ports, week } from './fixtures/failure-judge-fixture.mjs'
import { FixtureDriver, node, operator, request, until } from './helpers.mjs'

test('buildFailureRequest：一道 choice 题 cause，五类说明，原话过长保留开头与结尾', () => {
  const req = buildFailureRequest({ agent: 'cloud/alpha', model: 'm', message: `ERR${'x'.repeat(5000)}FINAL-REPORT`, hostError: 'h', quotaText: 'q' })
  assert.deepEqual(Object.keys(req.questions), ['cause'])
  assert.equal(req.questions.cause.type, 'choice')
  assert.deepEqual(Object.keys(req.questions.cause.criteria), [...FAILURE_CAUSES])
  assert.match(req.questions.cause.instructions, /failure/)
  assert.ok(req.state.failure.startsWith('ERR') && req.state.failure.endsWith('FINAL-REPORT'))
  assert.ok(req.state.failure.length < FAILURE_MESSAGE_CHARS + 40)
  assert.equal(buildFailureRequest({ agent: 'a', model: null, message: 'short' }).state.failure, 'short')
  assert.deepEqual([req.state.agent, req.state.model, req.state.hostError, req.state.quota], ['cloud/alpha', 'm', 'h', 'q'])
})

test('quota：对得上窗口，冷却该窗口下所有模型到 resetAt；对不上只冷却该模型 1 小时', async () => {
  const resetAt = Date.now() + 158 * 3600_000
  const jev = fakeJev('quota')
  const quota = new QuotaManager()
  const j = await judgeFailure(ports(jev.fetch, { quota, allowance: week(resetAt) }), input())
  assert.equal(j.cause, 'quota')
  assert.deepEqual(j.cooldown, { scope: 'model', models: [...GEMINI].sort(), until: resetAt })
  assert.match(jev.calls[0].state.quota, /Gemini Models weekly：剩余 0%/, '材料带对应额度窗口')
  assert.equal(quota.cooldownFor('cloud/alpha'), null, '不传模型不受模型范围冷却影响')
  assert.equal(quota.cooldownFor('cloud/alpha', GEMINI[1]).kind, 'quota')
  assert.equal(quota.cooldownFor('cloud/alpha', 'claude-x'), null)
  assert.match(quota.cooldownFor('cloud/alpha', GEMINI[0]).reason, /额度用尽：Gemini Models weekly/)

  // 对不上：模型没有 quotaScope 对应的窗口（窗口分类不同）
  const q2 = new QuotaManager()
  const before = Date.now()
  const j2 = await judgeFailure(
    ports(jev.fetch, { quota: q2, allowance: { type: 'subscription', windows: [{ category: 'Other', window: '5h', remainingPercent: 0, resetAt }] } }),
    input(),
  )
  assert.deepEqual([j2.cooldown.scope, j2.cooldown.models], ['model', [GEMINI[0]]])
  assert.ok(j2.cooldown.until >= before + QUOTA_UNMATCHED_COOLDOWN_MS && j2.cooldown.until <= Date.now() + QUOTA_UNMATCHED_COOLDOWN_MS)
  assert.equal(q2.cooldownFor('cloud/alpha', GEMINI[1]), null)

  // 冷却按原始 id 记，原因里写模型名
  const id = '["gateway","deepseek-v4.1-flash"]'
  const { cooldown } = await judgeFailure(ports(jev.fetch, { quota: q2 }), input({ model: id }))
  assert.deepEqual(cooldown.models, [id])
  assert.match(q2.cooldownFor('cloud/alpha', id).reason, /：deepseek-v4\.1-flash$/)
})

// provenance: real — 宿主报错的原话，请求编号已替换。
const quotaHostError =
  '429 您的使用量已超出频率限制，将在 2026-11-25 04:25:41 UTC+8 重置，您也可以切换其他模型继续使用。 (00000000000000000000000000000001/00000000-0000-4000-8000-000000000001)'
// provenance: real — 宿主报错的原话，请求编号已替换。
const quotaWithoutReset =
  '429 额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://example.com/profile/usage  (00000000000000000000000000000002/00000000-0000-4000-8000-000000000002)'

test('quota：同一次请求抽取原话里的重置时间，并按范围和优先级采用', async (t) => {
  const iso = '2026-11-24T20:25:41.000Z'
  const resetAt = Date.parse(iso)
  const day = 24 * 3600_000
  const now = resetAt - 4 * 3600_000
  for (const { name, at = now, choice = iso, error = quotaHostError, allowance, until, source, cause = 'quota' } of [
    { name: '未来时间', until: resetAt, source: 'host_error' },
    { name: '恰好七天', at: resetAt - 7 * day, until: resetAt, source: 'host_error' },
    { name: '恰好当前', at: resetAt, source: 'fallback' },
    { name: '已过去', at: resetAt + 1, source: 'fallback' },
    { name: '超过七天', at: resetAt - 7 * day - 1, source: 'fallback' },
    { name: '选无', choice: 'none', source: 'fallback' },
    { name: '原话无时间', error: quotaWithoutReset, source: 'fallback' },
    { name: '窗口优先', allowance: week(now + day), until: now + day },
    { name: '非额度原因', cause: 'task' },
  ]) {
    await t.test(name, async () => {
      const jev = fakeJev(cause, choice)
      const quota = new QuotaManager()
      const judgement = await judgeFailure(ports(jev.fetch, { quota, allowance, now: () => at }), input({ message: '', hostError: error }))
      assert.equal(jev.calls.length, 1)
      assert.equal(jev.calls[0].state.hostError, error)
      const question = jev.calls[0].questions.resetAt
      if (error === quotaHostError) {
        assert.equal(question.type, 'choice')
        assert.deepEqual(Object.keys(question.criteria), ['none', iso])
      } else assert.equal(question, undefined)
      if (cause !== 'quota') {
        assert.equal(judgement.cooldown, null)
        return
      }
      assert.equal(judgement.cooldown.until, until ?? at + QUOTA_UNMATCHED_COOLDOWN_MS)
      assert.equal(judgement.cooldown.source, source)
      assert.deepEqual(judgement.cooldown.models, allowance ? [...GEMINI].sort() : [GEMINI[0]])
    })
  }
})

test('transient：冷却该模型 5 分钟；task 与 false_alarm 不冷却', async () => {
  const quota = new QuotaManager()
  const before = Date.now()
  const j = await judgeFailure(ports(fakeJev('transient').fetch, { quota }), input({ message: '503 overloaded' }))
  assert.equal(j.cooldown.scope, 'model')
  assert.ok(j.cooldown.until >= before + TRANSIENT_COOLDOWN_MS && j.cooldown.until <= Date.now() + TRANSIENT_COOLDOWN_MS)
  assert.equal(quota.cooldownFor('cloud/alpha', GEMINI[0]).kind, 'transient')
  for (const cause of ['task', 'false_alarm']) {
    const q = new QuotaManager()
    const r = await judgeFailure(ports(fakeJev(cause).fetch, { quota: q }), input({ message: 'considered high risk' }))
    assert.equal(r.cause, cause)
    assert.equal(r.cooldown, null)
    assert.deepEqual(q.cooldownsOf('cloud/alpha'), [])
  }
})

test('host_fault：整个 Agent 逐级 5/15/60/60 分钟，成功清零；到期自动解除', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const quota = new QuotaManager()
  const p = ports(fakeJev('host_fault').fetch, { quota })
  const seen = []
  for (let i = 0; i < 4; i++) seen.push((await judgeFailure(p, input({ message: 'Runtime process has disappeared' }))).cooldown.until - Date.now())
  assert.deepEqual(seen, [...HOST_FAULT_LADDER_MS, HOST_FAULT_LADDER_MS[2]])
  const c = quota.cooldownFor('cloud/alpha', 'any-model')
  assert.deepEqual([c.scope, c.kind, c.reason], ['agent', 'host_fault', '宿主或机器异常（第 4 次）'])
  quota.clearFaults('cloud/alpha')
  assert.equal((await judgeFailure(p, input())).cooldown.until - Date.now(), HOST_FAULT_LADDER_MS[0], '成功一次后从 5 分钟重新计')
  t.mock.timers.tick(HOST_FAULT_LADDER_MS[0] - 1)
  assert.ok(quota.cooldownFor('cloud/alpha'))
  t.mock.timers.tick(1)
  assert.equal(quota.cooldownFor('cloud/alpha'), null)
  assert.deepEqual(quota.cooldownsOf('cloud/alpha'), [])
})

test('Jev 调不通：抛原始错误，不冷却', async () => {
  const quota = new QuotaManager()
  const fail = async () => ({ ok: false, status: 503, text: async () => 'upstream down' })
  await assert.rejects(
    () => judgeFailure(ports(fail, { quota }), input()),
    (e) => e.message === 'HTTP 503: upstream down',
  )
  assert.deepEqual(quota.cooldownsOf('cloud/alpha'), [])
})

test('cooldownsOf 形状：429 为 rate_limit，与失败判定冷却并列', () => {
  const q = new QuotaManager()
  q.recordCooldown('a/x', 60, 'Rate limited (429)')
  q.recordJudged('a/x', { scope: 'model', models: ['m2', 'm1'], kind: 'quota', until: Date.now() + 1000, reason: '额度用尽' })
  const list = q.cooldownsOf('a/x')
  assert.deepEqual(list.map((c) => c.kind).sort(), ['quota', 'rate_limit'])
  assert.deepEqual(
    list.find((c) => c.kind === 'rate_limit'),
    { scope: 'agent', kind: 'rate_limit', until: list.find((c) => c.kind === 'rate_limit').until, reason: 'Rate limited (429)' },
  )
  assert.deepEqual(list.find((c) => c.kind === 'quota').models, ['m1', 'm2'])
  assert.deepEqual(q.cooldownsOf('a/none'), [])
})

async function failingNode(t, cause, fetch) {
  const jev = fakeJev(cause)
  const failing = new FixtureDriver(async () => ({ state: 'failed', text: 'boom', hostError: 'Runtime process has disappeared' }))
  failing.models = async () => ({ models: [{ id: 'fx-a', default: true }] })
  const n = await node(t, {
    drivers: new Map([
      ['one', failing],
      ['two', new FixtureDriver()],
    ]),
    config: { scheduler: { decision: { apiKey: 'test-key-1234567890' } } },
    ports: [provide($decisionFetch, fetch ?? jev.fetch)],
  })
  await n.ctx.meshModels.syncChannel()
  return { n, jev }
}

test('接线：本机任务 FAILED 后台判定，写 metadata.failureJudgement 并冷却；成功清零计数；cooldowns 进 agents.list 与 info', async (t) => {
  const { n, jev } = await failingNode(t, 'host_fault')
  const send = async () => (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request())).task
  const t1 = await send()
  const row = await until(() => {
    const r = n.store.task(t1.id)
    return r.value.metadata?.failureJudgement && r
  })
  const fj = row.value.metadata.failureJudgement
  assert.equal(fj.cause, 'host_fault')
  assert.deepEqual(Object.keys(fj).sort(), ['cause', 'confidence', 'cooldown', 'judgedAt', 'model', 'probabilities'])
  assert.equal(fj.cooldown.scope, 'agent')
  assert.deepEqual(Object.keys(fj.probabilities), [...FAILURE_CAUSES])
  assert.equal(jev.calls.length, 1)
  assert.equal(jev.calls[0].state.agent, 'test/one')
  assert.match(jev.calls[0].state.failure, /boom/)
  assert.equal(jev.calls[0].state.hostError, 'Runtime process has disappeared')
  // 对外：agents.list 条目、info 段 agents
  const list = await n.host.command(operator, 'agents.list', {})
  assert.deepEqual(
    list.agents.find((a) => a.ref === 'test/one').cooldowns.map((c) => [c.scope, c.kind]),
    [['agent', 'host_fault']],
  )
  assert.deepEqual(list.agents.find((a) => a.ref === 'test/two').cooldowns, [])
  const info = await n.host.observation.local('info', {})
  assert.equal(info.agents.find((a) => a.agentId === 'test/one').cooldowns[0].kind, 'host_fault')
  // 调度过滤读到的冷却
  assert.equal(n.ctx.meshModels.cooldownFor('test/one', 'fx-a').kind, 'host_fault')
  assert.equal(n.ctx.meshModels.cooldownFor('test/two'), null)
  // 连续第二次失败升级到 15 分钟；然后 two 之外 one 上有任务成功就清零
  const t2 = await send()
  await until(() => n.store.task(t2.id).value.metadata?.failureJudgement)
  assert.equal(n.ctx.meshModels.quota.faultCounts.get('test/one'), 2)
  n.ctx.meshDrivers.get('one').run = async () => ({ state: 'completed', text: 'ok' })
  const t3 = await send()
  await until(() => n.store.task(t3.id).state.endsWith('COMPLETED'))
  await until(() => !n.ctx.meshModels.quota.faultCounts.has('test/one'))
})

test('接线：Jev 失败只写诊断，任务行无判定、无冷却；未配置 decision 不判断', async (t) => {
  const { n } = await failingNode(t, 'host_fault', async () => ({ ok: false, status: 500, text: async () => 'down' }))
  const task = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request())).task
  await until(() => n.store.task(task.id).state.endsWith('FAILED'))
  await until(() => n.store.all('diagnostics').some((d) => /HTTP 500: down/.test(d.error)))
  assert.equal(n.store.task(task.id).value.metadata.failureJudgement, undefined)
  assert.deepEqual(n.ctx.meshModels.quota.cooldownsOf('test/one'), [])

  const plain = await node(t, { drivers: new Map([['one', new FixtureDriver(async () => ({ state: 'failed', text: 'x' }))]]) })
  const p = (await plain.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request())).task
  await until(() => plain.store.task(p.id).state.endsWith('FAILED'))
  assert.equal(plain.ctx.meshDispatch.scheduler, null)
  assert.deepEqual(plain.ctx.meshModels.quota.cooldownsOf('test/one'), [])
})

test('远端 Agent 的冷却随同步到达，调度过滤读同步来的数据；过期与脏条目被丢弃', async (t) => {
  const { n } = await failingNode(t, 'task')
  const until_ = Date.now() + 60_000
  n.ctx.meshDirectory.cache.set('peer', {
    mesh: { nodeId: 'peer', alias: 'peer-node' },
    agents: [
      {
        agentRef: { nodeId: 'peer', agentId: 'codex' },
        cooldowns: [
          { scope: 'model', models: ['m1'], kind: 'quota', until: until_, reason: '额度用尽' },
          { scope: 'agent', kind: 'transient', until: Date.now() - 1, reason: '已过期' },
        ],
      },
    ],
    checkedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  })
  assert.equal(n.ctx.meshModels.cooldownFor('peer-node/codex'), null, '模型范围冷却不影响整个 Agent')
  assert.equal(n.ctx.meshModels.cooldownFor('peer-node/codex', 'm1').kind, 'quota')
  assert.equal(n.ctx.meshModels.cooldownFor('peer-node/codex', 'm2'), null)
  const remote = (await n.host.command(operator, 'agents.list', {})).agents.find((a) => a.ref === 'peer-node/codex')
  assert.deepEqual(
    remote.cooldowns.map((c) => c.kind),
    ['quota'],
  )
  // 调度器的端口就是这个入口
  assert.equal(n.ctx.meshDispatch.scheduler.options.cooldownFor('peer-node/codex', 'm1').kind, 'quota')
})

test('任务读取与委派记录透传 failureJudgement（精简快照保留；终态后补写能刷新委派记录）', () => {
  const fj = { cause: 'quota', judgedAt: 1 }
  const env = compactEnvelope({
    task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_FAILED' }, metadata: { failureCode: 'X', failureJudgement: fj, other: 1 } },
  })
  assert.deepEqual(env.task.metadata, { failureCode: 'X', failureJudgement: fj })
})

test('终态后补写的 failureJudgement 经 task.get 刷新到发起方的委派记录', async (t) => {
  const { n } = await failingNode(t, 'task')
  const failed = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request())).task
  await until(() => n.store.task(failed.id).value.metadata?.failureJudgement)
  const d = n.ctx.meshDelegations
  // 模拟发起方：先看到没有判定的终态快照，再读到带判定的同一个终态
  const base = structuredClone(n.store.task(failed.id).value)
  delete base.metadata.failureJudgement
  const rec = { id: 'd1', phase: 'watching', remoteTaskId: base.id, remoteContextId: base.contextId, task: null, target: {}, conversation: {} }
  n.store.put('delegations', 'd1', rec)
  d.update('d1', { task: base }, { poll: true })
  assert.equal(n.store.get('delegations', 'd1').task.metadata.failureJudgement, undefined)
  d.update('d1', { task: n.store.task(failed.id).value }, { poll: true })
  assert.equal(n.store.get('delegations', 'd1').task.metadata.failureJudgement.cause, 'task')
  n.store.put('dispatch', 'decision', { id: 'decision', at: Date.now(), delegationId: 'd1' })
  const observed = await n.host.observation.local('dispatch', { limit: 1 })
  assert.equal(observed.items[0].delegation.failureJudgement.cause, 'task')
})

test('委派失败后延迟 15 秒只补拉一次判定，其他终态不触发', async (t) => {
  for (const [state, returnsJudgement, calls] of [
    [S.FAILED, true, 1],
    [S.FAILED, false, 1],
    [S.COMPLETED, true, 0],
    [S.CANCELED, true, 0],
  ]) {
    await t.test(`${state} 提供判定=${returnsJudgement}`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 10, 26) })
      const store = new Store(':memory:')
      const localRpc = t.mock.fn(async () => (returnsJudgement ? { ...snapshot, metadata: { failureJudgement: judgement } } : snapshot))
      const onFinished = t.mock.fn()
      const config = { nodeId: 'local' }
      const delegation = new Delegations({ store, safe: String, onFinished, config, node: new NodeInfo(config), localRpc })
      const snapshot = { id: 'task', contextId: 'c', status: { state, timestamp: new Date().toISOString() } }
      const judgement = { cause: 'quota', judgedAt: Date.now() + 5000 }
      t.after(async () => {
        await delegation.close()
        store.close()
      })
      store.put('delegations', 'd', {
        id: 'd',
        phase: 'watching',
        scope: 'origin',
        target: { nodeId: 'local', agentId: 'one' },
        remoteTaskId: snapshot.id,
        remoteContextId: snapshot.contextId,
      })
      const get = () => store.get('delegations', 'd')
      delegation.update('d', { task: snapshot })
      delegation.update('d', { task: snapshot })
      const settled = get()
      const tick = async (ms) => {
        t.mock.timers.tick(ms)
        await Promise.all([...delegation.operations])
      }
      await tick(14_999)
      assert.equal(get().task.metadata?.failureJudgement, undefined)
      assert.equal(localRpc.mock.callCount(), 0)
      await tick(1)
      assert.deepEqual(get().task.metadata?.failureJudgement, state === S.FAILED && returnsJudgement ? judgement : undefined)
      assert.equal(get().lastActivityAt, settled.lastActivityAt)
      delegation.update('d', { task: snapshot })
      await tick(60_000)
      assert.equal(localRpc.mock.callCount(), calls)
      assert.equal(onFinished.mock.callCount(), 1)
      assert.equal(get().lastActivityAt, settled.lastActivityAt)
      assert.deepEqual(get().task.metadata?.failureJudgement, state === S.FAILED && returnsJudgement ? judgement : undefined)
    })
  }
})

test('dispatch 桶只保留最近 DISPATCH_RETAIN 条；观察段按页读，不再全量解析', async (t) => {
  const n = await node(t, { drivers: new Map([['one', new FixtureDriver()]]) })
  const { store } = n
  const total = DISPATCH_RETAIN + 5
  for (let i = 0; i < total; i++)
    store.put('dispatch', `k${String(i).padStart(5, '0')}`, { id: `k${i}`, at: 1000 + i, task: `任务 ${i}`, candidates: [], filtered: [] })
  store.kvTrim('dispatch', 'at', DISPATCH_RETAIN)
  assert.equal(store.all('dispatch').length, DISPATCH_RETAIN)
  assert.equal(store.get('dispatch', 'k00004'), undefined, '最旧的被淘汰')
  assert.ok(store.get('dispatch', 'k00005'))
  const page = await n.host.observation.local('dispatch', { limit: 3, offset: 1 })
  assert.equal(page.total, DISPATCH_RETAIN)
  assert.deepEqual(
    page.items.map((r) => r.id),
    [`k${total - 2}`, `k${total - 3}`, `k${total - 4}`],
  )
  assert.equal(page.nextOffset, 4)
  assert.equal((await n.host.observation.local('dispatch', { since: 1000 + total - 2 })).total, 2)
  assert.equal((await n.host.observation.local('dispatch', { q: '任务 2004' })).total, 1)
  // 调度器写入时同样淘汰
  const rec = { id: 'x', at: 1, task: 't' }
  store.put('dispatch', 'zzz', rec)
  store.kvTrim('dispatch', 'at', DISPATCH_RETAIN)
  assert.equal(store.get('dispatch', 'zzz'), undefined, 'at 最小的被淘汰')
})
