// provenance: synthetic skill distribution snapshots and observe responses.

import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOLS } from '@agent-mesh/contracts/commands'
import { buildAgentStep } from '../packages/collab/dispatch/lib/steps.js'
import { node } from './helpers.mjs'

const item = (name, mesh, agent, status = 'synced') => ({
  name,
  description: '第一句。第二句。',
  distributions: [{ targetNodeId: mesh, targetAgentId: agent, status }],
})

test('skills match actual distribution mesh and Agent, not scope tags', async (t) => {
  const n = await node(t)
  n.ctx.meshSkills.listLocal = async () => ({
    items: [
      item('installed', 'node-test', 'test/one'),
      item('other', 'node-test', 'test/two'),
      item('foreign', 'remote', 'test/one'),
      item('pending', 'node-test', 'test/one', 'pending'),
      { name: 'tag-only', 'agentMesh-agentId': ['*'] },
    ],
  })
  assert.deepEqual(await n.ctx.meshDispatch.skillsFor('test/one'), [{ name: 'installed', description: '第一句。第二句。' }])
})

test('remote skills share pending/cache, refresh with directory interval and retain on failure', async (t) => {
  const n = await node(t)
  n.config.peers.remote = { alias: 'remote-node', baseUrl: 'http://127.0.0.1:9' }
  const dispatch = n.ctx.meshDispatch
  let calls = 0,
    fail = false,
    name = 'old'
  n.host.peer.rpc = async (key, method, params) => {
    calls++
    assert.equal(key, 'remote')
    assert.equal(method, 'mesh.node.observe')
    assert.deepEqual(params, { section: 'skills' })
    if (fail) throw Error('synthetic failure')
    return { items: [item(name, 'remote', 'remote-node/one'), item('wrong-node', 'other', 'remote-node/one')] }
  }
  assert.deepEqual(
    await Promise.all([dispatch.skillsFor('remote-node/one'), dispatch.skillsFor('remote/one')]),
    Array(2).fill([{ name: 'old', description: '第一句。第二句。' }]),
  )
  assert.equal(calls, 1)
  name = 'new'
  await dispatch.skillsFor('remote-node/one')
  assert.equal(calls, 1)
  n.ctx.meshDirectory.intervalMs = 0
  assert.equal((await dispatch.skillsFor('remote-node/one'))[0].name, 'new')
  fail = true
  assert.equal((await dispatch.skillsFor('remote-node/one'))[0].name, 'new')
  n.config.peers.never = { alias: 'never', baseUrl: 'http://127.0.0.1:9' }
  n.host.peer.rpc = async () => {
    throw Error('synthetic failure')
  }
  assert.deepEqual(await dispatch.skillsFor('never/one'), [])
})

test('policy command available to host returns empty policy and skill names without decision secrets', async (t) => {
  const n = await node(t)
  const host = { id: 'host', agentId: 'one' }
  n.ctx.meshSkills.listLocal = async () => ({ items: [item('installed', 'node-test', 'test/one')] })
  const empty = await n.host.command(host, 'scheduler.policy')
  assert.deepEqual(empty, {
    rules: [],
    preference: '',
    nodes: {},
    agents: {},
    models: {},
    exclude: [],
    version: 0,
    updatedAt: null,
    source: 'primary',
    syncedAt: null,
    skills: { 'test/one': ['installed'], 'test/two': [] },
  })
  // 策略字段经公共策略服务写入；decision 是本机配置。
  n.config.scheduler = { decision: { apiKey: 'secret-value', endpoint: 'https://private.example' } }
  await n.ctx.meshDispatch.policy.set(
    { rules: ['rule'], preference: 'pref', nodes: { test: { info: 'device' } }, agents: {}, models: {}, exclude: ['test/two'] },
    { by: 'test/@operator' },
  )
  const result = await n.host.command(host, 'scheduler.policy')
  assert.deepEqual(Object.keys(result).sort(), [
    'agents',
    'exclude',
    'models',
    'nodes',
    'preference',
    'rules',
    'skills',
    'source',
    'syncedAt',
    'updatedAt',
    'version',
  ])
  assert.deepEqual(result.skills, { 'test/one': ['installed'] })
  assert.equal(result.version, 1)
  assert.equal(result.source, 'primary')
  assert.equal(JSON.stringify(result).includes('secret-value'), false)
  assert.equal(JSON.stringify(result).includes('private.example'), false)
  const tool = TOOLS.find((t) => t.name === 'agent_mesh_dispatch_policy')
  assert.equal(tool.method, 'scheduler.policy')
  assert.deepEqual(tool.inputSchema.properties, {})
  await assert.rejects(n.host.command(host, 'scheduler.policy', { extra: true }), /Unknown argument extra/)
})

test('node skills in state include first sentence capped at 80 Unicode characters', () => {
  const step = buildAgentStep(
    'task',
    {},
    {
      difficulty: 0,
      node: 'n',
      skills: [
        { name: 'short', description: '第一句。第二句。' },
        { name: 'long', description: '字'.repeat(81) + '。后句。' },
        { name: 'english', description: 'First sentence. Second sentence.' },
      ],
    },
    [{ ref: 'n/a', agent: 'a', quota: null, stats: null }],
  )
  assert.match(step.state.skills, /short：第一句。/)
  assert.equal(step.state.skills.includes('第二句'), false)
  assert.ok(step.state.skills.includes('long：' + '字'.repeat(80)))
  assert.equal(step.state.skills.includes('字'.repeat(81)), false)
  assert.equal(step.state.skills.includes('Second sentence'), false)
  assert.equal(step.options[0].text.includes('技能'), false)
})
