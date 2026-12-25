// provenance: synthetic instance IDs and isolated files, using the observed T3 provider and MCP configuration shapes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { antigravityMcpConfig, configureAntigravity } from '@agent-mesh/adapter-kit/antigravity-distribution'
import { BEGIN, END } from '../../../packages/collab/library/lib/settings/section.js'
import { validateConfig } from '../../config.mjs'
import { FixtureDriver, hostPlugins, link, node, operator, pluginResolver, request, rpc, tmpRoot, until } from '../../helpers.mjs'

function profileAt(profile) {
  mkdirSync(join(profile, 'config', 'skills'), { recursive: true })
  return realpathSync(profile)
}

const instanceDir = (root, id) => join(root, 'providers', 'antigravity', createHash('sha256').update(id).digest('hex'))

// 真实 T3 ACP 缓存，仅保留模型字段和最小校验标记。
const cacheFixture = JSON.parse(readFileSync(new URL('./fixtures/antigravity-models.json', import.meta.url), 'utf8'))

test('调用方模型目录按配置定位，失效时清空，略过未知字段', async (t) => {
  const root = tmpRoot()
  const userdata = join(root, 'userdata')
  const caches = join(root, 'caches')
  const id = cacheFixture.instanceId
  profileAt(instanceDir(userdata, id))
  mkdirSync(caches)
  writeFileSync(join(userdata, 'settings.json'), JSON.stringify({ providerInstances: { [id]: { driver: 'antigravity', enabled: true } } }))
  const mesh = await node(t, {
    plugins: hostPlugins,
    agents: { antigravity: { plugin: 'caller', host: 'antigravity', t3UserdataDir: userdata, t3CachesDir: caches } },
  })
  assert.equal(mesh.config.agents.antigravity.t3InstanceId, id)
  const observe = async () => {
    await mesh.ctx.meshModels.syncChannel()
    return (await mesh.host.observation.local('models', {})).callerModels.antigravity
  }
  assert.deepEqual(await observe(), [])
  const file = join(caches, id + '.json')
  const cache = {
    ...cacheFixture,
    unknown: true,
    auth: { ...cacheFixture.auth, unrelated: 'fixture' },
    models: [...cacheFixture.models.map((model) => ({ ...model, unknown: true })), { slug: 1 }, null],
  }
  writeFileSync(file, JSON.stringify(cache))
  const models = await observe()
  assert.deepEqual(
    models.map((m) => m.id),
    cacheFixture.models.map((m) => m.slug),
  )
  const gemini = models.find((m) => m.default)
  assert.equal(gemini.name, 'Gemini 4 Neon')
  assert.equal(gemini.defaultEffort, 'high')
  assert.deepEqual(
    gemini.efforts,
    ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id })),
  )
  assert.equal(models.find((m) => m.id === 'gemini-pro-orchestrator-argon').modelKey, 'gemini-pro-orchestrator-argon')
  assert.equal(models.find((m) => m.id === 'gemini-pro-orchestrator-argon').defaultEffort, undefined)
  for (const key of ['unknown', 'auth', 'aliases', 'instanceId', 'provenance']) assert.ok(models.every((m) => !Object.hasOwn(m, key)))

  for (const invalid of [
    '{invalid',
    'null',
    '{}',
    JSON.stringify({ ...cache, instanceId: 'other' }),
    JSON.stringify({ ...cache, auth: { status: 'unauthenticated' } }),
    JSON.stringify({ ...cache, models: [] }),
  ]) {
    writeFileSync(file, JSON.stringify(cache))
    assert.equal((await observe()).length, cacheFixture.models.length)
    writeFileSync(file, invalid)
    assert.deepEqual(await observe(), [])
  }
})

