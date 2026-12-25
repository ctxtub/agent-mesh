import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { validateSchedulerPolicy } from '../packages/collab/dispatch/lib/config.js'
import { agentPolicyFor, SchedulerPolicyService } from '../packages/collab/dispatch/lib/policy.js'
import { link, node, operator } from './helpers.mjs'

// 注入式时钟：与 channel-remote 同形，多刷几拍微任务让 doSync 的 await 链排净。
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
        for (let i = 0; i < 6; i++) await Promise.resolve()
      }
    },
    get size() {
      return timers.size
    },
  }
}

// 合成数据 service 桩：内存 store + 注入端口，默认目录含节点 hub/edge 与 Agent edge/one。
function fixture({ role = 'primary', primary = 'hub-primary', rpc, catalog, modelsFor, pluginNames, clock } = {}) {
  const store = new Store(':memory:')
  const errors = []
  const service = new SchedulerPolicyService({
    store,
    topology: () => ({ role, primary }),
    rpc:
      rpc ??
      (async () => {
        throw new Error('rpc not stubbed')
      }),
    catalog: catalog ?? (() => ({ nodes: ['hub', 'edge'], agents: [{ ref: 'edge/one', plugin: 'alpha' }] })),
    modelsFor,
    pluginNames: pluginNames ?? (() => []),
    validatePolicy: validateSchedulerPolicy,
    clock,
    diagnose: (e) => errors.push(e),
  })
  return { store, service, errors }
}

test('主节点 set/history/rollback：版本递增、快照完整、rollback 不改历史', () => {
  const { service } = fixture()
  // 无文档时观察视图为 version 0 + policy null（不用空策略兜底），to:auto 不可用。
  assert.deepEqual(service.view(), { version: 0, updatedAt: null, policy: null, source: 'primary' })
  // read 无文档：{version:0, policy:null, updatedAt:null}；sinceVersion 0 命中 unchanged。
  assert.deepEqual(service.read({}), { version: 0, policy: null, updatedAt: null })
  assert.deepEqual(service.read({ sinceVersion: 0 }), { unchanged: true, version: 0 })
  assert.throws(
    () => service.requireSnapshot(),
    (e) => e.code === -32004 && e.message === 'Scheduler policy is not set; use agent-mesh policy set on the primary',
  )
  const first = service.set({ rules: ['规则一'], preference: '便宜优先' }, { by: 'hub/@operator', note: '首次' })
  assert.equal(first.version, 1)
  assert.match(first.updatedAt, /^\d{4}-/)
  assert.deepEqual(first.warnings, [])
  const second = service.set({ rules: ['规则二'] }, { by: 'hub/@operator' })
  assert.equal(second.version, 2)
  assert.equal(service.read({}).version, 2)
  // read：sinceVersion 与当前一致 → unchanged；否则完整文档；负数/小数拒绝。
  assert.deepEqual(service.read({ sinceVersion: 2 }), { unchanged: true, version: 2 })
  assert.deepEqual(service.read({ sinceVersion: 1 }).policy.rules, ['规则二'])
  assert.throws(() => service.read({ sinceVersion: -1 }), /sinceVersion must be a non-negative integer/)
  assert.throws(() => service.read({ sinceVersion: 1.5 }), /sinceVersion must be a non-negative integer/)
  const history = service.history()
  assert.deepEqual(
    history.items.map((i) => i.version),
    [2, 1],
  )
  assert.equal(history.items[1].updatedBy, 'hub/@operator')
  assert.equal(history.items[1].note, '首次')
  const back = service.rollback(1, { by: 'hub/@operator' })
  assert.equal(back.version, 3)
  assert.deepEqual(service.view().policy.rules, ['规则一'])
  // rollback 只追加新版本，历史快照原样保留。
  assert.deepEqual(
    service.history().items.map((i) => i.version),
    [3, 2, 1],
  )
  assert.equal(service.history().items[0].note, 'rollback to v1')
  assert.throws(
    () => service.rollback(99, { by: 'hub/@operator' }),
    (e) => e.code === -32001 && /version not found/.test(e.message),
  )
  assert.throws(() => service.rollback(0, { by: 'hub/@operator' }), /version must be a positive integer/)
  // 非法策略整体拒绝，不产生版本。
  assert.throws(() => service.set({ rules: [], extra: 1 }, { by: 'x' }), /policy\.extra is not supported/)
  assert.throws(() => service.set('不是对象', { by: 'x' }), /policy must be an object|Expected object|Invalid/)
  assert.throws(() => service.set({}, { by: 'x', note: 'n'.repeat(501) }), /note/)
  assert.equal(service.view().version, 3)
})

