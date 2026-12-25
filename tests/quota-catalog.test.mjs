// provenance: synthetic scripts/credentials/server; usage and response shapes from task-a real samples.

import assert from 'node:assert/strict'
import test from 'node:test'
import { pluginNames, runtimePlugin } from '@agent-mesh/base'
import { canon, modelKey, tail } from '@agent-mesh/kernel/model-id'
import { CatalogManager } from '../packages/collab/models/lib/catalog.js'
import { QuotaManager, STALE_QUOTA_MAX_AGE_MS } from '../packages/collab/models/lib/quota.js'

test('caller configuration and unsupported outcomes', async () => {
  const configure = runtimePlugin('caller').configure
  for (const host of [undefined, 'claude-code']) assert.doesNotThrow(() => configure({ connector: 'c', host }))
  for (const config of [{ host: 'bad' }, { host: 'claude-code', mcpCommand: 'relative/claude' }]) assert.throws(() => configure({ connector: 'c', ...config }))
  const q = await new QuotaManager({ quotaRows: { caller: runtimePlugin('caller').quota } }).getQuota('c', { plugin: 'caller' })
  assert.equal(q.status, 'unsupported')
  assert.match(q.reason, /未声明 host/)
})
// 合并键与官方元数据匹配与宿主无关：同一组真实宿主 id 形状，只靠 kernel 规则 + 官方目录归一。
const baseIds = [
  'gemini-4-argon',
  'gemini-3-8-flash',
  'claude-opus-5-5',
  'gpt-oss-120b',
  'gpt-6-1-sol',
  'glm-5-2',
  'claude-sonnet-4-6',
  'deepseek-v4-1-flash',
  'claude-opus-4-8',
]
const metaSource = { lookup: (id) => (baseIds.includes(id) ? { contextWindow: 100, inputUSD: 1 } : null) }
const cases = [
  ['gemini-4-argon-medium', 'gemini-4-argon', 'derived'],
  ['gemini-3.8-flash-high', 'gemini-3-8-flash', 'derived'],
  ['claude-opus-5-5-low', 'claude-opus-5-5', 'derived'],
  ['gpt-oss-120b-medium', 'gpt-oss-120b', 'derived'],
  ['claude-opus-5-5-medium', 'claude-opus-5-5', 'derived'],
  ['gpt-6-1-sol-medium', 'gpt-6-1-sol', 'derived'],
  ['glm-5-2-1m', 'glm-5-2-1m', null],
  ['claude-sonnet-4-6-thinking-1m', 'claude-sonnet-4-6-thinking-1m', null],
  ['swe-2-high', 'swe-2', null],
  ['fusion-claude-opus-5-high-sidekick-swe-2-medium', 'fusion-claude-opus-5-high-sidekick-swe-2-medium', null],
  ['anthropic:claude-opus-5-5', 'claude-opus-5-5', 'exact'],
  ['custom:magpie:gateway/gpt-6-1-sol', 'gpt-6-1-sol', 'exact'],
  ['custom:gateway:deepseek-v4.1-flash', 'deepseek-v4-1-flash', 'exact'],
  ['openai-api:jev', 'jev', null],
  ['auto/deepseek-v4.1-flash', 'deepseek-v4-1-flash', 'exact'],
  ['gateway/claude-opus-4.8', 'claude-opus-4-8', 'exact'],
  ['gateway/gateway-translate', 'gateway-translate', null],
]
for (const [id, key, match] of cases)
  test(`model metadata: ${id}`, async () => {
    const catalog = new CatalogManager({ metaSource })
    const [item] = await catalog.syncAgent('a', { models: async () => ({ models: [{ id }] }) })
    assert.equal(item.modelKey, key)
    assert.equal(item.metaMatch, match)
    assert.equal(item.metaId, match === null ? null : key)
    assert.equal(item.pricing === null, match === null)
  })
test('model metadata helpers: tail strips gateway prefixes; plugins no longer declare meta keys', () => {
  assert.equal(tail('custom:magpie:gateway/gpt-6-1-sol'), 'gpt-6-1-sol')
  assert.equal(canon('GPT-6.1_Sol'), 'gpt-6-1-sol')
  for (const h of pluginNames()) assert.equal(runtimePlugin(h).modelMetaKeys, undefined)
  for (const id of ['gpt-oss-120b', 'qwen3-embedding-8b']) assert.equal(modelKey(id), id)
})
test('探测失败时沿用上次成功的额度并标为旧数据；超过时限或从未成功则如实 unknown', async () => {
  const windows = [{ category: 'pool', window: '5h', remainingPercent: 0, resetAt: Date.now() + 3600_000 }]
  let next = { ok: true, allowance: { type: 'subscription', windows } }
  const q = new QuotaManager({ quotaRows: { fake: { probe: async () => next } } })
  const cfg = { plugin: 'fake' }
  assert.equal((await q.getQuota('a', cfg, { force: true })).status, 'healthy')
  next = { ok: false, reason: '网络失败：请求超时（10000ms）' }
  const stale = await q.getQuota('a', cfg, { force: true })
  assert.equal(stale.status, 'healthy')
  assert.equal(stale.stale, true)
  assert.deepEqual(stale.allowance.windows, windows)
  assert.match(stale.reason, /沿用上次探测结果.*请求超时/)
  assert.equal(q.cachedQuotas.get('a').ttl, Math.min(q.failureCacheTtlMs, q.cacheTtlMs), '沿用时仍按失败短 TTL 缓存')
  q.lastGood.get('a').updatedAt -= STALE_QUOTA_MAX_AGE_MS + 1
  assert.equal((await q.getQuota('a', cfg, { force: true })).status, 'unknown')
  assert.equal((await q.getQuota('b', cfg, { force: true })).status, 'unknown', '从未成功过')
  next = { ok: true, allowance: { type: 'subscription', windows } }
  const fresh = await q.getQuota('a', cfg, { force: true })
  assert.equal(fresh.stale, undefined)
  assert.equal(fresh.reason, undefined)
})
