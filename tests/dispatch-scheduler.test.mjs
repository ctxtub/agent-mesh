import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { provide } from '@agent-mesh/host'
import { $decisionFetch } from '../packages/collab/dispatch/lib/api.js'
import { validateSchedulerPolicy } from '../packages/collab/dispatch/lib/config.js'
import { DECISION_MAX_CHOICES, DecisionClient } from '../packages/collab/dispatch/lib/decision.js'
import { createDecisionClient, DRY_RUN_TTL_MS, RECORD_MODEL_TOP, RECORD_TASK_CHARS } from '../packages/collab/dispatch/lib/scheduler.js'
import {
  buildAgentStep,
  buildModelStep,
  buildNodeStep,
  difficultyOf,
  modelQuota,
  modelText,
  quotaSummary,
  reasonText,
  TASK_STATE_CHARS,
  truncateModels,
} from '../packages/collab/dispatch/lib/steps.js'
import { CatalogManager } from '../packages/collab/models/lib/catalog.js'
import { buildModelMetaIndex } from '../packages/collab/models/lib/pricing.js'
import { QuotaManager } from '../packages/collab/models/lib/quota.js'
import { validateConfig } from './config.mjs'
import { DECISION, fakeJev, model, schedulerFixture } from './fixtures/scheduler-fixture.mjs'
import { FixtureDriver, node, operator, pluginResolver, taskCommand } from './helpers.mjs'

test('DecisionClient：请求形状、Bearer、env: 解析、返回概率', async () => {
  const { fetch, calls } = fakeJev(() => 'x1')
  const client = createDecisionClient({ endpoint: 'env:JEV_EP', apiKey: 'env:JEV_KEY', model: 'typesafe/jev-1.14' }, fetch)
  process.env.JEV_EP = 'https://jev.example/d'
  process.env.JEV_KEY = 'secret-key'
  const r = await client.ask(
    { task: 'x' },
    {
      pick: { type: 'choice', instructions: '选一个', criteria: { x1: '甲', x2: '乙' } },
      level: { type: 'score', instructions: '多难', criteria: ['易', '中', '难'] },
    },
  )
  assert.equal(calls[0].url, 'https://jev.example/d')
  assert.equal(calls[0].headers.Authorization, 'Bearer secret-key')
  assert.equal(calls[0].body.model, 'typesafe/jev-1.14')
  assert.deepEqual(calls[0].body.state, { task: 'x' })
  assert.equal(r.answers.pick.choice, 'x1')
  assert.equal(r.answers.level.type, 'score')
  assert.equal(r.model, 'typesafe/jev-1.14')
  assert.deepEqual(r.usage, { total_tokens: 10 })
  delete process.env.JEV_EP
  delete process.env.JEV_KEY
})

test('DecisionClient：HTTP 错误原样带状态码和响应体前 300 字，拒答/解析失败/越界选项/超时均抛 -32603', async () => {
  const q = { pick: { type: 'choice', instructions: '选', criteria: { a: '甲', b: '乙' } } }
  const respond = (ok, status, text) => async () => ({ ok, status, text: async () => text })
  const body = 'E'.repeat(500)
  await assert.rejects(
    () => new DecisionClient(DECISION, respond(false, 402, body)).ask({}, q),
    (e) => e.code === -32603 && e.message === `HTTP 402: ${'E'.repeat(300)}`,
  )
  await assert.rejects(
    () => new DecisionClient(DECISION, respond(true, 200, JSON.stringify({ answers: { pick: { type: 'refus' } } }))).ask({}, q),
    (e) => e.code === -32603 && /拒答/.test(e.message),
  )
  await assert.rejects(
    () => new DecisionClient(DECISION, respond(true, 200, 'not json')).ask({}, q),
    (e) => e.code === -32603 && /JSON/.test(e.message),
  )
  await assert.rejects(
    () => new DecisionClient(DECISION, respond(true, 200, JSON.stringify({}))).ask({}, q),
    (e) => e.code === -32603 && /answers/.test(e.message),
  )
  await assert.rejects(
    () =>
      new DecisionClient(
        DECISION,
        respond(true, 200, JSON.stringify({ answers: { pick: { type: 'choice', choice: 'zzz', confidence: 1, probabilities: {} } } })),
      ).ask({}, q),
    (e) => e.code === -32603 && /不在选项内/.test(e.message),
  )
  await assert.rejects(
    () =>
      new DecisionClient(
        { ...DECISION, timeoutMs: 20 },
        (_u, init) =>
          new Promise((_r, rej) => {
            setTimeout(() => {}, 500)
            init.signal.addEventListener('abort', () => rej(init.signal.reason))
          }),
      ).ask({}, q),
    (e) => e.code === -32603 && /超时/.test(e.message),
  )
  await assert.rejects(
    () =>
      new DecisionClient({ ...DECISION, apiKey: 'env:NO_SUCH_KEY_VAR' }, respond(true, 200, '{}'), (v) =>
        typeof v === 'string' && v.startsWith('env:') ? '' : v,
      ).ask({}, q),
    (e) => e.code === -32603 && /密钥未配置/.test(e.message),
  )
})

test('三步请求构造：选项短名、state 内容、说明含完整信息', () => {
  const policy = {
    rules: ['规则一', '规则二'],
    preference: '',
    nodes: { laptop: { info: '默认开发机', preference: '重活放这里' } },
    agents: { 'laptop/codex': { info: 'Codex CLI', preference: '擅长编码' } },
    models: { 'gpt-6-': { info: '强档', preference: '困难任务' }, 'gpt-6-sol': { info: '最强', preference: '' } },
  }
  const task = '帮我'.repeat(3000)
  const s1 = buildNodeStep(task, policy, [
    {
      node: 'laptop',
      platform: 'darwin',
      skills: [{ name: 'coding', description: '编码。下一句。' }],
      agents: [{ agent: 'codex' }, { agent: 'relay', missing: ['coding'] }],
    },
    { node: 'cloud', skills: [], agents: [{ agent: 'alpha' }] },
  ])
  assert.equal(s1.state.task.length, TASK_STATE_CHARS)
  assert.deepEqual(s1.state.rules, ['规则一', '规则二'])
  assert.equal('preference' in s1.state, false, '全局偏好为空时不进 state')
  assert.deepEqual(
    s1.options.map((o) => [o.name, o.key]),
    [
      ['n1', 'laptop'],
      ['n2', 'cloud'],
    ],
  )
  assert.equal(s1.questions.difficulty.type, 'score')
  assert.equal(s1.questions.difficulty.criteria.length, 3)
  assert.equal(s1.questions.node.type, 'choice')
  assert.deepEqual(Object.keys(s1.questions.node.criteria), ['n1', 'n2'])
  const n1 = s1.questions.node.criteria.n1
  for (const frag of ['darwin', '默认开发机', '重活放这里', '本节点技能：coding', '可用 Agent：codex、relay（不含：coding）'])
    assert.ok(n1.includes(frag), `节点说明缺 ${frag}`)
  assert.equal(n1.includes('（技能：'), false, 'Agent 行不再带技能清单')
  assert.ok(s1.questions.node.criteria.n2.includes('本节点技能：无'), '无技能节点写「本节点技能：无」')

  const s2 = buildAgentStep(
    't',
    { ...policy, preference: '省钱' },
    { difficulty: 1, node: 'laptop', skills: [{ name: 'coding', description: '编码。下一句。' }] },
    [
      {
        ref: 'laptop/codex',
        agent: 'codex',
        quota: {
          status: 'healthy',
          allowance: {
            type: 'subscription',
            windows: [{ category: 'ChatGPT plus', window: '5h', remainingPercent: 80, resetAt: Date.UTC(2026, 10, 21, 4, 32) }],
          },
        },
        stats: { total: 10, completed: 8, failed: 2 },
      },
      {
        ref: 'laptop/relay',
        agent: 'relay',
        quota: {
          status: 'healthy',
          allowance: { type: 'credits', balance: 120, packages: [{ name: '活动包', amount: 50, expireAt: '2026-11-30T00:00:00.000Z' }] },
        },
        stats: null,
      },
    ],
  )
  assert.equal(s2.state.node, 'laptop')
  assert.match(s2.state.difficulty, /中等/)
  assert.equal(s2.state.preference, '省钱')
  assert.equal(s2.state.skills, 'coding：编码。')
  assert.deepEqual(
    s2.options.map((o) => o.name),
    ['a1', 'a2'],
  )
  const a1 = s2.questions.agent.criteria.a1
  for (const frag of ['Codex CLI', '擅长编码', '剩余 80%', '2026-11-21 04:32', '完成 8', '失败 2']) assert.ok(a1.includes(frag), `Agent 说明缺 ${frag}`)
  assert.match(s2.questions.agent.criteria.a2, /积分余额 120.*活动包 50/)

  const s3 = buildModelStep('t', policy, { difficulty: 2, node: 'laptop', agent: 'codex', ref: 'laptop/codex' }, [
    {
      id: 'gpt-6-sol',
      model: model('gpt-6-sol', {
        officialName: 'GPT 6 Sol',
        efforts: [{ id: 'low' }, { id: 'high' }],
        defaultEffort: 'low',
        pricing: { inputUSD: 3, outputUSD: 12 },
        contextWindow: 400000,
        releaseDate: '2026-09-01',
        description: '最强推理',
        family: 'gpt',
      }),
      quotaText: 'x 剩余 50%',
      isDefault: true,
      policyHit: true,
    },
  ])
  assert.equal(s3.state.agent, 'codex')
  assert.equal(s3.options[0].name, 'm1')
  const m1 = s3.questions.model.criteria.m1
  for (const frag of [
    'GPT 6 Sol',
    '可选推理档位：low、high（默认 low）',
    '输入 $3',
    '输出 $12',
    '400000',
    '2026-09-01',
    '最强推理',
    '强档',
    '困难任务',
    '最强',
    'x 剩余 50%',
    '默认',
  ])
    assert.ok(m1.includes(frag), `模型说明缺 ${frag}`)
})

