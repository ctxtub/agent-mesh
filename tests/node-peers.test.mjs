// provenance: synthetic config, credentials and HTTP servers only.

import assert from 'node:assert/strict'
import test from 'node:test'
import { PeerClient } from '@agent-mesh/infra/peer-client'
import { validateConfig } from './config.mjs'
import { link, node, request, rpc, TOKEN } from './helpers.mjs'

const env = { OUT: 'o'.repeat(32), IN: 'i'.repeat(32) }
const base = () => ({
  schemaVersion: 'mesh.config/2',
  nodeId: 'local-node',
  alias: 'local',
  stateDir: '/tmp/mesh-test-synthetic',
  agents: { one: { plugin: 'fixture' } },
  peers: { 'laptop-primary': { alias: 'laptop', baseUrl: 'https://laptop.invalid', secretEnv: 'OUT', inboundSecretEnv: 'IN' } },
})
const validate = (c) => validateConfig(c, env, { plugins: () => ({}) })
test('节点配置：校验方向、名称和不认识的键', () => {
  const c = validate(base())
  assert.equal(c.peers['laptop-primary'].token, env.OUT)
  assert.equal(c.peers['laptop-primary'].inboundToken, env.IN)
  for (const change of [
    (c) => (c.peers = { 'laptop/one': c.peers['laptop-primary'] }),
    (c) => (c.peers['laptop-primary'].cardUrl = 'x'),
    (c) => (c.peers['laptop-primary'].rpcUrl = 'x'),
    (c) => delete c.peers['laptop-primary'].secretEnv,
    (c) => (c.peers['laptop-primary'] = { alias: 'laptop' }),
    (c) => (c.peers.other = { alias: 'laptop', inboundSecretEnv: 'IN' }),
    (c) => (c.peers['laptop-primary'].alias = 'local'),
    (c) => (c.peers['laptop-primary'].alias = 'local-node'),
    (c) => (c.peers.other = { alias: 'other-alias', inboundSecretEnv: 'IN' }),
    (c) => (c.peers['laptop-primary'].baseUrl = 'https://laptop.invalid/path'),
    (c) => (c.peers['laptop-primary'].baseUrl = 'http://remote.invalid'),
  ]) {
    const value = base()
    change(value)
    assert.throws(() => validate(value))
  }
  const onlyIn = base()
  delete onlyIn.peers['laptop-primary'].baseUrl
  delete onlyIn.peers['laptop-primary'].secretEnv
  assert.doesNotThrow(() => validate(onlyIn))
  const grant = base()
  grant.shell = { grants: [{ from: 'laptop/*', unixUser: 'synthetic' }] }
  assert.equal(validate(grant).shell.grants[0].from, 'laptop-primary/*')
})
test('node authentication and path separation preserve required tokens and source attestation', async (t) => {
  const a = await node(t),
    b = await node(t, { config: { nodeId: 'laptop-primary', alias: 'laptop' } })
  link(a, 'laptop', b)
  assert.deepEqual(a.ctx.meshDelegations.resolve('laptop/one'), a.ctx.meshDelegations.resolve('laptop-primary/one'))
  assert.throws(
    () => a.ctx.meshDelegations.resolve('missing/one'),
    (e) => e.code === -32004 && e.message === 'Target node is not configured',
  )
  assert.equal((await rpc(b, null, 'mesh.node.agents', {}, 'wrong')).status, 401)
  assert.equal((await rpc(b, null, 'mesh.node.agents')).data.result.agents.length, 2)
  assert.equal((await rpc(b, null, 'SendMessage', request())).status, 404)
  assert.equal((await rpc(b, 'one', 'mesh.node.agents')).status, 404)
  for (const id of ['new-agent', 'one']) {
    const wire = request('synthetic', { metadata: { mesh: { source: { nodeId: a.config.nodeId, agentId: id } } } })
    assert.ok((await rpc(b, 'two', 'SendMessage', wire)).data.result.task)
  }
  const spoof = request('synthetic', { metadata: { mesh: { source: { nodeId: 'foreign', agentId: 'one' } } } })
  assert.equal((await rpc(b, 'one', 'SendMessage', spoof)).data.error.message, 'Source is not attested by this principal')
})
test('peer client derives card, agent RPC and node RPC paths from one origin', async (t) => {
  const { createServer } = await import('node:http')
  const paths = []
  let origin
  const server = createServer(async (req, res) => {
    paths.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET')
      return res.end(
        JSON.stringify({
          name: 'synthetic',
          skills: [],
          supportedInterfaces: [{ url: origin + '/a2a/one', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        }),
      )
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks))
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(
    () =>
      new Promise((r) => {
        server.close(r)
        server.closeAllConnections()
      }),
  )
  const client = new PeerClient({ peers: { remote: { alias: 'r', baseUrl: origin, token: TOKEN, timeoutMs: 1000 } } })
  await client.rpc('remote/one', 'GetTask', {})
  await client.rpc('remote', 'mesh.node.agents', {})
  assert.deepEqual(paths, ['/agents/one/agent-card.json', '/a2a/one', '/mesh'])
  assert.ok(client.cards.has('remote/one'))
})

test('不认识的顶层键和节点键直接拒绝', () => {
  for (const key of ['memory', 'inbound', 'node', 'connectors'])
    assert.throws(() => validate({ ...base(), [key]: {} }), { code: -32602, message: `${key} is not supported` })
  const input = base()
  input.peers['laptop-primary'].cardUrl = 'https://laptop.invalid/card'
  assert.throws(() => validate(input), { code: -32602, message: 'peers.laptop-primary.cardUrl is not supported' })
})

test('topology resolves roles and canonicalizes peers', () => {
  assert.deepEqual(validate(base()).topology, { role: 'standalone', primary: null })
  for (const primary of ['local', 'local-node']) assert.deepEqual(validate({ ...base(), topology: { primary } }).topology, { role: 'primary', primary: null })
  for (const primary of ['laptop', 'laptop-primary']) {
    const skills = { targets: { one: '/tmp/synthetic-skills' }, timeoutMs: 200 }
    const normalized = validate({ ...base(), topology: { primary }, skills })
    assert.deepEqual(normalized.topology, { role: 'secondary', primary: 'laptop-primary' })
    assert.deepEqual(normalized.skills, skills)
  }
  for (const topology of [null, [], {}, { primary: '' }, { primary: 'unknown' }, { primary: 'laptop/one' }]) {
    assert.throws(() => validate({ ...base(), topology }), { code: -32602 })
  }
  const inbound = base()
  inbound.peers['laptop-primary'] = { alias: 'laptop', inboundSecretEnv: 'IN' }
  assert.throws(() => validate({ ...inbound, topology: { primary: 'laptop' } }), /peer with baseUrl/)
})