test('从节点：set/rollback/read/history 一律 -32004 且未同步时视图为 null', () => {
  const { service } = fixture({ role: 'secondary' })
  assert.equal(service.view(), null)
  for (const call of [
    () => service.set({ rules: [] }, { by: 'edge/@operator' }),
    () => service.rollback(1, { by: 'edge/@operator' }),
    () => service.read({}),
    () => service.history(),
  ])
    assert.throws(call, (e) => e.code === -32004 && e.message === 'Scheduler policy is hosted by the primary')
})

test('warnings：目录未知节点/Agent 与文本提及但无 Agent 承载的插件名', () => {
  const { service } = fixture({
    catalog: () => ({ nodes: ['hub'], agents: [{ ref: 'hub/one', plugin: 'alpha' }] }),
    pluginNames: () => ['ghost-host', 'alpha'],
  })
  const res = service.set(
    {
      rules: ['让 Ghost-Host 评审结果'],
      preference: 'alpha 适合轻量任务',
      nodes: { ghost: { info: '不存在的节点' }, hub: { info: '存在' } },
      agents: { 'edge/ghost': { info: '不存在的 Agent' }, 'hub/one': { info: '存在' } },
      models: {},
      exclude: ['edge/ghost', 'hub/one/extra'],
    },
    { by: 'hub/@operator' },
  )
  assert.ok(res.warnings.includes('policy.nodes["ghost"] names an unknown node'))
  assert.ok(res.warnings.includes('policy.agents["edge/ghost"] names an unknown agent'))
  assert.ok(res.warnings.includes('policy.exclude entry "edge/ghost" names an unknown agent'))
  // hub/one/extra 前两段命中已知 ref；alpha 在目录中有 Agent 承载——都不告警。
  assert.ok(res.warnings.every((w) => !w.includes('hub/one') && !w.includes('"alpha"')))
  assert.ok(res.warnings.includes('policy text mentions plugin "ghost-host" but no agent in the directory uses it'))
})

test('warnings 反例：目录中存在该插件的 Agent 时不报', () => {
  const { service } = fixture({
    catalog: () => ({ nodes: ['hub'], agents: [{ ref: 'hub/two', plugin: 'ghost-host' }] }),
    pluginNames: () => ['ghost-host'],
  })
  const res = service.set(
    { rules: ['让 Ghost-Host 评审结果'], nodes: { hub: {} }, agents: { 'hub/two': {} }, models: {}, exclude: [] },
    { by: 'hub/@operator' },
  )
  assert.deepEqual(res.warnings, [])
})

test('从节点同步：完整响应写缓存；unchanged 不写缓存只刷新联系时间', async () => {
  const clock = fakeClock()
  const calls = []
  const { store, service } = fixture({
    role: 'secondary',
    clock,
    rpc: async (target, method, params) => {
      calls.push({ target, method, params })
      if (calls.length === 1) return { version: 2, policy: { rules: ['远端规则'] }, updatedAt: '2026-01-01T00:00:00.000Z' }
      return { unchanged: true, version: 2 }
    },
  })
  await service.syncOnce()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { target: 'hub-primary', method: 'mesh.scheduler.policy.read', params: {} })
  const cache = store.get('scheduler-policy-cache', 'current')
  assert.equal(cache.version, 2)
  assert.deepEqual(cache.policy.rules, ['远端规则'])
  assert.equal(cache.syncedAt, new Date(100000).toISOString())
  const view = service.view()
  assert.equal(view.source, 'cache')
  assert.equal(view.version, 2)
  assert.equal(view.updatedAt, '2026-01-01T00:00:00.000Z')
  // 再次同步带 sinceVersion；unchanged 命中 → 缓存文档原样（不重写 syncedAt）。
  const puts = []
  const realPut = store.put.bind(store)
  store.put = (bucket, key, value) => {
    puts.push(bucket)
    return realPut(bucket, key, value)
  }
  await service.syncOnce()
  assert.deepEqual(calls[1].params, { sinceVersion: 2 })
  assert.deepEqual(puts, [])
  assert.deepEqual(store.get('scheduler-policy-cache', 'current'), cache)
})