test('第三步 Agent 策略：原样传递、独立可选、未配置省略且按完整 ref 隔离', () => {
  const ctx = { difficulty: 1, node: 'laptop', agent: 'codex', ref: 'laptop/codex' }
  const info = `  Agent 信息\n${'信'.repeat(980)}  `
  const preference = `  首选模型\n${'偏'.repeat(980)}  `
  for (const entry of [{ info, preference }, { info }, { preference }]) {
    const { state, questions } = buildModelStep('t', { agents: { [ctx.ref]: entry } }, ctx, [])
    assert.equal(state.agent, 'codex')
    for (const key of ['info', 'preference']) {
      assert.equal(Object.hasOwn(state, `agent_${key}`), Object.hasOwn(entry, key))
      if (Object.hasOwn(entry, key)) assert.equal(state[`agent_${key}`], entry[key])
    }
    assert.match(questions.model.instructions, /agent_info/)
    assert.match(questions.model.instructions, /agent_preference/)
    assert.match(questions.model.instructions, /Agent 的模型偏好优先于模型说明里的通用偏好/)
  }
  for (const policy of [{}, { agents: {} }, { agents: { 'mac/codex': { info, preference }, 'laptop/relay': { info, preference } } }]) {
    const { state } = buildModelStep('t', policy, ctx, [])
    assert.equal(Object.hasOwn(state, 'agent_info'), false)
    assert.equal(Object.hasOwn(state, 'agent_preference'), false)
  }
})

test('选项超过 255 时截断：默认模型保留，有资料或命中策略优先，同条件发布日期新的优先', () => {
  const items = Array.from({ length: 300 }, (_, i) => ({
    id: `m${i}`,
    model: model(`m${i}`, { releaseDate: i < 100 ? `2026-01-${String(1 + (i % 28)).padStart(2, '0')}` : null, metaId: i < 100 ? `m${i}` : null }),
    quotaText: null,
    isDefault: i === 299,
    policyHit: i === 250,
  }))
  const kept = truncateModels(items)
  assert.equal(kept.length, DECISION_MAX_CHOICES)
  assert.ok(
    kept.some((c) => c.id === 'm299'),
    '默认模型一定保留',
  )
  assert.ok(
    kept.some((c) => c.id === 'm250'),
    '命中策略的保留',
  )
  assert.ok(
    items.slice(0, 100).every((c) => kept.includes(c)),
    '有官方资料的全部保留',
  )
  assert.equal(kept.filter((c) => c.id !== 'm299' && c.id !== 'm250' && Number(c.id.slice(1)) >= 100).length, 255 - 100 - 2)
  assert.deepEqual(
    kept.map((c) => c.id),
    [...kept.map((c) => c.id)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))),
    '保持原顺序',
  )
  const s3 = buildModelStep('t', {}, { difficulty: 0, node: 'n', agent: 'a', ref: 'n/a' }, items)
  assert.equal(Object.keys(s3.questions.model.criteria).length, 255)
  assert.equal(s3.truncated, 45)
})

test('额度辅助：窗口按 quotaScope 对上，free 不计额度，对不上不据此排除', () => {
  const quota = {
    allowance: {
      type: 'subscription',
      windows: [
        { category: 'Gemini Models', window: '5h', remainingPercent: 0 },
        { category: 'Claude and GPT models', window: '5h', remainingPercent: 40 },
      ],
    },
  }
  assert.equal(modelQuota(quota, { categories: ['Gemini Models'] }).exhausted, true)
  assert.equal(modelQuota(quota, { categories: ['Claude and GPT models'] }).exhausted, false)
  assert.equal(modelQuota(quota, { categories: ['不存在'] }).exhausted, false)
  assert.equal(modelQuota(quota, null).exhausted, false)
  assert.deepEqual(modelQuota(quota, { free: true }), { exhausted: false, text: '不计额度' })
  assert.match(quotaSummary({ status: 'unsupported' }), /无额度概念/)
  assert.match(quotaSummary(null), /未知/)
  assert.match(
    reasonText({
      difficulty: { level: 1, p: 0.71 },
      node: { key: 'laptop', p: 0.8 },
      agent: { key: 'laptop/codex', p: 0.84 },
      model: { key: 'gpt-6-1-sol', p: 0.62 },
    }),
    /^难度 中等（0\.71）；设备 laptop（0\.80）；Agent codex（0\.84）；模型 gpt-6-1-sol（0\.62）$/,
  )
  assert.equal(difficultyOf({ type: 'score', score: 1.7, probabilities: {} }).level, 2)
})

test('调度器：过滤只留可用候选，原因逐条记录；决策请求的选项里没有被滤掉的项', async () => {
  const { fetch, calls } = fakeJev()
  const exhausted = { allowance: { type: 'subscription', windows: [{ category: 'Gemini Models', window: '5h', remainingPercent: 0 }] } }
  const { s, records } = schedulerFixture({
    fetch,
    policy: { exclude: ['laptop/relay', 'cloud/alpha/bad-model'] },
    agents: { 'mac/codex': { online: false, status: 'offline', modelSelection: true }, 'cloud/alpha': { online: true, modelSelection: true } },
    cooldowns: { 'cloud/echo': { scope: 'agent', kind: 'rate_limit', until: Date.now() + 90000, reason: '429' } },
    quotas: { 'cloud/alpha': exhausted, 'cloud/dsh': { status: 'rate_limited', coolDownSeconds: 30 } },
    models: { 'cloud/alpha': [model('gemini-4', { quotaScope: { categories: ['Gemini Models'] } }), model('bad-model')], 'laptop/codex': [model('gpt-6-sol')] },
  })
  const refs = ['mac/codex', 'laptop/relay', 'cloud/echo', 'cloud/dsh', 'cloud/alpha', 'laptop/codex']
  const d = await s.dispatch({ text: '分析一下' }, refs, { origin: { node: 'cloud', agent: 'claude' }, prefix: null })
  assert.equal(d.target, 'laptop/codex')
  const rec = records.get(d.id)
  assert.deepEqual(rec.filtered.map((f) => f.ref).sort(), ['cloud/alpha', 'cloud/dsh', 'cloud/echo', 'laptop/relay', 'mac/codex'])
  const reason = (ref) => rec.filtered.find((f) => f.ref === ref).reason
  assert.match(reason('mac/codex'), /离线/)
  assert.match(reason('laptop/relay'), /排除/)
  assert.match(reason('cloud/echo'), /限流中.*429/)
  assert.match(reason('cloud/dsh'), /限流中/)
  assert.match(reason('cloud/alpha'), /所有模型都不可用.*gemini-4：额度窗口已耗尽.*bad-model：策略排除/)
  assert.deepEqual(Object.keys(calls[0].body.questions.node.criteria), ['n1'])
  assert.match(calls[0].body.questions.node.criteria.n1, /设备 laptop/)
  assert.deepEqual(rec.candidates, refs)
})

test('autoModels 按完整 ID 或 modelKey 匹配，空名单不限制', async () => {
  const ref = 'hub/one'
  for (const [autoModels, expected, modelCount] of [
    [['vendor/second'], 'vendor/second', 1],
    [['family-second'], 'vendor/second', 1],
    [[], 'vendor/first', 2],
  ]) {
    const { fetch, calls } = fakeJev()
    const { s, records } = schedulerFixture({
      fetch,
      policy: { agents: { [ref]: { autoModels } } },
      models: { [ref]: [model('vendor/first'), model('vendor/second', { modelKey: 'family-second' })] },
    })
    const result = await s.dispatch({ text: '选模型' }, [ref])
    assert.equal(result.model, expected)
    assert.equal(Object.keys(calls[2].body.questions.model.criteria).length, modelCount)
    const record = records.get(result.id)
    assert.equal(record.policyVersion, null)
    assert.deepEqual(record.modelFiltering[0].dropped, autoModels.length ? [{ id: 'vendor/first', reason: 'not_allowed' }] : [])
  }
})

