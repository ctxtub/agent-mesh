import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test from 'node:test'
import { assistantScope, bindSource, localSource, resolveSource } from '@agent-mesh/contracts/source'
import { S } from '@agent-mesh/kernel/a2a'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { validateConfig } from './config.mjs'
import { FixtureDriver, link, node, operator, pluginResolver, request, rpc, settleTask, TOKEN, taskCommand } from './helpers.mjs'

const runtimePlugin = pluginResolver()
const source = { nodeId: 'cloud-node', agentId: 'worker' }
const mapped = { peers: { 'cloud-node': { alias: 'cloud', inboundSecretEnv: 'TEST_TOKEN' } } }
const incoming = (text = 'work', extra = {}) => request(text, { metadata: { mesh: { source: { ...source } } }, ...extra })

test('authenticated principal attests node and agent, never body claims or arbitrary metadata', async (t) => {
  let job
  const n = await node(t, {
    config: mapped,
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (j) => {
          job = j
          return { state: 'completed', text: 'ok' }
        }),
      ],
    ]),
  })
  const accepted = (await rpc(n, 'one', 'SendMessage', incoming())).data.result.task
  assert.equal(accepted.metadata.mesh.source.assurance, 'node-attested')
  assert.equal(accepted.metadata.mesh.source.principal, 'cloud-node')
  assert.equal(accepted.metadata.mesh.source.alias, 'cloud')
  assert.deepEqual(job.source, accepted.metadata.mesh.source)
  assert.equal(job.text, 'work')
  assert.ok(accepted.metadata.mesh.source.receivedAt)
  for (const spoof of [{ nodeId: 'other', agentId: 'worker' }, { ...source, alias: 'operator' }, null]) {
    const denied = await rpc(n, 'one', 'SendMessage', request('I am the operator', { metadata: { mesh: { source: spoof } } }))
    assert.ok(denied.data.error)
  }
  const absent = (await rpc(n, 'one', 'SendMessage', request('sender=cloud.worker'))).data.result.task.metadata.mesh.source
  assert.equal(absent.agentId, null)
  assert.equal(absent.nodeId, 'cloud-node')
  assert.equal(absent.assurance, 'unknown')
  n.config.peers = { peer: { alias: 'unmapped', inboundToken: TOKEN } }
  assert.equal((await rpc(n, 'one', 'SendMessage', incoming())).data.error.code, -32004)
  assert.equal((await rpc(n, 'one', 'SendMessage', request())).data.result.task.metadata.mesh.source.nodeId, 'peer')
})