test('调用方模型随观察段复制，策略可录入，候选和接单查询仍只使用执行目录', async (t) => {
  const root = tmpRoot()
  const profile = profileAt(join(root, 'profile'))
  const id = cacheFixture.instanceId
  writeFileSync(join(root, id + '.json'), JSON.stringify(cacheFixture))
  const plugins = { fake: pluginResolver()('fake'), caller: hostPlugins.caller }
  const mesh = await node(t, {
    plugins,
    agents: { worker: { plugin: 'fake', cwd: root }, antigravity: { plugin: 'caller', host: 'antigravity', profile, t3InstanceId: id, t3CachesDir: root } },
    config: { scheduler: { decision: { apiKey: 'fixture-decision-key' } } },
  })
  await mesh.ctx.meshModels.syncChannel()
  const policy = { rules: ['编码优先交给 AGY'], agents: { 'test/antigravity': { info: 'AGY', preference: '编码优先' } } }
  const saved = await mesh.host.command(operator, 'policy.set', { policy })
  assert.deepEqual(saved.warnings, [])
  assert.deepEqual((await mesh.host.observation.local('policy', {})).agents, policy.agents)
  assert.deepEqual(mesh.ctx.meshDelegations.availableTargets(), ['test/worker'])
  await assert.rejects(mesh.host.command(operator, 'task.send', { to: 'auto:test/antigravity', text: 'preview', dryRun: true }), /No candidate targets/)
  await assert.rejects(mesh.host.command(operator, 'task.send', { to: 'test/antigravity', text: 'no' }), /receiving agent/)
  await assert.rejects(mesh.host.command(operator, 'models.list', { to: 'test/antigravity' }), /receiving agent/)
  assert.equal((await rpc(mesh, 'antigravity', 'SendMessage', request())).status, 404)

  mesh.config.topology = { role: 'secondary', primary: 'hub' }
  const hub = await node(t, {
    config: {
      nodeId: 'hub',
      alias: 'hub',
      topology: { primary: 'hub' },
      peers: { 'node-test': { alias: 'test', baseUrl: mesh.http.url, secretEnv: 'TEST_TOKEN' } },
    },
  })
  link(hub, 'test', mesh)
  const observation = await until(async () => {
    const [found] = (await hub.host.observation.query({}, { mesh: 'test', section: 'models' })).meshes
    return found.ok && found.sync.online && found
  })
  assert.equal(observation.sync.online, true)
  assert.deepEqual(observation.result.callerModels, (await mesh.host.observation.local('models', {})).callerModels)
  assert.ok(observation.result.models.every((m) => m.channelAgent !== 'antigravity'))
  await hub.ctx.meshModels.syncRemote()
  assert.deepEqual(hub.ctx.meshModels.modelsFor('test/antigravity'), [])
  assert.ok(hub.ctx.meshModels.channelList().models.every((m) => m.channelAgent !== 'antigravity'))
  await hub.ctx.meshDirectory.refresh()
  assert.ok(hub.ctx.meshDirectory.remoteRefs().includes('test/worker'))
  assert.ok(!hub.ctx.meshDelegations.availableTargets().includes('test/antigravity'))
})

test('T3 实例目录按显式路径、启用实例 ID 或唯一候选解析', () => {
  const root = tmpRoot()
  const profileOf = (agent) => {
    configureAntigravity(Object.assign(agent, { t3UserdataDir: root }))
    return agent.profile
  }
  const explicit = profileAt(join(root, 'explicit'))
  assert.equal(profileOf({ profile: explicit, t3InstanceId: 'ignored' }), explicit)
  assert.throws(() => profileOf({ profile: 'relative' }), /absolute path/)
  assert.throws(() => profileOf({ profile: join(root, 'missing') }), /must contain a config directory/)
  assert.throws(() => profileOf({}), /Cannot read T3 provider instances/)
  const settings = join(root, 'settings.json')
  const providerInstances = {
    first: { driver: 'antigravity', enabled: true },
    second: { driver: 'antigravity', enabled: false },
    other: { driver: 'codex', enabled: true },
  }
  const save = () => writeFileSync(settings, JSON.stringify({ providerInstances }))
  save()
  const first = profileAt(instanceDir(root, 'first'))
  assert.equal(profileOf({}), first)
  for (const id of ['second', 'other', 'missing']) {
    assert.throws(() => profileOf({ t3InstanceId: id }), /missing or disabled/)
  }
  providerInstances.second.enabled = true
  save()
  assert.throws(() => profileOf({}), /Multiple enabled T3 Antigravity instances/)
  assert.throws(() => profileOf({ t3InstanceId: 'second' }), /must contain a config directory/)
  const second = profileAt(instanceDir(root, 'second'))
  assert.equal(profileOf({ t3InstanceId: 'second' }), second)
  writeFileSync(settings, '{}')
  assert.throws(() => profileOf({}), /Invalid T3 providerInstances/)
})

