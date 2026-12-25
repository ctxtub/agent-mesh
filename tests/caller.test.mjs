import assert from 'node:assert/strict'
import test from 'node:test'
import { connect } from '@agent-mesh/infra/ipc'
import { validateConfig } from './config.mjs'
import { fixturePlugins, hostPlugins, link, node, operator, pluginResolver, request, rpc, settleTask, TOKEN, taskCommand } from './helpers.mjs'

// worker 用合成宿主，caller 是被测的生产插件；组合表同时提供两者。
const mixedPlugins = { ...fixturePlugins, caller: hostPlugins.caller }
const runtimePlugin = pluginResolver(mixedPlugins)

test('caller-only host discovers and delegates with its own identity but cannot receive tasks', async (t) => {
  const n = await node(t, {
    plugins: mixedPlugins,
    agents: {
      worker: { plugin: 'fake', cwd: process.cwd() },
      caller: { plugin: 'caller', connector: 'caller-host' },
    },
    config: { peers: { peer: { alias: 'peer-node', inboundSecretEnv: 'TEST_TOKEN' } } },
  })
  const peer = await connect(n.socket, { role: 'host', id: 'caller-host', token: TOKEN })
  t.after(() => peer.close())
  const call = (method, args = {}) => peer.request('host.command', { agentId: 'caller', method, args })
  assert.equal(n.ctx.meshDrivers.has('caller'), false)
  assert.deepEqual(
    (await call('agents.list')).agents.map((a) => a.ref),
    ['test/worker'],
  )
  assert.equal((await fetch(`${n.http.url}/agents/caller/agent-card.json`)).status, 404)
  assert.equal((await rpc(n, 'caller', 'SendMessage', request())).status, 404)
  await assert.rejects(n.host.command(operator, 'task.send', { to: 'test/caller', text: 'no' }), /receiving agent/)
  await assert.rejects(n.ctx.meshAgentApi.rpc('caller', 'local:test', 'SendMessage', request()), /receiving agent/)
  await assert.rejects(call('doctor'), /Operator/)
  await assert.rejects(peer.request('host.command', { agentId: 'worker', method: 'agents.list' }), /cannot use/)
  await assert.rejects(call('task.send', { to: 'test/caller', text: 'no' }), /receiving agent/)
  const result = await settleTask(await call('task.send', { to: 'test/worker', text: 'hello', waitMs: 0 }), call)
  assert.equal(result.disposition, 'completed')
  assert.equal(result.task.metadata.mesh.source.agentId, 'caller')
  assert.equal(result.task.metadata.mesh.source.assurance, 'local-agent')
  assert.equal((await call('task.get', { ref: result.taskRef })).disposition, 'completed')
  const other = await taskCommand(n, operator, 'task.send', { to: 'test/worker', text: 'operator-owned' })
  await assert.rejects(call('task.get', { ref: other.taskRef }), /Delegation not found/)
  await assert.rejects(call('task.cancel', { ref: other.taskRef }), /Delegation not found/)
  assert.equal(
    (await call('task.list')).items.some((item) => item.taskRef === other.taskRef),
    false,
  )
  const remote = await node(t, { config: { nodeId: 'node-remote' } })
  link(n, 'remote', remote)
  const sent = await settleTask(await call('task.send', { to: 'remote/one', text: 'remote hello', waitMs: 0 }), call)
  assert.equal(sent.disposition, 'completed')
  assert.equal(sent.task.metadata.mesh.source.agentId, 'caller')
  assert.equal(sent.task.metadata.mesh.source.assurance, 'node-attested')
  const env = { TEST_TOKEN: TOKEN }
  for (const field of ['command', 'prefixArgs', 'cwd', 'hostFile', 'env']) {
    const input = structuredClone(n.test.input)
    input.agents.caller[field] = 'not-executable'
    assert.throws(() => validateConfig(input, env, { plugins: runtimePlugin }), /Caller-only identity does not execute tasks/)
  }
  const missingConnector = structuredClone(n.test.input)
  delete missingConnector.agents.caller.connector
  assert.throws(() => validateConfig(missingConnector, env, { plugins: runtimePlugin }), /connector: invalid string/)
  assert.throws(() => validateConfig({ ...n.test.input, defaultAgent: 'caller' }, env, { plugins: runtimePlugin }), /caller-only/)
})

test('info 段 callers 只带调用方身份字段（plugin、connector、host），不进 agents', async (t) => {
  const n = await node(t, {
    plugins: mixedPlugins,
    agents: {
      worker: { plugin: 'fake', cwd: process.cwd() },
      claude: { plugin: 'caller', host: 'claude-code', connector: 'caller-host' },
      bare: { plugin: 'caller', connector: 'bare-host' },
    },
  })
  const info = await n.host.observation.local('info', {})
  assert.deepEqual(
    info.agents.map((a) => a.agentRef.agentId),
    ['worker'],
  )
  assert.deepEqual(
    info.callers.map((c) => c.agentRef.agentId),
    ['claude', 'bare'],
  )
  const claude = info.callers.find((c) => c.agentRef.agentId === 'claude')
  assert.deepEqual(Object.keys(claude).sort(), ['agentRef', 'connector', 'host', 'plugin'])
  assert.equal(claude.plugin, 'caller')
  assert.equal(claude.host, 'claude-code')
  const bare = info.callers.find((c) => c.agentRef.agentId === 'bare')
  assert.deepEqual(Object.keys(bare).sort(), ['agentRef', 'connector', 'plugin'])
  assert.equal(bare.connector, 'bare-host')
})