test('共用条目 */agent 的 autoModels 作用于各节点同名 Agent，精确键按字段覆盖', async () => {
  // 形状取自真实策略里的共用条目：三台共用同一份说明、偏好和模型名单，各台只写真正不同的字段。
  const shared = {
    info: '示例助手 经 T3 的 ACP 实例接单，积分制，国产多家模型',
    preference: '日常任务首选；内容审核较严，敏感话题避开。',
    autoEffort: false,
    autoModels: ['kimi-k3.1-pro', 'glm-5.4'],
  }
  const policy = { agents: { '*/coder': shared, 'laptop/coder': { autoModels: ['glm-5.3'] } } }
  const catalog = [model('kimi-k3.1-pro'), model('glm-5.4'), model('glm-5.3'), model('hy4std')]
  for (const [ref, kept] of [
    ['cloud/coder', ['kimi-k3.1-pro', 'glm-5.4']],
    ['mac/coder', ['kimi-k3.1-pro', 'glm-5.4']],
    ['laptop/coder', ['glm-5.3']],
  ]) {
    const { fetch, calls } = fakeJev()
    const { s, records } = schedulerFixture({ fetch, policy, models: { [ref]: catalog } })
    const result = await s.dispatch({ text: '选模型' }, [ref])
    assert.ok(kept.includes(result.model), `${ref} 选出 ${result.model}`)
    assert.deepEqual(Object.values(calls[2].body.questions.model.criteria).length, kept.length, `${ref} 第三步选项数`)
    const dropped = records
      .get(result.id)
      .modelFiltering[0].dropped.map((d) => d.id)
      .sort()
    assert.deepEqual(
      dropped,
      catalog
        .map((m) => m.id)
        .filter((id) => !kept.includes(id))
        .sort(),
    )
  }
  // 共用条目的说明与偏好进第二步 Agent 选项；精确键只写了 autoModels 的 laptop 沿用共用说明。
  const step = buildAgentStep('t', policy, { difficulty: 1, node: 'laptop', skills: [] }, [
    { ref: 'laptop/coder', agent: 'coder', quota: { status: 'unknown' }, stats: null },
  ])
  assert.match(step.questions.agent.criteria.a1, /补充信息：示例助手.*偏好：日常任务首选/)
  // 第三步：共用条目的说明进 state，autoEffort: false 经共用条目生效；精确键的 autoEffort 可覆盖回来。
  const ctx = { difficulty: 2, node: 'cloud', agent: 'coder', ref: 'cloud/coder', effortSelection: true }
  const withEfforts = model('glm-5.4', { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' })
  const candidate = { id: 'glm-5.4', model: withEfforts, quotaText: '', isDefault: false, policyHit: false }
  const sharedStep = buildModelStep('t', policy, ctx, [candidate])
  assert.equal(sharedStep.state.agent_info, shared.info)
  assert.equal(sharedStep.state.agent_preference, shared.preference)
  assert.equal(sharedStep.options.length, 1, '共用条目 autoEffort:false：只给宿主默认档位')
  const overridden = { agents: { '*/coder': shared, 'cloud/coder': { autoEffort: true } } }
  assert.equal(buildModelStep('t', overridden, ctx, [candidate]).options.length, 3, '精确键 autoEffort:true 覆盖共用条目')
  // 精确键按完整 ref 隔离：mac 上的精确键不影响 cloud。
  assert.equal(buildModelStep('t', { agents: { '*/coder': shared, 'mac/coder': { info: '另一份' } } }, ctx, []).state.agent_info, shared.info)
})

test('autoModels 全部不可用时过滤 Agent，名单用户不会落到宿主默认模型', async () => {
  const ref = 'hub/one'
  const { fetch, calls } = fakeJev()
  const { s, records } = schedulerFixture({
    fetch,
    policy: { agents: { [ref]: { autoModels: ['allowed'] } } },
    models: { [ref]: [model('other')] },
  })
  await assert.rejects(s.dispatch({ text: '工作' }, [ref]), /所有模型都不可用.*不在自动选型名单/)
  assert.equal(calls.length, 0)
  assert.equal([...records.values()][0].filtered[0].ref, ref)
  s.options.modelsFor = () => []
  let probed = 0
  s.options.liveModelsFor = async () => {
    probed++
    return [model('allowed')]
  }
  assert.equal((await s.dispatch({ text: '工作' }, [ref])).model, 'allowed')
  assert.equal(probed, 1)
  assert.equal([...records.values()].at(-1).modelFiltering[0].live, true)
  s.options.liveModelsFor = async () => []
  await assert.rejects(s.dispatch({ text: '工作' }, [ref]), /目录没有可验证的自动选型名单模型/)
})

test('积分余额偏低：低于第一档只用指定模型，低于第二档不派，余额未知不限制', async () => {
  const ref = 'cloud/coder'
  const other = 'cloud/dsh'
  const flash = 'deepseek-v4.1-flash'
  const policy = {
    agents: {
      '*/coder': {
        autoModels: ['kimi-k3.1-pro', 'glm-5.4', flash],
        creditLimits: [
          { below: 300, models: [flash] },
          { below: 100, models: [] },
        ],
      },
    },
  }
  const catalog = [model('kimi-k3.1-pro'), model('glm-5.4'), model(flash), model('hy4std')]
  const credits = (balance) => ({ status: 'healthy', allowance: { type: 'credits', balance, packages: [] } })
  const run = async (quota, options = {}, params = {}, refs = [ref]) => {
    const { fetch, calls } = fakeJev()
    const { s, records } = schedulerFixture({ fetch, policy, models: { [ref]: catalog, [other]: [model(flash)] }, quotas: { [ref]: quota } })
    if (options.modelsFor) s.options.modelsFor = options.modelsFor
    if (options.live) s.options.liveModelsFor = options.live
    const result = await s.dispatch({ text: '工作', ...params }, refs, { skipModel: Boolean(params.model) })
    return { result, calls, record: records.get(result.id) }
  }
  const optionCount = (calls) => Object.keys(calls[2].body.questions.model.criteria).length
  for (const balance of [300, 5000]) assert.equal(optionCount((await run(credits(balance))).calls), 3, `余额 ${balance} 不限制`)
  for (const quota of [{ status: 'unknown' }, null, credits(undefined), { status: 'healthy', allowance: { type: 'windows', windows: [] } }])
    assert.equal(optionCount((await run(quota)).calls), 3, '余额未知不限制')
  for (const balance of [299.99, 100]) {
    const { result, calls, record } = await run(credits(balance))
    assert.equal(result.model, flash)
    assert.equal(optionCount(calls), 1)
    assert.match(calls[1].body.questions.agent.criteria.a1, new RegExp(`积分余额 ${balance} 低于 300，只能用 `))
    assert.deepEqual(record.modelFiltering[0].dropped, [
      { id: 'kimi-k3.1-pro', reason: 'credits' },
      { id: 'glm-5.4', reason: 'credits' },
      { id: 'hy4std', reason: 'not_allowed' },
    ])
  }
  for (const balance of [99.99, 0]) await assert.rejects(run(credits(balance)), new RegExp(`积分余额 ${balance} 低于 100，不再派活`))
  const moved = await run(credits(50), {}, {}, [ref, other])
  assert.equal(moved.result.target, other)
  // 目录为空时不能落到宿主默认模型，先补查；补查不到就不派。
  const empty = { modelsFor: () => [] }
  assert.equal((await run(credits(200), { ...empty, live: async () => catalog })).result.model, flash)
  await assert.rejects(run(credits(200), { ...empty, live: async () => [] }), /目录没有可验证的自动选型名单模型/)
  // 调用方指定了模型：不在这一档允许的模型里就不派给它。
  assert.equal((await run(credits(200), {}, { model: { id: flash } })).result.target, ref)
  await assert.rejects(run(credits(200), {}, { model: { id: 'glm-5.4' } }), /积分余额 200 低于 300，只能用/)
  assert.equal((await run(credits(400), {}, { model: { id: 'glm-5.4' } })).result.target, ref)
})

test('决策保存实际策略版本和每个 Agent 的过滤明细，最多 20 条', async () => {
  const ref = 'hub/one'
  const now = 100
  const until = 1000
  const resetAt = 2000
  const { fetch } = fakeJev()
  const { s, records } = schedulerFixture({
    fetch,
    models: {
      [ref]: [
        model('excluded'),
        model('cooldown'),
        model('quota', { quotaScope: { categories: ['pool'] } }),
        model('allowed'),
        ...Array.from({ length: 21 }, (_, i) => model(`m${i}`)),
      ],
    },
    cooldowns: { [ref + '/cooldown']: { scope: 'model', kind: 'transient', until } },
    quotas: { [ref]: { allowance: { windows: [{ category: 'pool', remainingPercent: 0, resetAt }] } } },
  })
  let reads = 0
  s.options.now = () => now
  s.options.policy = () => {
    reads++
    return { version: 42, policy: { exclude: [ref + '/excluded'], agents: { [ref]: { autoModels: ['cooldown', 'quota', 'allowed'] } } } }
  }
  const result = await s.dispatch({ text: '工作' }, [ref])
  assert.equal(result.model, 'allowed')
  assert.equal(reads, 1)
  const record = records.get(result.id)
  assert.equal(record.policyVersion, 42)
  const [group] = record.modelFiltering
  assert.equal(group.ref, ref)
  assert.equal(group.total, 24)
  assert.equal(group.dropped.length, 20)
  assert.deepEqual(group.dropped.slice(0, 4), [
    { id: 'excluded', reason: 'excluded' },
    { id: 'cooldown', reason: 'cooldown', until },
    { id: 'quota', reason: 'quota', resetAt },
    { id: 'm0', reason: 'not_allowed' },
  ])
})

test('调度器：三步顺序调用，每步带上前一步结果；单候选也照常调用；记录形状', async () => {
  const { fetch, calls } = fakeJev((name, q) =>
    name === 'difficulty' ? 2 : name === 'model' ? 'm2' : name === 'node' ? (q.criteria.n2 ? 'n2' : undefined) : undefined,
  )
  const { s, records } = schedulerFixture({
    fetch,
    nodes: { laptop: { description: '开发机' }, cloud: { description: '服务节点' } },
    stats: { 'laptop/codex': { total: 5, completed: 4, failed: 1 } },
    models: { 'laptop/codex': [model('gpt-a', { default: true }), model('gpt-b')], 'laptop/relay': [] },
  })
  const d = await s.dispatch({ text: '做个重构' }, ['cloud/alpha', 'laptop/codex'], { origin: { node: 'cloud', agent: 'claude' }, prefix: 'laptop' })
  assert.equal(calls.length, 3)
  assert.deepEqual(Object.keys(calls[0].body.questions), ['difficulty', 'node'])
  assert.deepEqual(Object.keys(calls[1].body.questions), ['agent'])
  assert.deepEqual(Object.keys(calls[2].body.questions), ['model'])
  // 第一步 node 选 n2 = laptop（候选顺序：cloud, laptop）
  assert.equal(calls[1].body.state.node, 'laptop')
  assert.match(calls[1].body.state.difficulty, /困难/)
  assert.deepEqual(Object.keys(calls[1].body.questions.agent.criteria), ['a1'])
  assert.match(calls[1].body.questions.agent.criteria.a1, /近 7 天：共 5/)
  assert.equal(calls[2].body.state.agent, 'codex')
  assert.deepEqual(Object.keys(calls[2].body.questions.model.criteria), ['m1', 'm2'])
  assert.deepEqual(
    { node: d.node, agent: d.agent, model: d.model, difficulty: d.difficulty, target: d.target },
    { node: 'laptop', agent: 'codex', model: 'gpt-b', difficulty: 2, target: 'laptop/codex' },
  )
  assert.match(d.reason, /^难度 困难（0\.80）；设备 laptop（0\.70）；Agent codex（0\.70）；模型 gpt-b（0\.70）$/)
  const rec = records.get(d.id)
  assert.equal(rec.origin.node, 'cloud')
  assert.equal(rec.origin.agent, 'claude')
  assert.equal(rec.auto, 'laptop')
  assert.equal(rec.task, '做个重构')
  assert.deepEqual(rec.difficulty.probabilities, { 0: 0.1, 1: 0.1, 2: 0.8 })
  assert.equal(rec.node.chosen, 'laptop')
  assert.deepEqual(Object.keys(rec.node.probabilities).sort(), ['cloud', 'laptop'])
  assert.equal(rec.agent.chosen, 'laptop/codex')
  assert.equal(rec.model.chosen, 'gpt-b')
  assert.deepEqual(rec.selected, { node: 'laptop', agent: 'codex', model: 'gpt-b', effort: null })
  assert.equal(rec.decision.model, 'typesafe/jev-1.14')
  assert.equal(rec.decision.usage.length, 3)
  assert.equal(rec.error, null)
  assert.equal(rec.delegationId, null)
  s.linkDelegation(d.id, 'dlg-1')
  assert.equal(records.get(d.id).delegationId, 'dlg-1')
  // 任务摘要只存前 200 字
  const long = await s.dispatch({ text: '规则'.repeat(90) + '[助手交办]\n' + 'x'.repeat(500) }, ['laptop/relay'], {})
  assert.equal(records.get(long.id).task, 'x'.repeat(RECORD_TASK_CHARS))
  assert.equal(calls.length, 3 + 3 - 1, '单候选 + 目录为空：设备、Agent 两步仍调用，模型步跳过')
  assert.deepEqual(records.get(long.id).model, { chosen: null, skipped: 'empty' })
})

test('调度器：调用方已给 model 或宿主不支持选模型时跳过第三步', async () => {
  const { fetch, calls } = fakeJev()
  const { s, records } = schedulerFixture({
    fetch,
    agents: { 'a/nomodel': { online: true, modelSelection: false } },
    models: { 'a/codex': [model('m1')], 'a/nomodel': [model('m9')] },
  })
  const given = await s.dispatch({ text: 't' }, ['a/codex'], { skipModel: true })
  assert.equal(calls.length, 2)
  assert.equal(given.model, null)
  assert.equal(records.get(given.id).model.skipped, 'caller')
  assert.doesNotMatch(given.reason, /模型/)
  const nomodel = await s.dispatch({ text: 't' }, ['a/nomodel'])
  assert.equal(calls.length, 4)
  assert.equal(nomodel.model, null)
  assert.equal(records.get(nomodel.id).model.skipped, 'unsupported')
})

test('调度器：同一模型 id 挂在多个提供方下是不同候选，选中项带 provider；目录按提供方分开登记', async () => {
  const { fetch, calls } = fakeJev((name, q) => (name === 'model' ? Object.entries(q.criteria).find(([, v]) => /提供方：gateway/.test(v))?.[0] : undefined))
  const { s, records } = schedulerFixture({
    fetch,
    models: { 'a/codex': [model('ds-flash', { provider: 'magpie' }), model('ds-flash', { provider: 'gateway' })] },
  })
  const r = await s.dispatch({ text: 't' }, ['a/codex'])
  assert.equal(calls.length, 3)
  assert.deepEqual([r.model, r.provider], ['ds-flash', 'gateway'])
  assert.deepEqual(records.get(r.id).selected, { node: 'a', agent: 'codex', model: 'ds-flash', provider: 'gateway', effort: null })
  assert.deepEqual(Object.keys(records.get(r.id).model.probabilities).sort(), ['ds-flash · gateway', 'ds-flash · magpie'])
  const cat = new CatalogManager()
  await cat.syncAgent('dsh', { models: async () => ({ models: [{ id: 'x', provider: 'p1' }, { id: 'x', provider: 'p2' }, { id: 'y' }] }) })
  const listed = [...cat.models.values()]
    .filter((m) => m.channelAgent === 'dsh')
    .map((m) => `${m.id}@${m.provider ?? ''}`)
    .sort()
  assert.deepEqual(listed, ['x@p1', 'x@p2', 'y@'])
})

test('调度器：任一步失败即抛错且原样返回原因，后续步骤不再调用，失败记录照写', async () => {
  for (const failAt of [1, 2, 3]) {
    let n = 0
    const ok = fakeJev()
    const fetch = async (u, init) => {
      n += 1
      if (n === failAt) return { ok: false, status: 503, text: async () => `upstream down at ${failAt}` }
      return ok.fetch(u, init)
    }
    const { s, records } = schedulerFixture({ fetch, models: { 'a/codex': [model('m1')] } })
    await assert.rejects(
      () => s.dispatch({ text: '任务' }, ['a/codex'], { origin: { node: 'a', agent: 'claude' } }),
      (e) => e.code === -32603 && e.message === `HTTP 503: upstream down at ${failAt}`,
    )
    assert.equal(n, failAt, '失败后不再发后续步骤')
    const [rec] = [...records.values()]
    assert.equal(rec.error, `HTTP 503: upstream down at ${failAt}`)
    assert.equal(rec.failedStep, ['node', 'agent', 'model'][failAt - 1])
    assert.equal(rec.selected, null)
  }
  // 拒答
  const refus = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ answers: { difficulty: { type: 'refus' }, node: { type: 'refus' } } }),
  })
  const { s, records } = schedulerFixture({ fetch: refus })
  await assert.rejects(
    () => s.dispatch({ text: 't' }, ['a/codex']),
    (e) => e.code === -32603 && /拒答/.test(e.message),
  )
  assert.match([...records.values()][0].error, /拒答/)
})

