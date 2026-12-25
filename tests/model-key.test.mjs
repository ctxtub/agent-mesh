// provenance: synthetic; model id shapes from model catalog entries.

import assert from 'node:assert/strict'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { modelKey } from '@agent-mesh/kernel/model-id'
import { Store } from '@agent-mesh/store'
import { CatalogManager } from '../packages/collab/models/lib/catalog.js'
import { buildModelMetaIndex } from '../packages/collab/models/lib/pricing.js'
import { node } from './helpers.mjs'

const DAY_MS = 24 * 3600 * 1000
const mkTask = (id, state, ms, extra = {}) => ({
  id,
  contextId: `ctx-${id}`,
  status: { state, timestamp: new Date(ms).toISOString() },
  history: [],
  artifacts: [],
  metadata: {},
  ...extra,
})

test('modelKey: host spellings of one official model merge, fusion stays intact', () => {
  const official =
    (...keys) =>
    (k) =>
      keys.includes(k)
  // Gemini 推理档位变体归一
  for (const id of ['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high']) assert.equal(modelKey(id), 'gemini-4-argon')
  // 网关与路由前缀
  assert.equal(modelKey('anthropic:claude-opus-5-5'), 'claude-opus-5-5')
  assert.equal(modelKey('custom:gateway:gateway-translate'), 'gateway-translate')
  assert.equal(modelKey('custom:magpie:gateway/gpt-6-1-sol'), 'gpt-6-1-sol')
  assert.equal(modelKey('auto/deepseek-v4.1-flash'), 'deepseek-v4-1-flash')
  // 写成 [提供方, 模型] 数组的 id 取模型，再按同样的规则归一
  assert.equal(modelKey('["gateway","deepseek-v4.1-flash"]'), 'deepseek-v4-1-flash')
  assert.equal(modelKey('["gateway","vendor/glm-5.3-high"]'), 'glm-5-3')
  // 点号版本与横杠版本归一
  assert.equal(modelKey('claude-fable-5.1'), 'claude-fable-5-1')
  assert.equal(modelKey('claude-fable-5-1-medium'), 'claude-fable-5-1')
  // 服务档保留在键尾，推理档位去掉（不论顺序）
  assert.equal(modelKey('swe-2-high-lightning'), 'swe-2-lightning')
  assert.equal(modelKey('swe-2-medium-lightning'), 'swe-2-lightning')
  assert.equal(modelKey('glm-5-2-max-1m'), 'glm-5-2-1m')
  assert.equal(modelKey('glm-5-2-none-1m'), 'glm-5-2-1m')
  assert.equal(modelKey('claude-opus-5-5-fast'), 'claude-opus-5-5-fast')
  assert.equal(modelKey('gpt-6-astra-priority'), 'gpt-6-astra-priority')
  // 官方目录里本身有的条目原样保留（-max 是模型名的一部分，不是档位）
  assert.equal(modelKey('qwen3-max', official('qwen3-max')), 'qwen3-max')
  assert.equal(modelKey('gemini-4-argon-high', official('gemini-4-argon-high')), 'gemini-4-argon-high')
  // 认不出的后缀不合并；单个词不剥
  assert.equal(modelKey('hy3-x'), 'hy3-x')
  assert.equal(modelKey('hy4free'), 'hy4free')
  assert.equal(modelKey('high'), 'high')
  // fusion 组合模型整体保留
  assert.equal(modelKey('fusion-x-medium'), 'fusion-x-medium')
  assert.equal(
    modelKey('fusion-x-medium', () => true),
    'fusion-x-medium',
  )
})

const listing = (id, cost, extra = {}) => ({ id, name: `${id} name`, limit: { context: 1000 }, cost: { input: cost, output: cost * 2 }, ...extra })

test('buildModelMetaIndex: first-party beats reseller listed earlier, provider recorded', () => {
  const index = buildModelMetaIndex({
    opencode: { models: { m: listing('deepseek-v4-pro', 1.74) } },
    deepseek: { models: { m: { ...listing('deepseek-v4-pro', 0.66), name: 'DeepSeek V4 Pro' } } },
  })
  const entry = index.get('deepseek-v4-pro')
  assert.equal(entry.provider, 'deepseek')
  assert.equal(entry.officialName, 'DeepSeek V4 Pro')
  assert.equal(entry.inputUSD, 0.66)
  assert.equal(entry.outputUSD, 1.32)
})

test('buildModelMetaIndex: multiple first-party providers follow FIRST_PARTY order', () => {
  // google 排在 FIRST_PARTY_PROVIDERS 的 deepseek 之前，即使 models.dev 中 deepseek 先出现
  const index = buildModelMetaIndex({
    deepseek: { models: { m: listing('shared-model', 3) } },
    google: { models: { m: listing('shared-model', 1) } },
  })
  assert.equal(index.get('shared-model').provider, 'google')
  assert.equal(index.get('shared-model').inputUSD, 1)
})

