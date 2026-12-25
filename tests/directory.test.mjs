import assert from 'node:assert/strict'
import test from 'node:test'
import { humanAgo } from '@agent-mesh/infra/peer-client'
import { AgentDirectory } from '../packages/collab/delegation/lib/directory.js'
import { FixtureDriver, link, node, operator, rpc, until } from './helpers.mjs'

// provenance: synthetic nodes and status frames.
test('node directory merges agents, coalesces refresh, rejects identity and preserves unreachable list', async (t) => {
  const a = await node(t),
    b = await node(t, { config: { nodeId: 'remote-node', alias: 'remote' } })
  link(a, 'remote', b)
  const d = a.ctx.meshDirectory
  await d.refresh()
  let list = await d.list({ agentId: 'one' })
  assert.deepEqual(
    list.agents.map((x) => x.ref),
    ['test/one', 'test/two', 'remote/one', 'remote/two'],
  )
  const wire = await b.ctx.meshDirectory.node()
  let calls = 0
  a.host.peer.rpc = async () => {
    calls++
    return { ...wire, agents: [...wire.agents, { agentRef: { agentId: 'bad.agent' } }] }
  }
  await Promise.all([d.observe('remote-node'), d.observe('remote-node')])
  assert.equal(calls, 1)
  assert.equal(d.cache.get('remote-node').agents.length, 2)
  a.host.peer.rpc = async () => ({ ...wire, mesh: { nodeId: 'foreign' } })
  await d.refresh()
  assert.equal(d.cache.get('remote-node').basis, 'status-rejected')
  assert.ok((await d.list(operator)).agents.filter((x) => x.remote).every((x) => x.status === 'unknown'))
  a.host.peer.rpc = async () => {
    throw Error('synthetic disconnected')
  }
  await d.refresh()
  list = await d.list(operator)
  assert.equal(list.agents.filter((x) => x.remote).length, 2)
  assert.ok(list.agents.filter((x) => x.remote).every((x) => x.status === 'unreachable' && typeof x.offlineForSec === 'number'))
})
test('unseen unreachable node is listed without fabricated Agent entries', async (t) => {
  const a = await node(t)
  a.config.peers.remote = { alias: 'remote', baseUrl: 'http://127.0.0.1:9', token: 'synthetic', timeoutMs: 100 }
  const list = await a.ctx.meshDirectory.list(operator)
  assert.ok(list.nodes.some((x) => x.nodeId === 'remote'))
  assert.equal(list.agents.filter((x) => x.remote).length, 0)
})
test('periodic refresh and stale snapshots are bounded', async (t) => {
  const a = await node(t),
    b = await node(t, { config: { nodeId: 'remote-node', alias: 'remote' } })
  link(a, 'remote', b)
  const d = new AgentDirectory({ config: a.config, node: a.host.node, drivers: a.ctx.meshDrivers, peer: a.host.peer }, { intervalMs: 20, maxAgeMs: 50 })
  t.after(() => d.close())
  d.start()
  await until(() => d.cache.get('remote-node')?.agents?.[0]?.online === true)
  b.ctx.meshDrivers.get('one').online = false
  await until(() => d.cache.get('remote-node')?.agents?.[0]?.online === false)
  d.cache.get('remote-node').checkedAt = new Date(0).toISOString()
  assert.equal((await d.list(operator)).agents.find((x) => x.remote).basis, 'stale')
})

test('a failing or nonresponsive local health probe cannot hide healthy Agents', async (t) => {
  const broken = new FixtureDriver(),
    stuck = new FixtureDriver(),
    healthy = new FixtureDriver()
  broken.health = () => {
    throw Error('private credential-shaped details')
  }
  stuck.health = () => new Promise(() => {})
  const n = await node(t, {
    drivers: new Map([
      ['broken', broken],
      ['stuck', stuck],
      ['healthy', healthy],
    ]),
  })
  n.ctx.meshDirectory.timeoutMs = 30
  const result = await n.host.command(operator, 'agents.list'),
    byId = Object.fromEntries(result.agents.map((a) => [a.agentRef.agentId, a]))
  assert.equal(byId.healthy.status, 'online')
  assert.equal(byId.broken.online, null)
  assert.equal(byId.broken.basis, 'health-error')
  assert.equal(byId.stuck.online, null)
  assert.equal(byId.stuck.basis, 'health-timeout')
  assert.equal(JSON.stringify(result).includes('private credential'), false)
  assert.equal(byId.broken.capabilities.resume, true)
  assert.equal((await rpc(n, null, 'mesh.node.agents')).data.result.agents.find((x) => x.agentRef.agentId === 'broken').basis, 'health-error')
})