test('调度器：过滤后为空直接失败，message 写清每个 Agent 的原因，且不调用 Jev', async () => {
  const { fetch, calls } = fakeJev()
  const { s, records } = schedulerFixture({
    fetch,
    agents: { 'a/x': { online: false, status: 'offline', modelSelection: true } },
    policy: { exclude: ['a/y'] },
  })
  await assert.rejects(
    () => s.dispatch({ text: 't' }, ['a/x', 'a/y']),
    (e) => e.code === -32004 && /a\/x（离线.*a\/y（策略排除/.test(e.message),
  )
  assert.equal(calls.length, 0)
  const [rec] = [...records.values()]
  assert.equal(rec.failedStep, 'filter')
  assert.equal(rec.filtered.length, 2)
})

test('调度器：第三步记录只存前 20 个概率与选中项', async () => {
  const many = Array.from({ length: 40 }, (_, i) => model(`m${i}`))
  const { fetch } = fakeJev((name) => (name === 'model' ? 'm40' : undefined))
  const { s, records } = schedulerFixture({ fetch, models: { 'a/codex': many } })
  const d = await s.dispatch({ text: 't' }, ['a/codex'])
  assert.equal(d.model, 'm39')
  const probs = records.get(d.id).model.probabilities
  assert.ok(Object.keys(probs).length <= RECORD_MODEL_TOP + 1)
  assert.ok('m39' in probs)
})