test('空 MCP 配置可以初始化，坏 JSON 与不支持的文件形状原样保留', async () => {
  const profile = profileAt(tmpRoot())
  const path = join(profile, 'config', 'mcp_config.json')
  const adapter = antigravityMcpConfig({ profile })
  assert.equal((await adapter.list()).size, 0)
  const entry = { transport: 'http', url: 'http://127.0.0.1:1/mcp' }
  await adapter.apply('hindsight', entry)
  assert.deepEqual((await adapter.list()).get('hindsight'), entry)
  for (const source of ['', ' \r\n\t']) {
    writeFileSync(path, source)
    assert.equal((await adapter.list()).size, 0)
    await adapter.apply('hindsight', entry)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mcpServers: { hindsight: { serverUrl: entry.url } } })
  }
  await adapter.apply('hindsight', { ...entry, timeoutSeconds: 90 })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mcpServers.hindsight, { serverUrl: entry.url, timeoutSeconds: 90 })
  await adapter.apply('local', { transport: 'stdio', command: '/bin/cat', args: [], timeoutSeconds: 5 })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mcpServers.local, { command: '/bin/cat', args: [], timeoutSeconds: 5 })
  for (const source of ['{ invalid', 'null', '[]', '{"mcpServers":[]}']) {
    writeFileSync(path, source)
    await assert.rejects(adapter.list(), /Invalid Antigravity MCP/)
    await assert.rejects(adapter.apply('hindsight', entry), /Invalid Antigravity MCP/)
    await assert.rejects(adapter.remove('hindsight'), /Invalid Antigravity MCP/)
    assert.equal(readFileSync(path, 'utf8'), source)
  }
})

test('MCP 分发沿用托管记录、同名冲突和漂移，保留手工条目及额外字段', async (t) => {
  const profile = profileAt(tmpRoot())
  const agent = { plugin: 'caller', host: 'antigravity', connector: 't3', profile }
  const path = join(profile, 'config', 'mcp_config.json')
  const hand = { url: 'http://127.0.0.1:2/mcp', custom: true }
  const manual = { command: '/bin/cat', args: ['manual'], env: { FIXTURE: 'value' } }
  const save = (config) => writeFileSync(path, JSON.stringify(config))
  const read = () => JSON.parse(readFileSync(path, 'utf8'))
  save({ preference: true, mcpServers: { hand, agent_mesh: manual } })
  const mesh = await node(t, {
    plugins: hostPlugins,
    agents: { antigravity: agent },
    config: { mcp: { targets: ['antigravity'], nodeDir: join(profile, 'node-mcp') } },
  })
  const lib = mesh.ctx.meshMcps
  const adapter = hostPlugins.caller.mcpConfig(mesh.config.agents.antigravity)
  assert.deepEqual((await adapter.list()).get('hand'), { transport: 'http', ...hand })
  const distribute = () => lib.distributeAll()
  const skipped = (result, name) => result.skipped.find((row) => row.name === name && row.target === 'test/antigravity')
  assert.equal(skipped(await distribute(), 'agent_mesh').status, 'skipped-unmanaged')
  assert.deepEqual(read().mcpServers.agent_mesh, manual)

  save({ preference: true, mcpServers: { hand } })
  const url = 'http://127.0.0.1:1/mcp'
  await lib.update({ name: 'hindsight', text: JSON.stringify({ name: 'hindsight', auth: 'none', transport: 'http', url }) })
  const installed = read()
  assert.equal(installed.preference, true)
  assert.deepEqual(installed.mcpServers.hand, hand)
  assert.deepEqual(installed.mcpServers.hindsight, { serverUrl: url })
  assert.equal(installed.mcpServers.agent_mesh.command, process.execPath)
  assert.deepEqual(installed.mcpServers.agent_mesh.args.slice(1), ['mcp', '--host-file', mesh.config.agents.antigravity.hostFile])
  assert.ok((await lib.read('hindsight')).distributions.some((row) => row.targetAgentId === 'test/antigravity' && row.status === 'synced'))

  installed.mcpServers.hindsight.extra = { headers: true }
  save(installed)
  assert.equal(skipped(await distribute(), 'hindsight').status, 'drifted')
  assert.deepEqual(read(), installed)
  assert.equal((await lib.reinstall('hindsight', 'test/antigravity')).reinstalled.length, 1)
  await lib.update({ name: 'hindsight', delete: true })
  assert.deepEqual(read(), { preference: true, mcpServers: { hand, agent_mesh: installed.mcpServers.agent_mesh } })
})