test('同步失败：响应非法或 RPC 失败只记诊断，沿用既有缓存', async () => {
  const clock = fakeClock()
  const calls = []
  let response = { version: 1, policy: { rules: ['v1'] }, updatedAt: '2026-01-02T00:00:00.000Z' }
  const { store, service, errors } = fixture({
    role: 'secondary',
    clock,
    rpc: async (t, m, params) => {
      calls.push(params)
      if (response instanceof Error) throw response
      return response
    },
  })
  await service.syncOnce()
  assert.equal(store.get('scheduler-policy-cache', 'current').version, 1)
  // 非法响应（负版本）→ 诊断，缓存不动。
  response = { version: -1, policy: {}, updatedAt: null }
  await service.syncOnce()
  // 非法 policy 形状 → 诊断，缓存不动。
  response = { version: 5, policy: { bogus: true }, updatedAt: null }
  await service.syncOnce()
  // RPC 失败 → 诊断，缓存仍是 v1。
  response = new Error('primary down')
  await service.syncOnce()
  assert.equal(errors.length, 3)
  assert.equal(store.get('scheduler-policy-cache', 'current').version, 1)
  assert.equal(service.view().version, 1)
  assert.equal(service.view().source, 'cache')
  // unchanged 与缓存版本不一致也按失败处理。
  response = { unchanged: true, version: 9 }
  await service.syncOnce()
  assert.equal(errors.length, 4)
  assert.equal(store.get('scheduler-policy-cache', 'current').version, 1)
  // 主节点返回第 0 版（尚未设置策略）：不写缓存、不刷新联系时间，缓存保留 v1，记一条诊断。
  response = { version: 0, policy: null, updatedAt: null }
  await service.syncOnce()
  assert.equal(errors.length, 5)
  assert.match(String(errors[4].message), /not set on the primary/)
  assert.equal(store.get('scheduler-policy-cache', 'current').version, 1)
  assert.equal(service.view().version, 1)
})

test('从节点 start：立即同步一次，之后经注入时钟每 60 秒续排', async () => {
  const clock = fakeClock()
  let calls = 0
  const { service } = fixture({ role: 'secondary', clock, rpc: async () => (++calls, { version: 1, policy: {}, updatedAt: null }) })
  service.start()
  await service.syncOnce()
  assert.equal(calls, 1)
  assert.equal(clock.size, 1)
  await clock.advance(60000)
  assert.equal(calls, 2)
  assert.equal(clock.size, 1)
  service.close()
  assert.equal(clock.size, 0)
  // 非从节点 start 是空操作。
  const { service: primary } = fixture({ role: 'primary', clock })
  primary.start()
  assert.equal(calls, 2)
})

// 真节点装配：primary 持有权威文档，secondary 经 mesh.scheduler.policy.read 同步。
async function policyPair(t, { secondaryConfig = {} } = {}) {
  const primary = await node(t, { config: { nodeId: 'hub-primary', alias: 'hub' } })
  const secondary = await node(t, {
    config: {
      nodeId: 'edge-node',
      alias: 'edge',
      peers: { 'hub-primary': { alias: 'hub', baseUrl: primary.http.url, secretEnv: 'TEST_TOKEN' } },
      topology: { primary: 'hub' },
      ...secondaryConfig,
    },
  })
  link(secondary, 'hub', primary)
  link(primary, 'edge', secondary)
  return { primary, secondary }
}