test('配置：scheduler 只留 decision/cooldownSeconds；已移走的策略字段与未知键报错', () => {
  const base = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'node-test',
    alias: 'test',
    stateDir: join(tmpdir(), 'mesh-dispatch-config-test'),
    listen: { host: '127.0.0.1', port: 9900 },
    agents: { one: { plugin: 'fake', cwd: tmpdir() } },
  }
  const v = (scheduler) => validateConfig({ ...base, scheduler }, process.env, { plugins: pluginResolver() })
  const full = v({ decision: { apiKey: 'env:MESH_DECISION_KEY' }, cooldownSeconds: 300 }).scheduler
  assert.deepEqual(full.decision, {
    apiKey: 'env:MESH_DECISION_KEY',
    endpoint: 'https://openrouter.ai/api/alpha/decisions',
    model: 'typesafe/jev-1.14',
    timeoutMs: 15000,
  })
  assert.equal(full.cooldownSeconds, 300)
  assert.equal(v({}).scheduler.decision, undefined, '无 decision 即不启用 auto')
  assert.equal(v({}).scheduler.cooldownSeconds, 240)
  assert.throws(() => v({ decision: {} }), /decision\.apiKey is required/)
  assert.throws(() => v({ decision: { apiKey: 'k', timeoutMs: 0 } }), /integer/)
  assert.throws(() => v({ decision: { apiKey: 'k', model: 3 } }), /decision\.model/)
  // 策略在主节点的公共策略里，不写在本机配置。
  for (const key of ['rules', 'preference', 'nodes', 'agents', 'models', 'exclude', 'bogus'])
    assert.throws(() => v({ [key]: [] }), { message: `scheduler.${key} is not supported` })
  assert.throws(() => v({ cooldownSeconds: 0 }), /integer/)
})

test('共享策略校验：validateSchedulerPolicy 归一化六字段，报错带 label 前缀', () => {
  const p = {
    rules: ['规则'],
    preference: '',
    nodes: { laptop: { info: 'i', preference: 'p' } },
    agents: { 'laptop/codex': { info: 'i' } },
    models: { 'claude-opus-': { preference: 'p' } },
    exclude: ['laptop/codex', 'laptop/codex/gpt-6'],
  }
  assert.deepEqual(validateSchedulerPolicy(p), p)
  assert.deepEqual(validateSchedulerPolicy({}), { rules: [], preference: '', nodes: {}, agents: {}, models: {}, exclude: [] })
  assert.throws(() => validateSchedulerPolicy('x'), /policy must be an object/)
  assert.throws(
    () => validateSchedulerPolicy({ cooldownSeconds: 1 }),
    (err) => err.message === 'policy.cooldownSeconds is not supported',
  )
  assert.throws(() => validateSchedulerPolicy({ rules: 'x' }), /policy\.rules/)
  assert.throws(() => validateSchedulerPolicy({ rules: Array(51).fill('r') }), /policy\.rules/)
  assert.throws(() => validateSchedulerPolicy({ rules: ['x'.repeat(501)] }), /policy\.rules/)
  assert.throws(() => validateSchedulerPolicy({ preference: 3 }), /policy\.preference/)
  assert.throws(() => validateSchedulerPolicy({ nodes: { 'a/b': {} } }), /policy\.nodes key/)
  assert.throws(() => validateSchedulerPolicy({ agents: { codex: {} } }), /<node>\/<agent>/)
  assert.throws(() => validateSchedulerPolicy({ agents: { 'a/b': { info: '' } } }), /info/)
  assert.throws(() => validateSchedulerPolicy({ models: { m: 'x' } }), /must be an object/)
  assert.throws(() => validateSchedulerPolicy({ exclude: ['codex'] }), /policy\.exclude entry/)
  // label 可换：从节点校验响应时用同一实现、报错带自定义前缀
  assert.throws(() => validateSchedulerPolicy({ rules: 'x' }, 'response'), /response\.rules/)
})

test('官方资料补字段：index 与目录查找结果带 description/releaseDate/family/reasoning，未命中为 null', async () => {
  const index = buildModelMetaIndex({
    openai: {
      models: {
        'gpt-6': {
          id: 'gpt-6',
          name: 'GPT 6',
          reasoning: true,
          release_date: '2026-09-01',
          family: 'gpt',
          description: 'd',
          limit: { context: 100 },
          cost: { input: 1, output: 2 },
        },
      },
    },
  })
  const catalog = new CatalogManager({ metaSource: { lookup: (id) => index.get(id) ?? null } })
  const [hit, miss] = await catalog.syncAgent('codex', { models: async () => ({ models: [{ id: 'gpt-6' }, { id: 'unknown-x' }] }) })
  assert.deepEqual([hit.description, hit.releaseDate, hit.family, hit.reasoning], ['d', '2026-09-01', 'gpt', true])
  assert.deepEqual([miss.description, miss.releaseDate, miss.family, miss.reasoning], [null, null, null, null])
})

test('QuotaManager.cooldownFor：429 冷却返回整个 Agent 范围，到期后为 null', () => {
  const q = new QuotaManager()
  assert.equal(q.cooldownFor('a/x'), null)
  q.recordCooldown('a/x', 60, 'rate')
  const c = q.cooldownFor('a/x', 'some-model')
  assert.equal(c.scope, 'agent')
  assert.equal(c.kind, 'rate_limit')
  assert.ok(c.until > Date.now())
  assert.equal(c.reason, 'rate')
})

async function autoNode(t, { fetch, scheduler = {}, drivers } = {}) {
  const d = (i) => Object.assign(new FixtureDriver(async (j) => ({ state: 'completed', text: `done:${j.text}` })), i)
  // 策略字段不属于 mesh.json，经公共策略服务写入主节点文档。
  const { rules, preference, nodes, agents, models, exclude, ...local } = scheduler
  const n = await node(t, {
    drivers:
      drivers ??
      new Map([
        ['one', d({ models: async () => ({ models: [{ id: 'fx-a', default: true }, { id: 'fx-b' }] }) })],
        ['two', d({})],
      ]),
    config: { scheduler: { decision: { apiKey: 'test-key-1234567890' }, ...local } },
    ports: [provide($decisionFetch, fetch)],
  })
  await n.ctx.meshDispatch.policy.set({ rules: ['测试规则', ...(rules ?? [])], preference, nodes, agents, models, exclude }, { by: 'test/@operator' })
  await n.ctx.meshModels.syncChannel()
  return n
}

test('task.send to:auto：选中后派发，schedulerDecision 为摘要，决策记录回填委派 id，选中模型传给宿主', async (t) => {
  const jev = fakeJev((name, q) =>
    name === 'agent'
      ? Object.entries(q.criteria).find(([, v]) => /Agent one/.test(v))?.[0]
      : name === 'model'
        ? Object.entries(q.criteria).find(([, v]) => /fx-b/.test(v))?.[0]
        : undefined,
  )
  const agentPolicy = { info: '测试 Agent 信息', preference: '首选 fx-b' }
  const n = await autoNode(t, { fetch: jev.fetch, scheduler: { agents: { 'test/one': agentPolicy } } })
  const res = await taskCommand(n, operator, 'task.send', { to: 'auto', text: '请处理' })
  assert.equal(res.disposition, 'completed')
  assert.deepEqual(Object.keys(res.schedulerDecision).sort(), ['agent', 'difficulty', 'effort', 'id', 'model', 'node', 'reason'])
  assert.equal(res.schedulerDecision.node, 'test')
  assert.equal(res.schedulerDecision.agent, 'one')
  assert.equal(res.schedulerDecision.model, 'fx-b')
  assert.equal(res.schedulerDecision.difficulty, 1)
  assert.equal(jev.calls.length, 3)
  assert.equal(jev.calls[2].body.state.agent_info, agentPolicy.info)
  assert.equal(jev.calls[2].body.state.agent_preference, agentPolicy.preference)
  const rec = n.store.get('dispatch', res.schedulerDecision.id)
  assert.equal(rec.delegationId, res.delegationRef.replace('delegation:', ''))
  assert.deepEqual(rec.selected, { node: 'test', agent: 'one', model: 'fx-b', effort: null })
  assert.equal(rec.origin.node, 'test')
  const delegation = n.store.get('delegations', rec.delegationId)
  assert.equal(delegation.model.id, 'fx-b')
})

test('task.send to:auto：调用方给了 model 时只选 Agent；auto:前缀缩小候选；无匹配报错且不调用 Jev', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const res = await taskCommand(n, operator, 'task.send', { to: 'auto:test/two', text: 'hi', model: { id: 'caller-model' } })
  assert.equal(jev.calls.length, 2, '调用方已给 model，跳过第三步')
  assert.equal(res.schedulerDecision.agent, 'two')
  assert.equal(res.schedulerDecision.model, null)
  assert.deepEqual(Object.keys(jev.calls[0].body.questions.node.criteria), ['n1'])
  assert.equal(n.store.get('delegations', n.store.get('dispatch', res.schedulerDecision.id).delegationId).model.id, 'caller-model')
  const before = jev.calls.length
  await assert.rejects(
    () => taskCommand(n, operator, 'task.send', { to: 'auto:nomatch', text: 'hello' }),
    (e) => e.code === -32004 && /No candidate targets match the auto: prefix filter/.test(e.message),
  )
  assert.equal(jev.calls.length, before)
})