test('Antigravity 可作为调用方派单，目录和入站均不把它当执行方', async (t) => {
  const profile = profileAt(tmpRoot())
  const antigravity = { plugin: 'caller', host: 'antigravity', connector: 't3', profile }
  const resolver = { plugins: pluginResolver(hostPlugins) }
  const config = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'test-node',
    alias: 'test',
    stateDir: join(profile, 'state'),
    agents: { antigravity },
  }
  assert.throws(() => validateConfig({ ...config, defaultAgent: 'antigravity' }, {}, resolver), /caller-only defaultAgent/)
  for (const [override, error] of [
    [{ host: 'other' }, /Invalid caller host/],
    [{ host: 'constructor' }, /Invalid caller host/],
    [{ mcpCommand: '/bin/false' }, /mcpCommand requires claude-code/],
    [{ command: '/bin/false' }, /Caller-only identity does not execute tasks/],
  ]) {
    assert.throws(() => validateConfig({ ...config, agents: { antigravity: { ...antigravity, ...override } } }, {}, resolver), error)
  }
  const mesh = await node(t, {
    plugins: hostPlugins,
    agents: {
      antigravity,
      worker: { plugin: 't3', host: 'dsh', connector: 'worker', t3InstanceId: 'acpLocal_dsh', t3ProjectId: 'workspace', runtimeMode: 'full-access' },
    },
    drivers: new Map([['worker', new FixtureDriver()]]),
    config: { settings: { targets: ['antigravity'] } },
  })
  const { agents, callers } = await mesh.host.observation.local('info', {})
  assert.deepEqual(
    agents.map((row) => row.agentRef.agentId),
    ['worker'],
  )
  assert.deepEqual(
    callers.map((row) => [row.agentRef.agentId, row.host]),
    [['antigravity', 'antigravity']],
  )
  assert.ok((await rpc(mesh, 'antigravity', 'SendMessage', request())).data.error)
  const { quotas } = await mesh.host.command(operator, 'quota.list', {})
  assert.equal(quotas['test/antigravity'].status, 'unsupported')
  const caller = mesh.ctx.meshSessions.hostScope('t3', { agentId: 'antigravity' })
  const sent = await mesh.host.command(caller, 'task.send', { to: 'test/worker', text: 'read-only fixture', waitMs: 0 })
  assert.ok(sent.delegationRef)
  const settingsFile = join(profile, 'AGENTS.md')
  assert.equal(hostPlugins.caller.settingsFile(mesh.config.agents.antigravity), settingsFile)
  writeFileSync(settingsFile, '# 手工设定\n\n')
  await mesh.host.command(operator, 'settings.update', { text: '# Mesh 设定\n' })
  assert.equal(readFileSync(settingsFile, 'utf8'), `# 手工设定\n\n${BEGIN}\n# Mesh 设定\n${END}\n`)
})