test('命令面：operator 在主节点 set/history/rollback；host 与从节点 set 被拒', async (t) => {
  const { primary, secondary } = await policyPair(t)
  const host = { id: 'host', agentId: 'one' }
  const set = await primary.host.command(operator, 'policy.set', { policy: { rules: ['全网规则'], preference: '省钱' }, note: '首次发布' })
  assert.equal(set.version, 1)
  assert.deepEqual(set.warnings, [])
  const show = await primary.host.command(host, 'policy.show')
  assert.equal(show.version, 1)
  assert.equal(show.source, 'primary')
  assert.equal(show.updatedBy, 'hub/@operator')
  assert.equal(show.note, '首次发布')
  const history = await primary.host.command(host, 'policy.history')
  assert.deepEqual(
    history.items.map((i) => i.version),
    [1],
  )
  const back = await primary.host.command(operator, 'policy.rollback', { version: 1 })
  assert.equal(back.version, 2)
  // host 身份写命令被 operator 门禁拒绝（先于角色检查）。
  await assert.rejects(primary.host.command(host, 'policy.set', { policy: {} }), (e) => e.code === -32004 && e.message === 'Operator command required')
  await assert.rejects(primary.host.command(host, 'policy.rollback', { version: 1 }), (e) => e.code === -32004 && e.message === 'Operator command required')
  // 从节点经命令面写入：过了门禁后被服务层角色检查拒绝，不转发。
  await assert.rejects(
    secondary.host.command(operator, 'policy.set', { policy: {} }),
    (e) => e.code === -32004 && e.message === 'Scheduler policy is hosted by the primary',
  )
  await assert.rejects(
    secondary.host.command(operator, 'policy.rollback', { version: 1 }),
    (e) => e.code === -32004 && e.message === 'Scheduler policy is hosted by the primary',
  )
})

test('mesh.scheduler.policy.read：完整/unchanged/未认证/从节点拒绝', async (t) => {
  const { primary, secondary } = await policyPair(t)
  await primary.host.command(operator, 'policy.set', { policy: { rules: ['远端规则'] } })
  const full = await secondary.host.peer.rpc('hub-primary', 'mesh.scheduler.policy.read', {})
  assert.equal(full.version, 1)
  assert.deepEqual(full.policy.rules, ['远端规则'])
  assert.match(full.updatedAt, /^\d{4}-/)
  const unchanged = await secondary.host.peer.rpc('hub-primary', 'mesh.scheduler.policy.read', { sinceVersion: 1 })
  assert.deepEqual(unchanged, { unchanged: true, version: 1 })
  await assert.rejects(secondary.host.peer.rpc('hub-primary', 'mesh.scheduler.policy.read', { sinceVersion: -1 }), (e) => e.code === -32602)
  // 未认证的调用方被拒。
  await assert.rejects(
    primary.host.nodeRpc('ghost-owner', 'mesh.scheduler.policy.read', {}),
    (e) => e.code === -32004 && e.message === 'Authentication required',
  )
  // 从节点自己接到 read：鉴权通过后被角色检查拒绝。
  await assert.rejects(
    primary.host.peer.rpc('edge-node', 'mesh.scheduler.policy.read', {}),
    (e) => e.code === -32004 && e.message === 'Scheduler policy is hosted by the primary',
  )
})

test('从节点端到端同步：缓存视图供命令面消费，调度策略读缓存', async (t) => {
  const { primary, secondary } = await policyPair(t)
  await primary.host.command(operator, 'policy.set', { policy: { rules: ['全网规则'], preference: '省钱' } })
  await secondary.ctx.meshDispatch.policy.syncOnce()
  const cache = secondary.store.get('scheduler-policy-cache', 'current')
  assert.equal(cache.version, 1)
  assert.deepEqual(cache.policy.rules, ['全网规则'])
  const show = await secondary.host.command({ id: 'host', agentId: 'one' }, 'policy.show')
  assert.equal(show.version, 1)
  assert.equal(show.source, 'cache')
  assert.match(show.syncedAt, /^\d{4}-/)
  assert.equal(show.updatedBy, undefined)
  const policy = await secondary.host.command({ id: 'host', agentId: 'one' }, 'scheduler.policy')
  assert.equal(policy.source, 'cache')
  assert.equal(policy.version, 1)
  assert.deepEqual(policy.rules, ['全网规则'])
})