test('task.send to:auto：Jev 失败整体抛错，不创建委派记录，但决策记录写入；未配置 decision 时报未配置', async (t) => {
  const fail = async () => ({ ok: false, status: 401, text: async () => '{"error":"invalid key"}' })
  const n = await autoNode(t, { fetch: fail })
  await assert.rejects(
    () => taskCommand(n, operator, 'task.send', { to: 'auto', text: '会失败' }),
    (e) => e.code === -32603 && e.message === 'HTTP 401: {"error":"invalid key"}',
  )
  assert.equal(n.store.all('delegations').length, 0)
  const records = n.store.all('dispatch')
  assert.equal(records.length, 1)
  assert.equal(records[0].error, 'HTTP 401: {"error":"invalid key"}')
  assert.equal(records[0].delegationId, null)

  const plain = await node(t, { drivers: new Map([['one', new FixtureDriver()]]) })
  assert.equal(plain.ctx.meshDispatch.scheduler, null)
  await assert.rejects(
    () => taskCommand(plain, operator, 'task.send', { to: 'auto', text: 'x' }),
    (e) => e.code === -32004 && /Auto scheduler is not configured/.test(e.message),
  )
})

test('task.send to:auto：候选不含调用方自己', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const scope = { id: 'agent-session', agentId: 'one', deliveryMode: 'manual-inbox' }
  await n.ctx.meshDelegations.send(scope, { to: 'auto', text: 'hi', waitMs: 1000 })
  assert.deepEqual(Object.keys(jev.calls[0].body.questions.node.criteria), ['n1'])
  assert.match(jev.calls[0].body.questions.node.criteria.n1, /本节点技能：无。可用 Agent：two$/)
})

test('observe dispatch 段：倒序分页、带委派现读结果、遵守字节预算；policy 段只给 hasKey', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, {
    fetch: jev.fetch,
    scheduler: { rules: ['规则 A'], preference: '省钱', nodes: { test: { info: '本机' } }, cooldownSeconds: 300 },
  })
  const sent = []
  for (let i = 0; i < 3; i++) sent.push(await taskCommand(n, operator, 'task.send', { to: 'auto', text: `任务 ${i}` }))
  const page1 = await n.host.observation.local('dispatch', { limit: 2 })
  assert.equal(page1.total, 3)
  assert.equal(page1.items.length, 2)
  assert.equal(page1.nextOffset, 2)
  assert.deepEqual(
    page1.items.map((r) => r.task),
    ['任务 2', '任务 1'],
  )
  assert.equal(page1.items[0].delegation.disposition, 'completed')
  assert.match(page1.items[0].delegation.ref, /^delegation:/)
  assert.equal(page1.items[0].nodeId, n.config.nodeId)
  const page2 = await n.host.observation.local('dispatch', { limit: 2, offset: 2 })
  assert.deepEqual(
    page2.items.map((r) => r.task),
    ['任务 0'],
  )
  assert.equal('nextOffset' in page2, false)
  assert.equal((await n.host.observation.local('dispatch', { q: '任务 1' })).total, 1)
  assert.equal((await n.host.observation.local('dispatch', { since: Date.now() + 100000 })).total, 0)
  const policy = await n.host.observation.local('policy', {})
  assert.deepEqual(policy.decision, {
    configured: true,
    endpoint: 'https://openrouter.ai/api/alpha/decisions',
    model: 'typesafe/jev-1.14',
    timeoutMs: 15000,
    hasKey: true,
  })
  assert.equal(JSON.stringify(policy).includes('test-key-1234567890'), false, 'API key 不外露')
  assert.deepEqual([policy.rules, policy.preference, policy.nodes, policy.cooldownSeconds], [['测试规则', '规则 A'], '省钱', { test: { info: '本机' } }, 300])
  // 字节预算：每条 ~700KB 的记录，单页装不下 3 条时截断并给出续读位置
  for (let i = 0; i < 3; i++)
    n.store.put('dispatch', `big-${i}`, { id: `big-${i}`, at: 1000 + i, task: 'big', error: 'x'.repeat(700 * 1024), delegationId: null })
  const big = await n.host.observation.local('dispatch', { since: 1000, limit: 200, q: 'big' })
  assert.equal(big.total, 3)
  assert.ok(big.items.length < 3 && big.items.length >= 1)
  assert.equal(big.truncated.reason, 'byte-budget')
  assert.equal(big.nextOffset, big.items.length)
  const plain = await node(t, { drivers: new Map([['one', new FixtureDriver()]]) })
  const none = await plain.host.observation.local('policy', {})
  assert.deepEqual(none.decision, { configured: false, hasKey: false })
  assert.equal((await plain.host.observation.local('dispatch', {})).total, 0)
})

test('skillsFor feeds both decision steps without persisting skill lists', async () => {
  const { fetch, calls } = fakeJev()
  const { s, records } = schedulerFixture({
    fetch,
    skills: {
      'laptop/*': [{ name: 'coding-skill', description: '编码第一句。后句不应出现。' }],
      'laptop/codex': [{ name: 'coding-skill', description: '编码第一句。后句不应出现。' }],
    },
  })
  await s.dispatch({ text: 'implement' }, ['laptop/codex'])
  assert.match(calls[0].body.questions.node.criteria.n1, /本节点技能：coding-skill/)
  assert.equal(calls[0].body.questions.node.criteria.n1.includes('（技能：'), false)
  assert.match(calls[1].body.state.skills, /coding-skill：编码第一句。/)
  assert.equal(JSON.stringify(calls[1].body).includes('后句不应出现'), false)
  assert.equal(JSON.stringify([...records.values()]).includes('coding-skill'), false)
})

test('节点技能每节点只列一次，被排除的 Agent 列差异（不含）', async () => {
  const { fetch, calls } = fakeJev()
  const { s } = schedulerFixture({
    fetch,
    skills: {
      'laptop/*': [
        { name: 'skill-a', description: 'A 第一句。A 后句。' },
        { name: 'skill-b', description: 'B 第一句。B 后句。' },
      ],
      'laptop/codex': [
        { name: 'skill-a', description: 'x' },
        { name: 'skill-b', description: 'x' },
      ],
      'laptop/dsh': [{ name: 'skill-a', description: 'x' }],
    },
  })
  await s.dispatch({ text: 'implement' }, ['laptop/codex', 'laptop/dsh'])
  const n1 = calls[0].body.questions.node.criteria.n1
  assert.equal(n1.match(/本节点技能/g).length, 1, '节点技能只出现一次')
  assert.match(n1, /本节点技能：skill-a、skill-b/)
  assert.equal(n1.includes('（技能：'), false)
  assert.match(n1, /dsh（不含：skill-b）/)
  assert.equal(/codex（不含/.test(n1), false, 'codex 全量同步，不标差异')
  const s2 = calls[1].body
  assert.equal(s2.state.skills, 'skill-a：A 第一句。；skill-b：B 第一句。')
  assert.equal(JSON.stringify(s2).includes('A 后句'), false)
  for (const text of Object.values(s2.questions.agent.criteria)) {
    if (text.startsWith('Agent dsh')) assert.match(text, /不含技能：skill-b/)
    if (text.startsWith('Agent codex')) assert.equal(text.includes('不含技能'), false, 'codex 全量同步，第二步也不标差异')
  }
})