test('directory rejects inconsistent health and does not trust plugin-supplied identity fields', async (t) => {
  const n = await node(t),
    driver = n.ctx.meshDrivers.get('one')
  driver.health = () => ({ online: null, status: 'online' })
  assert.equal((await n.ctx.meshDirectory.local('one')).basis, 'health-error')
  driver.health = () => ({ online: true, agentRef: { nodeId: 'foreign', agentId: 'foreign' }, private: 'must not leak' })
  const status = await n.ctx.meshDirectory.local('one')
  assert.deepEqual(status.agentRef, { nodeId: n.config.nodeId, agentId: 'one' })
  assert.equal(status.private, undefined)
  const stopped = await n.ctx.meshDirectory.local('one', AbortSignal.abort('caller-left'))
  assert.equal(stopped.online, null)
  assert.equal(stopped.basis, 'health-canceled')
})

test('humanAgo 边界', () => {
  const now = 1e12
  const day = 86400
  for (const [seconds, text] of [
    [0, '0s'],
    [59, '59s'],
    [60, '1m'],
    [3599, '59m'],
    [3600, '1h'],
    [4320, '1h12m'],
    [day, '1d'],
    [day + 3600, '1d1h'],
    [3 * day + 4 * 3600, '3d4h'],
    [-5, '0s'],
  ])
    assert.equal(humanAgo(new Date(now - seconds * 1000).toISOString(), now), text)
})

test('reachable offline/unknown Agents do not report offlineForSec', async (t) => {
  const a = await node(t),
    b = await node(t, { config: { nodeId: 'remote-node', alias: 'remote' } })
  link(a, 'remote', b)
  b.ctx.meshDrivers.get('one').online = false
  const list = await a.ctx.meshDirectory.list({ agentId: 'one' })
  assert.equal(list.agents.find((x) => x.ref === 'remote/one').offlineForSec, undefined)
  assert.equal(list.self.agentId, 'one')
  assert.equal(list.self.nodeId, a.config.nodeId)
})

// provenance: synthetic — 节点要汇总本机全部 Agent 的探测结果，回复会比单个 Agent 的探测超时更久。
test('node directory fetch waits longer than a single local health probe', async () => {
  const mesh = { nodeId: 'remote', alias: 'r' }
  const agent = {
    agentRef: { nodeId: 'remote', agentId: 'one' },
    mesh,
    plugin: 't3',
    host: 'codex',
    online: true,
    status: 'ready',
    capabilities: {},
  }
  const peer = {
    rpc: async () => {
      await new Promise((r) => setTimeout(r, 60))
      return { mesh, agents: [agent] }
    },
  }
  const dir = new AgentDirectory(
    {
      config: { nodeId: 'self', alias: 's', agents: {}, peers: { remote: { alias: 'r', baseUrl: 'https://remote.invalid', token: 't' } } },
      drivers: new Map(),
      peer,
    },
    { timeoutMs: 20, nodeTimeoutMs: 500 },
  )
  try {
    await dir.observe('remote')
    const entry = dir.cache.get('remote')
    assert.equal(entry.status, undefined)
    assert.deepEqual(
      entry.agents.map((a) => a.agentRef.agentId),
      ['one'],
    )
    assert.equal(dir.nodeTimeoutMs > dir.timeoutMs, true)
    assert.equal(new AgentDirectory({ config: {}, drivers: new Map(), peer }).nodeTimeoutMs, 8000)
  } finally {
    await dir.close()
  }
})