test('主/独立节点未设置策略：to:auto（含 dryRun）报 -32004 并指引 policy set', async (t) => {
  const n = await node(t, { config: { scheduler: { decision: { apiKey: 'test-key' } } } })
  for (const args of [
    { to: 'auto', text: '任务' },
    { to: 'auto', text: '任务', dryRun: true },
  ])
    await assert.rejects(
      n.host.command(operator, 'task.send', args),
      (e) => e.code === -32004 && e.message === 'Scheduler policy is not set; use agent-mesh policy set on the primary',
    )
})

test('从节点同步到第 0 版（主节点未设置）：缓存仍为空，to:auto 报未同步', async (t) => {
  const { secondary } = await policyPair(t, { secondaryConfig: { scheduler: { decision: { apiKey: 'test-key' } } } })
  await secondary.ctx.meshDispatch.policy.syncOnce()
  assert.equal(secondary.ctx.meshDispatch.policy.view(), null)
  assert.equal(secondary.store.get('scheduler-policy-cache', 'current'), undefined)
  for (const args of [
    { to: 'auto', text: '任务' },
    { to: 'auto', text: '任务', dryRun: true },
  ])
    await assert.rejects(
      secondary.host.command(operator, 'task.send', args),
      (e) => e.code === -32004 && e.message === 'Scheduler policy not synced from primary',
    )
})

test('从节点未同步：view 为空、to:auto（含 dryRun）报 -32004', async (t) => {
  // primary 指向不可达地址：同步失败只记诊断，缓存保持为空。
  const secondary = await node(t, {
    config: {
      nodeId: 'edge-node',
      alias: 'edge',
      peers: { 'hub-primary': { alias: 'hub', baseUrl: 'http://127.0.0.1:9', secretEnv: 'TEST_TOKEN', timeoutMs: 500 } },
      topology: { primary: 'hub' },
      scheduler: { decision: { apiKey: 'test-key' } },
    },
  })
  await secondary.ctx.meshDispatch.policy.syncOnce()
  assert.equal(secondary.ctx.meshDispatch.policy.view(), null)
  const host = { id: 'host', agentId: 'one' }
  // scheduler.policy 会顺带读技能清单，从节点要向主节点取共享技能；这里主节点不可达，换成空清单。
  secondary.ctx.meshSkills.listShared = async () => ({ items: [] })
  const policy = await secondary.host.command(host, 'scheduler.policy')
  assert.equal(policy.source, 'cache')
  assert.equal(policy.version, null)
  assert.equal(policy.syncedAt, null)
  assert.deepEqual(policy.rules, [])
  for (const args of [
    { to: 'auto', text: '任务' },
    { to: 'auto', text: '任务', dryRun: true },
  ])
    await assert.rejects(
      secondary.host.command(operator, 'task.send', args),
      (e) => e.code === -32004 && e.message === 'Scheduler policy not synced from primary',
    )
})

test('autoModels 只接收字符串数组，目录缺项仅提示', () => {
  const ref = 'edge/one'
  const { service } = fixture({ modelsFor: () => [{ id: 'vendor/one', modelKey: 'family' }, { id: 'present' }] })
  const policy = (autoModels) => ({ agents: { [ref]: { autoModels } } })
  for (const invalid of [null, 'vendor/one', [1], [false], {}])
    assert.throws(() => service.set(policy(invalid), { by: 'hub/@operator' }), /autoModels must be an array of strings/)
  assert.deepEqual(service.set(policy([]), { by: 'hub/@operator' }).warnings, [])
  const models = ['vendor/one', 'family', 'present', 'missing']
  const saved = service.set(policy(models), { by: 'hub/@operator' })
  assert.deepEqual(saved.warnings, ['policy.agents["edge/one"].autoModels entry "missing" names an unknown model'])
  assert.deepEqual(service.requireSnapshot().policy.agents[ref].autoModels, models)
  assert.equal(service.requireSnapshot().version, saved.version)
  const empty = fixture({ modelsFor: () => [] }).service
  assert.deepEqual(empty.set(policy(['missing']), { by: 'hub/@operator' }).warnings, [])
})