// synthetic：沿用 fakeJev 的 Decisions 响应与现有调度记录。
test('预演：只记录不委派，复用后不再调用 Jev，并且只用一次', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const dry = await n.host.command(operator, 'task.send', { to: 'auto', text: '准备工作树', dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(n.store.all('delegations').length, 0)
  const rec = n.store.get('dispatch', dry.decisionRef)
  assert.equal(rec.dryRun, true)
  assert.equal(rec.delegationId, null)
  assert.equal(dry.schedulerDecision.target, `${rec.selected.node}/${rec.selected.agent}`)
  assert.equal(dry.schedulerDecision.platform, rec.platform)
  assert.ok(dry.schedulerDecision.platform)
  const calls = jev.calls.length
  n.ctx.meshDispatch.policy.set({ exclude: [dry.schedulerDecision.target] }, { by: 'test/@operator' })
  const sent = await taskCommand(n, operator, 'task.send', { to: 'auto:now-unavailable-prefix', text: '已准备好', decision: dry.decisionRef })
  assert.equal(sent.disposition, 'completed')
  assert.equal(jev.calls.length, calls)
  assert.equal(sent.schedulerDecision.id, dry.decisionRef)
  const reused = n.store.get('dispatch', dry.decisionRef)
  assert.equal(reused.delegationId, sent.delegationRef.slice('delegation:'.length))
  assert.equal(rec.policyVersion, 1)
  assert.equal(reused.reuse.policyVersion, rec.policyVersion)
  assert.ok(reused.reuse.at >= rec.at)
  await assert.rejects(
    () => n.host.command(operator, 'task.send', { to: 'auto', text: '重复', decision: dry.decisionRef }),
    (e) => e.code === -32004 && /already been used/.test(e.message),
  )
})

test('点名 Agent 的显式模型不经过 autoModels，auto 时显式模型由调用方决定', async (t) => {
  const { fetch, calls } = fakeJev()
  const n = await autoNode(t, { fetch })
  const ref = `${n.config.alias || n.config.nodeId}/one`
  n.ctx.meshDispatch.policy.set({ agents: { [ref]: { autoModels: ['fx-a'] } } }, { by: 'test/@operator' })
  const send = (to) => taskCommand(n, operator, 'task.send', { to, text: '工作', model: { id: 'fx-b' } })
  const named = await send(ref)
  assert.equal(named.disposition, 'completed')
  assert.equal(calls.length, 0)
  const auto = await send('auto:' + ref)
  assert.equal(auto.disposition, 'completed')
  assert.equal(calls.length, 2)
  const last = n.store.get('dispatch', auto.schedulerDecision.id)
  assert.equal(last.policyVersion, 2)
  assert.equal(last.model.skipped, 'caller')
})

test('预演：五种拒绝原因与模型冲突均不重新决策', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const dry = await n.host.command(operator, 'task.send', { to: 'auto', text: 't', dryRun: true })
  const original = n.store.get('dispatch', dry.decisionRef)
  const calls = jev.calls.length
  const reject = async (ref, pattern, extra = {}) =>
    assert.rejects(
      () => n.host.command(operator, 'task.send', { to: 'auto', text: '正式', decision: ref, ...extra }),
      (e) => e.code === -32004 && pattern.test(e.message),
    )
  await reject('missing-decision', /not found/)
  for (const [change, pattern] of [
    [{ dryRun: false }, /not a dry-run/],
    [{ origin: { ...original.origin, node: 'other' } }, /different sender/],
    [{ origin: { ...original.origin, agent: 'other' } }, /different sender/],
    [{ delegationId: 'used' }, /already been used/],
    [{ at: Date.now() - DRY_RUN_TTL_MS - 1 }, /expired/],
  ]) {
    n.store.put('dispatch', dry.decisionRef, { ...original, ...change })
    await reject(dry.decisionRef, pattern)
  }
  n.store.put('dispatch', dry.decisionRef, original)
  await reject(dry.decisionRef, /Model conflicts/, { model: { id: 'different-model' } })
  assert.equal(jev.calls.length, calls)
  assert.equal(n.store.all('delegations').length, 0)
})

test('预演：调用方模型保存并复用，失败原样抛错并标记记录', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const dry = await n.host.command(operator, 'task.send', { to: 'auto:test/two', text: 't', model: { id: 'caller-model' }, dryRun: true })
  assert.equal(jev.calls.length, 2)
  const sent = await taskCommand(n, operator, 'task.send', { to: 'auto', text: 't', decision: dry.decisionRef })
  const rec = n.store.get('dispatch', dry.decisionRef)
  assert.equal(n.store.get('delegations', rec.delegationId).model.id, 'caller-model')
  assert.equal(sent.schedulerDecision.model, 'caller-model')
  assert.equal(jev.calls.length, 2)
  const fail = await autoNode(t, { fetch: async () => ({ ok: false, status: 503, text: async () => 'upstream down' }) })
  await assert.rejects(
    () => fail.host.command(operator, 'task.send', { to: 'auto', text: 't', dryRun: true }),
    (e) => e.code === -32603 && e.message === 'HTTP 503: upstream down',
  )
  assert.equal(fail.store.all('delegations').length, 0)
  assert.equal(fail.store.all('dispatch')[0].dryRun, true)
})

test('预演：参数组合校验', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  for (const [args, message] of [
    [{ to: 'test/one', dryRun: true }, 'dryRun only applies to to:auto'],
    [{ to: 'test/one', decision: 'ref' }, 'decision only applies to to:auto'],
    [{ to: 'auto', dryRun: true, decision: 'ref' }, 'dryRun and decision cannot be used together'],
  ])
    await assert.rejects(
      () => n.host.command(operator, 'task.send', { text: 't', ...args }),
      (e) => e.code === -32602 && e.message === message,
    )
  assert.equal(jev.calls.length, 0)
  // dryRun:false 等同未传：显式目标照常派发。
  const plain = await taskCommand(n, operator, 'task.send', { to: 'test/one', text: 't', dryRun: false })
  assert.ok(plain.delegationRef)
})

test('预演：校验失败不占用预演记录', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const dry = await n.host.command(operator, 'task.send', { to: 'auto', text: 't', dryRun: true })
  await assert.rejects(
    () => n.host.command(operator, 'task.send', { to: 'auto', text: 't', decision: dry.decisionRef, model: { id: 'different-model' } }),
    /Model conflicts/,
  )
  const sent = await taskCommand(n, operator, 'task.send', { to: 'auto', text: 't', decision: dry.decisionRef })
  assert.ok(sent.delegationRef)
})

test('预演：并发复用仅一个成功，目标失败仍原样返回且不改派', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, {
    fetch: jev.fetch,
    drivers: new Map([['one', new FixtureDriver(async () => ({ state: 'failed', text: '', hostError: 'fixture target unavailable' }))]]),
  })
  const dry = await n.host.command(operator, 'task.send', { to: 'auto', text: 't', dryRun: true })
  const calls = jev.calls.length
  const results = await Promise.allSettled([1, 2].map(() => taskCommand(n, operator, 'task.send', { to: 'auto', text: 't', decision: dry.decisionRef })))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /already been used/)
  const sent = results.find((r) => r.status === 'fulfilled').value
  assert.equal(sent.disposition, 'failed')
  assert.match(JSON.stringify(sent), /fixture target unavailable/)
  assert.equal(
    jev.calls.filter((c) => c.body.questions.node || c.body.questions.agent || c.body.questions.model).length,
    calls,
    '失败判定可以调用客户端，但不能重新调度',
  )
})

// 子进程运行 CLI 的 task send --to auto，以 operator 凭据连接节点。
function cliSend(n, text, flags) {
  const cli = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
  const adminFile = join(n.config.stateDir, 'operator.json')
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [cli, 'task', 'send', '--to', 'auto', '--text', text, '--socket', n.socket, '--admin-file', adminFile, '--json', ...flags],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let out = '',
      err = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, out, err }))
  })
}

test('CLI task send：--dry-run 与 --decision 走同一 command', async (t) => {
  const jev = fakeJev()
  const n = await autoNode(t, { fetch: jev.fetch })
  const invoke = (flags) => cliSend(n, 'CLI 任务', flags)
  const dry = await invoke(['--dry-run'])
  assert.equal(dry.code, 0, dry.err)
  const preview = JSON.parse(dry.out)
  assert.equal(preview.dryRun, true)
  assert.equal(n.store.all('delegations').length, 0)
  const calls = jev.calls.length
  const sent = await invoke(['--decision', preview.decisionRef, '--wait', '1s'])
  assert.equal(sent.code, 0, sent.err)
  assert.equal(JSON.parse(sent.out).schedulerDecision.id, preview.decisionRef)
  assert.equal(jev.calls.length, calls)
})

// synthetic：沿用额度窗口与 fakeJev 的现有数据形状，回放 11-17 的剩余额度。
test('任一额度窗口耗尽即排除，保留全部窗口文字', () => {
  const quota = {
    allowance: {
      type: 'subscription',
      windows: [
        { category: 'pool', window: '5h', remainingPercent: 0 },
        { category: 'pool', window: 'weekly', remainingPercent: 49 },
      ],
    },
  }
  const scope = { categories: ['pool'] }
  assert.equal(modelQuota(quota, scope).exhausted, true)
  assert.match(modelQuota(quota, scope).text, /5h.*weekly/)
  quota.allowance.windows[0].remainingPercent = 1
  assert.equal(modelQuota(quota, scope).exhausted, false)
  assert.equal(modelQuota(quota, { categories: ['missing'] }).exhausted, false)
  assert.equal(modelQuota(quota, { free: true }).exhausted, false)
})

test('已过重置时间的耗尽窗口是旧数据，不据此排除', () => {
  const now = 1_800_000_000_000
  const quota = {
    allowance: {
      type: 'subscription',
      windows: [
        { category: 'pool', window: '5h', remainingPercent: 0, resetAt: now - 1 },
        { category: 'pool', window: 'weekly', remainingPercent: 49, resetAt: now + 86_400_000 },
      ],
    },
  }
  assert.equal(modelQuota(quota, { categories: ['pool'] }, now).exhausted, false)
  quota.allowance.windows[0].resetAt = now + 60_000
  assert.equal(modelQuota(quota, { categories: ['pool'] }, now).exhausted, true)
  delete quota.allowance.windows[0].resetAt
  assert.equal(modelQuota(quota, { categories: ['pool'] }, now).exhausted, true, '没有重置时间按耗尽处理')
})

test('modelText uses host effort IDs and falls back to documented reasoning support', () => {
  const describe = (details) => modelText({ id: 'test', model: { id: 'test', ...details } }, {})
  const efforts = [{ id: 'low', name: 'Low' }, { id: 'ultra' }]
  assert.match(describe({ efforts, defaultEffort: 'low' }), /可选推理档位：low、ultra（默认 low）/)
  assert.match(describe({ efforts }), /可选推理档位：low、ultra$/)
  assert.match(describe({ reasoning: true }), /支持推理/)
  assert.doesNotMatch(describe({}), /推理/)
})