test('buildModelMetaIndex: resellers only → first; reseller beats plan providers', () => {
  const onlyResellers = buildModelMetaIndex({
    opencode: { models: { m: listing('r-model', 1) } },
    dinference: { models: { m: listing('r-model', 2) } },
  })
  assert.equal(onlyResellers.get('r-model').provider, 'opencode')
  const planThenReseller = buildModelMetaIndex({
    'openai-coding-plan': { models: { m: listing('p-model', 0) } },
    opencode: { models: { m: listing('p-model', 1) } },
    'zai-token-plan': { models: { m: listing('p-model', 0) } },
  })
  assert.equal(planThenReseller.get('p-model').provider, 'opencode')
})

test('buildModelMetaIndex: plan providers only → first kept; empty entries never win', () => {
  const onlyPlans = buildModelMetaIndex({
    'openai-coding-plan': { models: { m: listing('plan-model', 0) } },
    'zai-token-plan': { models: { m: listing('plan-model', 0) } },
  })
  assert.equal(onlyPlans.get('plan-model').provider, 'openai-coding-plan')
  // 厂商条目若无有效数据则不参与比较，转售商条目胜出
  const emptyFirstParty = buildModelMetaIndex({
    anthropic: { models: { m: { id: 'e-model' } } },
    opencode: { models: { m: listing('e-model', 2) } },
  })
  assert.equal(emptyFirstParty.get('e-model').provider, 'opencode')
})