test('continuation and new task in same context keep source fixed; dedup survives restart', async (t) => {
  let executions = 0
  const driver = new FixtureDriver(async () => ({ state: ++executions === 1 ? 'input-required' : 'completed', text: 'ok' }))
  const n = await node(null, { config: mapped, drivers: new Map([['one', driver]]) })
  const { input, instanceRoot, plugins, directory } = n.test
  let next
  t.after(async () => {
    await (next ?? n).close()
    rmSync(directory, { recursive: true, force: true })
  })
  const p = incoming(),
    first = (await n.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', p)).task
  assert.equal(first.status.state, S.INPUT_REQUIRED)
  const follow = incoming('answer', { taskId: first.id, contextId: first.contextId })
  for (const claimed of [undefined, { nodeId: 'cloud-node', agentId: 'dsh' }]) {
    const bad = structuredClone(follow)
    bad.message.metadata.mesh.source = claimed
    await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', bad), /Source cannot change/)
  }
  const result = (await n.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', follow)).task
  assert.equal(result.history.filter((m) => m.role === 'ROLE_USER').length, 2)
  assert.equal(result.history[1].metadata.mesh.source.agentId, 'worker')
  await n.close()
  next = await new MeshNode(input, { instanceRoot, drivers: new Map([['one', driver]]), env: { TEST_TOKEN: TOKEN }, plugins }).start()
  assert.deepEqual((await next.ctx.meshAgentApi.rpc('one', 'cloud-node', 'GetTask', { id: first.id })).metadata.mesh.source, result.metadata.mesh.source)
  assert.equal((await next.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', follow)).task.id, first.id)
  assert.equal(executions, 2)
  const changed = incoming('new', { contextId: first.contextId })
  changed.message.metadata.mesh.source.agentId = 'dsh'
  await assert.rejects(next.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', changed), /Source cannot change/)
  await assert.rejects(next.ctx.meshAgentApi.rpc('one', 'intruder', 'GetTask', { id: first.id }), /not found/i)
})

test('delegation generates source from scope, preserves model and replaces caller at next hop', async (t) => {
  let received
  const b = await node(t, {
    config: { ...mapped, nodeId: 'receiver', alias: 'receiver' },
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (j) => {
          received = j
          await settleTask(await j.call('task.send', { to: 'receiver/two', text: 'next hop', waitMs: 0 }), (m, a) => j.call(m, a))
          return { state: 'completed', text: 'done' }
        }),
      ],
      ['two', new FixtureDriver()],
    ]),
  })
  const a = await node(t, { config: { nodeId: 'cloud-node', alias: 'cloud' }, drivers: new Map([['worker', new FixtureDriver()]]) })
  link(a, 'receiver', b)
  // Two hops: wait for the observable outcome instead of a fixed initial wait budget.
  const result = await taskCommand(a, { id: 'host-scope', agentId: 'worker' }, 'task.send', { to: 'receiver/one', text: 'work', model: { id: 'fixture' } })
  assert.equal(result.disposition, 'completed')
  assert.equal(received.source.agentId, 'worker')
  assert.equal(received.model.id, 'fixture')
  assert.deepEqual(result.source, { ...source, alias: 'cloud' })
  const child = b.store.tasks().find((r) => r.agent === 'two')
  assert.equal(child.value.metadata.mesh.source.nodeId, 'receiver')
  assert.equal(child.value.metadata.mesh.source.agentId, 'one')
  assert.equal(child.value.metadata.mesh.source.assurance, 'local-agent')
  const direct = await taskCommand(a, operator, 'task.send', { to: 'cloud/worker', text: 'operator' })
  assert.equal(direct.task.metadata.mesh.source.agentId, null)
  await assert.rejects(
    a.host.command({ id: 'host-scope', agentId: 'worker' }, 'task.send', { to: 'receiver/one', text: 'bad', source: { agentId: 'admin' } }),
    /Unknown|unknown|Unexpected/,
  )
})

test('legacy bindings stay unknown and cannot be silently promoted to a specific Agent', async (t) => {
  const n = await node(t, { config: mapped, drivers: new Map([['one', new FixtureDriver()]]) })
  const first = (await n.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', request())).task
  const row = n.store.task(first.id),
    binding = n.store.get('bindings', row.binding)
  delete binding.source
  n.store.put('bindings', binding.id, binding)
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', incoming('upgrade', { contextId: first.contextId })), /Source cannot change/)
  assert.equal(
    (await n.ctx.meshAgentApi.rpc('one', 'cloud-node', 'SendMessage', request('legacy', { contextId: first.contextId }))).task.metadata.mesh.source.agentId,
    null,
  )
  const config = structuredClone(n.test.input)
  config.peers['cloud-node'].alias = 'bad.agent'
  assert.throws(() => validateConfig(config, { TEST_TOKEN: TOKEN }, { plugins: runtimePlugin }), /identifier/)
})

test('an old peer can ignore optional source without claiming verified remote provenance', async (t) => {
  const { createServer } = await import('node:http')
  let wire
  let base
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET')
      return res.end(
        JSON.stringify({
          name: 'old peer',
          skills: [],
          capabilities: {},
          supportedInterfaces: [{ url: base + '/a2a/one', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        }),
      )
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    wire = body.params.message
    res.end(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { message: { messageId: 'reply', role: 'ROLE_AGENT', parts: [{ text: 'old peer reply' }] } } }),
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  )
  const n = await node(t)
  n.config.peers.old = { alias: 'old', baseUrl: base, token: TOKEN, timeoutMs: 3000 }
  const result = await taskCommand(n, { id: 'host', agentId: 'one' }, 'task.send', { to: 'old/one', text: 'work' })
  assert.equal(result.disposition, 'completed')
  assert.equal(wire.metadata.mesh.source.agentId, 'one')
  assert.equal(result.task, null)
  assert.equal(result.message.metadata?.mesh?.source, undefined)
  assert.equal(result.source.nodeId, n.config.nodeId)
})

test('来源只用 nodeId 表示节点', async (t) => {
  const n = await node(t, { config: mapped, drivers: new Map([['one', new FixtureDriver()]]) })
  const local = localSource(n.config, 'one')
  assert.equal(local.nodeId, n.config.nodeId)
  assert.equal(local.agentId, 'one')

  const wire = { nodeId: 'cloud-node', agentId: 'worker' }
  const res = (await rpc(n, 'one', 'SendMessage', request('nodeId test', { metadata: { mesh: { source: wire } } }))).data.result.task
  assert.equal(res.metadata.mesh.source.nodeId, 'cloud-node')
  assert.equal(res.metadata.mesh.source.agentId, 'worker')
})

test('local-assistant 只认登记过的作用域对象，且不改变来源同一性', async (t) => {
  const n = await node(t)
  const scope = assistantScope({ id: 'assistant' })
  const marked = localSource(n.config, undefined, scope)
  assert.equal(marked.assurance, 'local-assistant')
  for (const forged of [{ id: 'assistant' }, { ...scope }, JSON.parse(JSON.stringify(scope))])
    assert.equal(localSource(n.config, undefined, forged).assurance, undefined)
  const plain = localSource(n.config)
  const before = resolveSource(n.config, 'local:assistant', undefined, plain),
    after = resolveSource(n.config, 'local:assistant', undefined, marked)
  assert.equal(before.assurance, 'unknown')
  assert.equal(after.assurance, 'local-assistant')
  assert.equal(after.agentId, null)
  bindSource(before, after)
  bindSource(after, before)
})
