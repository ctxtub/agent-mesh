// provenance: synthetic in-process host, no native ACP transport or process.

import assert from 'node:assert/strict'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { FixtureDriver, node, request, rpc, TOKEN } from './helpers.mjs'

async function meshSetup(t) {
  const seen = [],
    d = new FixtureDriver(async (j) => {
      seen.push(j)
      return { state: 'completed', text: `echo: ${j.text}`, hostFinal: true }
    })
  d.seen = seen
  const n = await node(t, { drivers: new Map([['one', d]]) })
  return { n, d }
}
test('Managed engine managed send preserves original text, mesh Task rows and completes', async (t) => {
  const { n } = await meshSetup(t)
  const p = { ...request('original text', { contextId: 'mesh-context' }), metadata: { keep: true } }
  const task = (await rpc(n, 'one', 'SendMessage', p)).data.result.task
  assert.equal(task.status.state, S.COMPLETED)
  assert.equal(task.contextId, 'mesh-context')
  assert.equal(task.artifacts[0].parts[0].text, 'echo: original text')
  assert.equal(n.store.tasks().length, 1)
  assert.equal(n.store.all('attempts').length, 1)
  assert.equal(n.store.all('bindings').length, 1)
})
test('Managed engine ownership gates and ListTasks scope stay mesh-enforced', async (t) => {
  const { n } = await meshSetup(t)
  const a = (await n.ctx.meshAgentApi.rpc('one', 'alice', 'SendMessage', request('a', { contextId: 'alice-ctx' }))).task
  await n.ctx.meshAgentApi.rpc('one', 'bob', 'SendMessage', request('b', { contextId: 'bob-ctx' }))
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'bob', 'GetTask', { id: a.id }), /Task not found/)
  const page = await n.ctx.meshAgentApi.rpc('one', 'alice', 'ListTasks', {})
  assert.deepEqual(
    page.tasks.map((t) => t.id),
    [a.id],
  )
  assert.equal(page.totalSize, 1)
})
test('Managed engine multi-part text reaches the prompt verbatim and invalid input leaves no rows', async (t) => {
  const { n, d } = await meshSetup(t)
  const body = request('第一段')
  body.message.parts.push({ text: '第二段', mediaType: 'text/plain' })
  assert.ok((await rpc(n, 'one', 'SendMessage', body)).data.result)
  assert.equal(d.seen[0].text, '第一段\n第二段')
  const invalid = request()
  invalid.message.parts = [{ data: { x: 1 } }]
  assert.equal((await rpc(n, 'one', 'SendMessage', invalid)).data.error.code, -32005)
  assert.equal(n.store.tasks().length, 1)
  assert.equal(d.seen.length, 1)
})
test('Managed engine context source switching is rejected before the host runs', async (t) => {
  const { n, d } = await meshSetup(t)
  n.config.peers = { 'cloud-node': { alias: 'remote', inboundToken: TOKEN } }
  const send = (agentId) =>
    rpc(n, 'one', 'SendMessage', request('work', { contextId: 'shared-ctx', metadata: { mesh: { source: { nodeId: 'cloud-node', agentId } } } }))
  assert.ok((await send('agent-a')).data.result)
  assert.match((await send('agent-b')).data.error.message, /Source cannot change/)
  assert.equal(d.seen.length, 1)
  assert.equal(d.seen[0].source.agentId, 'agent-a')
})
test('Managed engine mesh boundary: streaming and legacy synonyms rejected, extended card unsupported', async (t) => {
  const { n } = await meshSetup(t)
  for (const method of ['SendStreamingMessage', 'SubscribeToTask']) assert.equal((await rpc(n, 'one', method, request())).data.error.code, -32004)
  assert.equal((await rpc(n, 'one', 'tasks/list', {})).data.error.code, -32601)
  assert.equal((await rpc(n, 'one', 'GetExtendedAgentCard')).data.error.code, -32004)
  const card = await (await fetch(`${n.http.url}/agents/one/agent-card.json`)).json()
  assert.equal(card.capabilities.streaming, false)
  assert.deepEqual(card.defaultInputModes, ['text/plain'])
  assert.ok(card.capabilities.extensions.some((e) => e.uri.includes('model')))
})