test('id 写成 [提供方, 模型] 数组时，选项、理由和报错写模型名，派发用原始 id', async () => {
  const id = '["gateway","deepseek-v4.1-flash"]'
  const { fetch, calls } = fakeJev()
  const cooling = '["gateway","glm-5.3"]'
  const { s } = schedulerFixture({
    fetch,
    models: { 'mac/dsh': [model(id, { officialName: 'DeepSeek V4.1 Flash' })], 'laptop/dsh': [model(cooling)] },
    cooldowns: { [`laptop/dsh/${cooling}`]: { scope: 'model', kind: 'transient', until: Date.now() + 60_000 } },
  })
  const chosen = await s.dispatch({ text: '查一下' }, ['mac/dsh'])
  assert.equal(chosen.model, id)
  assert.match(chosen.reason, /；模型 deepseek-v4\.1-flash（0\.70）$/)
  assert.match(calls.at(-1).body.questions.model.criteria.m1, /^模型 deepseek-v4\.1-flash（官方名 DeepSeek V4\.1 Flash）/)
  await assert.rejects(s.dispatch({ text: '查一下' }, ['laptop/dsh']), /glm-5\.3：冷却中/)
})

test('CLI effort survives auto dry-run reuse and rejects effort changes', async (t) => {
  const jev = fakeJev()
  const calls = []
  const driver = new FixtureDriver(async (job) => {
    calls.push(job.model)
    return { state: 'completed' }
  })
  const describe = driver.describe.bind(driver)
  driver.describe = () => ({ ...describe(), effortSelection: true })
  const n = await autoNode(t, { fetch: jev.fetch, drivers: new Map([['one', driver]]) })
  const invoke = (flags) => cliSend(n, 'work', flags)
  const invalid = await invoke(['--effort', 'high'])
  assert.notEqual(invalid.code, 0)
  assert.match(invalid.err, /--effort requires --model/)
  const dry = await invoke(['--model', 'chosen', '--effort', 'high', '--dry-run'])
  assert.equal(dry.code, 0, dry.err)
  const { decisionRef } = JSON.parse(dry.out)
  assert.equal(jev.calls.length, 2)
  await assert.rejects(
    n.host.command(operator, 'task.send', { to: 'auto', decision: decisionRef, text: 'work', model: { id: 'chosen', effort: 'low' } }),
    /Model conflicts with dry-run decision/,
  )
  const sent = await invoke(['--decision', decisionRef, '--wait', '1s'])
  assert.equal(sent.code, 0, sent.err)
  assert.equal(JSON.parse(sent.out).disposition, 'completed')
  assert.deepEqual(calls, [{ id: 'chosen', effort: 'high' }])
  assert.equal(jev.calls.length, 2)
})

test('Jev expands eligible models and preserves default effort choices when trimming', () => {
  const ref = 'node/agent'
  const ctx = { difficulty: 2, node: 'node', agent: 'agent', ref, effortSelection: true }
  const candidate = (id, efforts, stale = false) => ({
    id,
    model: model(id, { efforts, stale, defaultEffort: 'low' }),
    isDefault: false,
    policyHit: false,
    quotaText: null,
  })
  const m = candidate('model', [{ id: 'low' }, { id: 'high' }])
  const expanded = buildModelStep('work', {}, ctx, [m])
  assert.deepEqual(
    expanded.options.map((o) => o.key),
    ['model', 'model · low', 'model · high'],
  )
  assert.match(expanded.options[0].text, /宿主默认档位（low）/)
  assert.match(expanded.options[2].text, /推理档位 high/)
  assert.match(expanded.questions.model.instructions, /档位越高越慢/)
  for (const step of [
    buildModelStep('work', { agents: { [ref]: { autoEffort: false } } }, ctx, [m]),
    buildModelStep('work', {}, { ...ctx, effortSelection: false }, [m]),
    buildModelStep('work', {}, ctx, [candidate('model')]),
    buildModelStep('work', {}, ctx, [candidate('model', m.model.efforts, true)]),
  ])
    assert.equal(step.options.length, 1)

  const many = Array.from({ length: 140 }, (_, i) => candidate(`model-${i}`, m.model.efforts))
  const truncated = buildModelStep('work', {}, ctx, many)
  assert.equal(truncated.options.length, DECISION_MAX_CHOICES)
  assert.equal(truncated.truncated, 420 - DECISION_MAX_CHOICES)
  assert.equal(truncated.kept.filter((option) => option.effort === null).length, 140)
})

test('Jev makes one live lookup for missing or stale catalogs and falls back after failure', async () => {
  const ref = 'node/one'
  const old = model('old', { stale: true, efforts: [{ id: 'high' }] })
  let requests = 0
  const live = model('live', { efforts: [{ id: 'high' }] })
  for (const [cached, fresh] of [
    [[], [live]],
    [[old], [live]],
    [[old], null],
    [[], null],
  ]) {
    const { fetch, calls } = fakeJev((name, q) => (name === 'model' && q.criteria.m2 ? 'm2' : undefined))
    const { s, records } = schedulerFixture({
      fetch,
      agents: { [ref]: { online: true, modelSelection: true, effortSelection: true } },
      models: { [ref]: cached },
    })
    const before = requests
    s.options.liveModelsFor = async (target) => {
      assert.equal(target, ref)
      requests++
      if (!fresh) throw new Error('live query unavailable')
      return fresh
    }
    const picked = await s.dispatch({ text: 'work' }, [ref])
    assert.equal(requests, before + 1)
    assert.equal(picked.model, fresh ? 'live' : (cached[0]?.id ?? null))
    assert.equal(records.get(picked.id).effort, fresh ? 'high' : null)
    if (!fresh && cached.length) assert.deepEqual(Object.keys(calls[2].body.questions.model.criteria), ['m1'])
    if (!fresh && !cached.length) assert.equal(calls.length, 2)
    await s.dispatch({ text: 'work', model: { id: 'given' } }, [ref], { skipModel: true })
    assert.equal(requests, before + 1)
  }
})

test('Jev reuses its selected effort through preview, delegation, and driver input', async (t) => {
  const seen = []
  const d = new FixtureDriver(async (job) => {
    seen.push(job.model)
    return { state: 'completed' }
  })
  d.models = async () => ({ models: [{ id: 'selected-model', efforts: [{ id: 'high' }] }] })
  const describe = d.describe.bind(d)
  d.describe = () => ({ ...describe(), effortSelection: true })
  const { fetch, calls } = fakeJev((name) => (name === 'model' ? 'm2' : undefined))
  const n = await autoNode(t, { fetch, drivers: new Map([['one', d]]) })
  const send = (extra) => taskCommand(n, operator, 'task.send', { to: 'auto', text: 'work', ...extra })
  const dry = await send({ dryRun: true })
  const record = n.store.get('dispatch', dry.decisionRef)
  assert.equal(record.effort, 'high')
  assert.equal(record.selected.effort, 'high')
  assert.equal(dry.schedulerDecision.effort, 'high')
  assert.deepEqual(seen, [])
  const result = await send({ decision: dry.decisionRef })
  assert.equal(calls.length, 3)
  assert.equal(result.schedulerDecision.effort, 'high')
  assert.equal(result.disposition, 'completed')
  assert.deepEqual(seen, [{ id: 'selected-model', effort: 'high' }])
})

test('shared scheduler policy accepts only boolean autoEffort values on agent entries', () => {
  for (const autoEffort of [true, false]) {
    const input = { agents: { 'node/agent': { autoEffort, preference: 'prefer' } } }
    assert.deepEqual(validateSchedulerPolicy(input).agents, input.agents)
  }
  for (const autoEffort of [null, 'true', 1, {}]) {
    assert.throws(() => validateSchedulerPolicy({ agents: { 'node/agent': { autoEffort } } }), /autoEffort must be a boolean/)
  }
})

test('旧调度摘要只从同一前缀的委派原文补齐', async () => {
  const { dispatchTaskSummary } = await import('@agent-mesh/kernel/a2a')
  const prefix = '规则\n[助手交办]\n2026-1'
  const history = [{ role: 'ROLE_USER', parts: [{ text: prefix + '2-20 检查构建' }] }]
  assert.equal(dispatchTaskSummary(prefix, history), '2026-12-20 检查构建')
  assert.equal(dispatchTaskSummary(prefix + '1', history), '2026-11')
  assert.equal(dispatchTaskSummary('普通任务', history), '普通任务')
})

test('任务列表里的说明：助理派出的任务只写交办内容，固定的执行规则再长也不占位置', async () => {
  const { promptOf } = await import('@agent-mesh/kernel/a2a')
  const sent = (text) => [{ role: 'ROLE_USER', parts: [{ text }] }]
  assert.equal(promptOf(sent(`${'执行规则。'.repeat(100)}\n[助手交办]\n查一下明天上海的天气`)), '查一下明天上海的天气')
  assert.equal(promptOf(sent('普通任务')), '普通任务')
})