test('creditLimits 只接收正数门槛加模型数组，目录缺项仅提示', () => {
  const ref = 'edge/one'
  const { service } = fixture({ modelsFor: () => [{ id: 'present' }] })
  const policy = (creditLimits) => ({ agents: { [ref]: { creditLimits } } })
  const invalid = [null, {}, [300], [{ below: 300 }], [{ below: 0, models: [] }], [{ below: '300', models: [] }], [{ below: 300, models: [1] }]]
  for (const value of [...invalid, [{ below: 300, models: [], note: 'x' }], Array(9).fill({ below: 1, models: [] })])
    assert.throws(() => service.set(policy(value), { by: 'hub/@operator' }), /creditLimits must be an array/)
  const limits = [
    { below: 300, models: ['present', 'missing'] },
    { below: 100, models: [] },
  ]
  assert.deepEqual(service.set(policy(limits), { by: 'hub/@operator' }).warnings, [
    'policy.agents["edge/one"].creditLimits entry "missing" names an unknown model',
  ])
  assert.deepEqual(service.requireSnapshot().policy.agents[ref].creditLimits, limits)
})

// 真实策略里共用条目的形状（节选）：说明与偏好整段相同，cloud/codex 另有不同的偏好。
const BUDDY = {
  info: '示例助手 经 T3 的 ACP 实例接单，积分制，国产多家模型',
  preference: '日常任务首选；内容审核较严，敏感话题避开。模型偏好：编码任务先用 kimi-k3.1-pro，再用 glm-5.4，然后 glm-5.3。',
  autoEffort: false,
  autoModels: ['kimi-k3.1-pro', 'glm-5.4', 'glm-5.3', 'hy4std', 'hy4flash-free', 'deepseek-v4.1-flash'],
}
const CODEX_ONLY_CLOUD = '编码任务排在 laptop/codex 之后（与 laptop/codex 共用同一份 ChatGPT 额度，VPS 内存小）。'

test('agentPolicyFor：共用条目按字段被精确键覆盖，精确键没写的字段沿用', () => {
  const policy = {
    agents: {
      '*/coder': BUDDY,
      '*/codex': { info: 'OpenAI Codex 经 T3 接单', preference: '擅长编码实施', autoModels: ['gpt-6.2-sol', 'gpt-6.1-terra'] },
      'cloud/codex': { preference: CODEX_ONLY_CLOUD, info: 'cloud 上的 Codex，2G 内存的 Linux VPS' },
      'laptop/coder': { autoModels: ['kimi-k3.1-pro'] },
      'mac/dsh': { info: 'mac 上的 DSH' },
    },
  }
  // 只有共用条目：原样取到同一对象。
  assert.equal(agentPolicyFor(policy, 'cloud/coder'), BUDDY)
  assert.deepEqual(agentPolicyFor(policy, 'mac/coder'), BUDDY)
  // 精确键只覆盖 autoModels：其余字段（含 autoEffort: false）沿用共用条目。
  assert.deepEqual(agentPolicyFor(policy, 'laptop/coder'), { ...BUDDY, autoModels: ['kimi-k3.1-pro'] })
  // 精确键覆盖 info 与 preference，autoModels 沿用。
  assert.deepEqual(agentPolicyFor(policy, 'cloud/codex'), {
    info: 'cloud 上的 Codex，2G 内存的 Linux VPS',
    preference: CODEX_ONLY_CLOUD,
    autoModels: ['gpt-6.2-sol', 'gpt-6.1-terra'],
  })
  assert.equal(agentPolicyFor(policy, 'laptop/codex').preference, '擅长编码实施')
  // 只有精确键、没有共用条目：就是精确键本身；两者都没有：undefined。
  assert.equal(agentPolicyFor(policy, 'mac/dsh'), policy.agents['mac/dsh'])
  assert.equal(agentPolicyFor(policy, 'cloud/claude'), undefined)
  // 不同 agentId 之间互不串；精确键里的 undefined 字段不覆盖共用值；不改写策略本身。
  assert.equal(agentPolicyFor({ agents: { '*/x': { info: 'A' }, 'n/x': { info: undefined, preference: 'P' } } }, 'n/x').info, 'A')
  assert.deepEqual(policy.agents['laptop/coder'], { autoModels: ['kimi-k3.1-pro'] })
  // 无策略 / 无 agents / 非法 ref 都返回 undefined。
  for (const empty of [null, undefined, {}, { agents: undefined }]) assert.equal(agentPolicyFor(empty, 'cloud/coder'), undefined)
  assert.equal(agentPolicyFor(policy, 'coder'), undefined)
})