test('buildModelMetaIndex: spelling variants share one canon entry; first-party wins across spellings', () => {
  const index = buildModelMetaIndex({
    neon: { models: { 'gpt-5-6-sol': { id: 'gpt-5-6-sol', name: 'GPT 5.6 Sol (neon)', cost: { input: 5, output: 30 } } } },
    openai: { models: { 'gpt-5.6-sol': { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', cost: { input: 4, output: 20 } } } },
  })
  assert.equal(index.size, 1)
  const entry = index.get('gpt-5-6-sol')
  assert.equal(entry.provider, 'openai')
  assert.equal(entry.inputUSD, 4)
})

test('CatalogManager withMeta: [provider, model] ids reach the official entry and keep the raw id', async () => {
  const official = { officialName: 'DeepSeek V4.1 Flash', contextWindow: 1000000, inputUSD: 0.1, outputUSD: 0.4, provider: 'deepseek' }
  const catalog = new CatalogManager({ metaSource: { lookup: (key) => (key === 'deepseek-v4-1-flash' ? official : null) } })
  const id = '["gateway","deepseek-v4.1-flash"]'
  const [model] = await catalog.syncAgent('dsh', { models: async () => ({ models: [{ id, name: 'deepseek-v4.1-flash' }] }) })
  assert.equal(model.id, id)
  assert.equal(model.modelKey, 'deepseek-v4-1-flash')
  assert.equal(model.metaMatch, 'exact')
  assert.equal(model.officialName, 'DeepSeek V4.1 Flash')
  assert.deepEqual(model.pricing, { inputUSD: 0.1, outputUSD: 0.4 })
})

test('CatalogManager withMeta: modelKey/officialName/priceSource/quotaScope on hit and miss', async () => {
  const catalog = new CatalogManager({
    metaSource: {
      lookup: (id) => (id === 'derived-model' ? { officialName: 'Base Model', contextWindow: 100000, inputUSD: 1, outputUSD: 2, provider: 'openai' } : null),
    },
    modelQuotaScope: (_agent, { id }) => (id === 'derived-model-medium' ? { categories: ['Pool A'] } : null),
  })
  const models = ['derived-model-medium', 'miss-model', 'derived-model-fast'].map((id) => ({ id }))
  const [hit, miss, fast] = await catalog.syncAgent('one', { models: async () => ({ models }) })
  assert.equal(hit.id, 'derived-model-medium')
  assert.equal(hit.metaMatch, 'derived')
  assert.equal(hit.metaId, 'derived-model')
  assert.equal(hit.modelKey, 'derived-model')
  assert.equal(hit.officialName, 'Base Model')
  assert.equal(hit.name, 'Base Model')
  assert.equal(hit.priceSource, 'openai')
  assert.deepEqual(hit.quotaScope, { categories: ['Pool A'] })
  assert.equal(miss.id, 'miss-model')
  assert.equal(miss.modelKey, 'miss-model')
  assert.equal(miss.officialName, null)
  assert.equal(miss.priceSource, null)
  assert.equal(miss.quotaScope, null)
  // 服务档变体没有自己的官方条目时不借用基础模型的数据
  assert.equal(fast.modelKey, 'derived-model-fast')
  assert.equal(fast.metaMatch, null)
  assert.equal(fast.pricing, null)
  assert.equal(fast.contextWindow, null)
  assert.equal(miss.metaMatch, null)
})

test('Store.taskStatsSince: agent/state grouping and ms boundary', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const boundary = Date.parse('2026-10-25T00:00:00.000Z')
  const put = (id, agent, state, ms) => store.createTask({ task: mkTask(id, state, ms), agent, owner: 'peer', binding: 'b' })
  put('in', 'one', S.COMPLETED, boundary)
  put('out', 'one', S.FAILED, boundary - 1)
  put('work', 'two', S.WORKING, boundary + 1)
  let stats = store.taskStatsSince(boundary)
  assert.deepEqual(stats.get('one'), { [S.COMPLETED]: 1 })
  assert.deepEqual(stats.get('two'), { [S.WORKING]: 1 })
  stats = store.taskStatsSince(boundary - 1)
  assert.deepEqual(stats.get('one'), { [S.COMPLETED]: 1, [S.FAILED]: 1 })
})

test('info agents carry tasks24h: buckets, 24h window, no tasks → zeros', async (t) => {
  const mesh = await node(t)
  const now = Date.now()
  const put = (id, agent, state, ms) => mesh.store.createTask({ task: mkTask(id, state, ms), agent, owner: 'peer', binding: 'b' })
  put('c1', 'one', S.COMPLETED, now - 1000)
  put('c2', 'one', S.COMPLETED, now - 2000)
  put('f1', 'one', S.FAILED, now - 1000)
  put('f2', 'one', S.REJECTED, now - 1000)
  put('x1', 'one', S.CANCELED, now - 1000)
  put('w1', 'one', S.SUBMITTED, now - 1000)
  put('w2', 'one', S.WORKING, now - 1000)
  put('w3', 'one', S.INPUT_REQUIRED, now - 1000)
  put('w4', 'one', S.AUTH_REQUIRED, now - 1000)
  put('edge-in', 'one', S.COMPLETED, now - DAY_MS + 60000)
  put('edge-out', 'one', S.COMPLETED, now - DAY_MS - 60000)
  // 7 天内、24 小时外的旧任务不计入
  put('old', 'one', S.COMPLETED, now - 4 * DAY_MS)
  const info = await mesh.host.observation.local('info', {})
  const one = info.agents.find((a) => a.agentId === 'test/one')
  const two = info.agents.find((a) => a.agentId === 'test/two')
  assert.deepEqual(one.tasks24h, { total: 10, completed: 3, failed: 2, canceled: 1, working: 4 })
  assert.deepEqual(two.tasks24h, { total: 0, completed: 0, failed: 0, canceled: 0, working: 0 })
})

test('taskPage({agent}) filters alone and combined; observeTasks passes it through only for received', async (t) => {
  const mesh = await node(t)
  const now = Date.now()
  const put = (id, agent, state, ms) => mesh.store.createTask({ task: mkTask(id, state, ms), agent, owner: 'peer', binding: 'b' })
  put('r1', 'one', S.COMPLETED, now - 1000)
  put('r2', 'one', S.WORKING, now - 2000)
  put('r3', 'two', S.COMPLETED, now - 3000)
  // 直接层：agent 单独、与 state 组合、不存在 agent、不传时不变
  assert.equal(mesh.store.taskPage({ agent: 'one' }).total, 2)
  assert.deepEqual(
    mesh.store.taskPage({ agent: 'one', state: S.COMPLETED }).items.map((i) => i.id),
    ['r1'],
  )
  assert.equal(mesh.store.taskPage({ agent: 'ghost' }).total, 0)
  assert.equal(mesh.store.taskPage().total, 3)
  assert.equal(mesh.store.taskPage({ limit: 10, offset: 0 }).total, 3)
  // 观察段透传
  const filtered = await mesh.host.observation.local('tasks', { kind: 'received', agent: 'one' })
  assert.equal(filtered.total, 2)
  assert.ok(filtered.items.every((i) => i.agent === 'one'))
  const combo = await mesh.host.observation.local('tasks', { kind: 'received', agent: 'one', state: S.COMPLETED })
  assert.equal(combo.total, 1)
  assert.equal(combo.items[0].id, 'r1')
  const ghost = await mesh.host.observation.local('tasks', { kind: 'received', agent: 'ghost' })
  assert.equal(ghost.total, 0)
  assert.deepEqual(ghost.items, [])
  // delegated 忽略 agent（不做 str 校验、不参与过滤）
  const delegated = await mesh.host.observation.local('tasks', { kind: 'delegated', agent: 123 })
  assert.equal(delegated.kind, 'delegated')
  // received 的 agent 仍走 str 校验
  await assert.rejects(() => mesh.host.observation.local('tasks', { kind: 'received', agent: 123 }), /agent/)
})