test('校验接受 */<agentId> 键，仍拒绝缺段的键；exclude 只认精确 ref', () => {
  const ok = validateSchedulerPolicy({
    agents: { '*/coder': BUDDY, 'cloud/coder': { preference: '只放轻量任务' } },
    exclude: ['cloud/coder/glm-5.3'],
  })
  assert.deepEqual(Object.keys(ok.agents), ['*/coder', 'cloud/coder'])
  assert.deepEqual(ok.agents['*/coder'].autoModels, BUDDY.autoModels)
  for (const bad of ['coder', '*/', '/coder', '*/a/b'])
    assert.throws(() => validateSchedulerPolicy({ agents: { [bad]: { info: 'x' } } }), /agents key ".*" must be <node>\/<agent> or \*\/<agent>/)
  assert.throws(() => validateSchedulerPolicy({ agents: { '*/coder': { autoModels: [1] } } }), /agents\["\*\/coder"\]\.autoModels must be an array of strings/)
})

test('warnings：*/x 任一节点有该 Agent 即不报 unknown agent，autoModels 按所有匹配 Agent 的目录合并核对', () => {
  const catalog = () => ({
    nodes: ['cloud', 'mac', 'laptop'],
    agents: [
      { ref: 'cloud/coder', plugin: 'coder' },
      { ref: 'mac/coder', plugin: 'coder' },
      { ref: 'laptop/codex', plugin: 'codex' },
    ],
  })
  const catalogs = {
    'cloud/coder': [{ id: 'kimi-k3.1-pro' }, { id: 'glm-5.4' }],
    'mac/coder': [{ id: 'glm-5.3' }, { id: 'family', modelKey: 'hy4' }],
    'laptop/codex': [{ id: 'gpt-6.2-sol' }],
  }
  const { service } = fixture({ catalog, modelsFor: (ref) => catalogs[ref] ?? [] })
  const saved = service.set(
    { agents: { '*/coder': { autoModels: ['kimi-k3.1-pro', 'glm-5.3', 'hy4', 'ghost-model'] }, '*/codex': { autoModels: ['gpt-6.2-sol'] } } },
    { by: 'hub/@operator' },
  )
  // kimi 只在 cloud 目录、glm-5.3 只在 mac 目录、hy4 是 mac 的 modelKey：合并后都认；ghost 哪里都没有；gpt 不算 coder 的目录。
  assert.deepEqual(saved.warnings, ['policy.agents["*/coder"].autoModels entry "ghost-model" names an unknown model'])
  // 没有任何节点有该 agentId：报 unknown agent（精确键与共用键同口径）。
  const unknown = service.set(
    { agents: { '*/ghost': { info: 'x' }, 'laptop/ghost': { info: 'y' }, 'laptop/codex': { preference: 'z' } } },
    { by: 'hub/@operator' },
  )
  assert.deepEqual(unknown.warnings, ['policy.agents["*/ghost"] names an unknown agent', 'policy.agents["laptop/ghost"] names an unknown agent'])
  // 所有匹配 Agent 的目录都为空（远端目录尚未缓存）：不核对。
  const empty = fixture({ catalog, modelsFor: () => [] }).service
  assert.deepEqual(empty.set({ agents: { '*/coder': { autoModels: ['ghost-model'] } } }, { by: 'hub/@operator' }).warnings, [])
  // exclude 维持精确 ref：共用写法按未知 Agent 提示。
  assert.deepEqual(service.set({ exclude: ['*/coder'] }, { by: 'hub/@operator' }).warnings, ['policy.exclude entry "*/coder" names an unknown agent'])
})
