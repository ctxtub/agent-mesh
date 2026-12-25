import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { FixtureDriver, link, node, operator, until } from './helpers.mjs'

// 轮询间隔取上限，周期任务在用例期间不会触发，观察与投递只由用例显式推进。
const PAUSED = { pollMs: 60000 }

async function pair(t) {
  let release
  const gate = new Promise((r) => (release = r))
  t.after(() => release())
  const a = await node(t, { config: { ...PAUSED, nodeId: 'source', alias: 'source' } })
  const b = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          await gate
          return { state: 'completed' }
        }),
      ],
    ]),
    config: { ...PAUSED, nodeId: 'target', alias: 'target', pushTargets: [a.http.url + '/callbacks/mesh'] },
  })
  link(a, 'target', b)
  const r = await a.host.command(operator, 'task.send', { to: 'target/one', text: 'work', waitMs: 0 })
  await until(() => b.store.task(a.store.all('delegations')[0].remoteTaskId).state === S.WORKING)
  const cfg = await a.host.command(operator, 'task.push.create', { ref: r.taskRef })
  const id = r.delegationRef.slice(11),
    remote = cfg.taskId
  function append(text) {
    const task = b.store.task(remote).value,
      artifact = { artifactId: 'chunk', parts: [{ text }] }
    task.artifacts ??= []
    const old = task.artifacts.find((x) => x.artifactId === 'chunk')
    if (old) old.parts.push(...artifact.parts)
    else task.artifacts.push(structuredClone(artifact))
    b.store.saveTask(task)
    b.ctx.meshEngine.publish(remote, { artifactUpdate: { taskId: remote, contextId: task.contextId, artifact, append: true } })
  }
  return { a, b, r, cfg, id, remote, release, append }
}
async function drain(x) {
  for (let i = 0; i < 20 && x.b.store.all('outbox').some((j) => j.status === 'pending'); i++) await x.b.ctx.meshPush.tick()
  assert.ok(x.b.store.all('outbox').every((j) => j.status === 'delivered'))
}
async function post(x, event, eventId) {
  const response = await fetch(x.cfg.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${x.cfg.authentication.credentials}`, 'content-type': 'application/a2a+json', 'x-mesh-event-id': eventId },
    body: JSON.stringify(event),
  })
  await response.text()
  return response.status
}

test('Mesh notifications contain complete enqueue-time snapshots and ordinary delivery needs no GetTask', async (t) => {
  const x = await pair(t)
  let gets = 0
  const original = x.a.ctx.meshDelegations.rpc.bind(x.a.ctx.meshDelegations)
  x.a.ctx.meshDelegations.rpc = (r, m, ...args) => {
    if (m === 'GetTask') gets++
    return original(r, m, ...args)
  }
  x.append('A')
  x.append('B')
  const queued = x.b.store.all('outbox')
  assert.deepEqual(queued[0].event.task.artifacts[0].parts, [{ text: 'A' }])
  assert.deepEqual(queued[1].event.task.artifacts[0].parts, [{ text: 'A' }, { text: 'B' }])
  assert.ok(queued.every((j) => Object.keys(j.event).join() === 'task'))
  await drain(x)
  assert.equal(gets, 0)
  x.release()
  await until(() => x.b.store.task(x.remote).state === S.COMPLETED)
  await drain(x)
  assert.equal(gets, 0)
  assert.deepEqual(
    x.a.store.all('inbox').map((i) => i.text),
    ['A\nB'],
  )
  assert.deepEqual(x.a.store.get('delegations', x.id).task.artifacts, x.b.store.task(x.remote).value.artifacts)
})

test('registered Push owns automatic observation while explicit get still queries', async (t) => {
  const x = await pair(t)
  let gets = 0
  const original = x.a.ctx.meshDelegations.rpc.bind(x.a.ctx.meshDelegations)
  x.a.ctx.meshDelegations.rpc = (r, m, ...args) => {
    if (m === 'GetTask') gets++
    return original(r, m, ...args)
  }
  x.a.ctx.meshDelegations.tick()
  await Promise.allSettled([...x.a.ctx.meshDelegations.operations])
  assert.equal(gets, 0)
  await x.a.host.command(operator, 'task.get', { ref: x.r.taskRef })
  assert.equal(gets, 1)
  await x.a.host.command(operator, 'task.push.delete', { ref: x.r.taskRef, id: x.cfg.id })
  x.a.ctx.meshDelegations.tick()
  await until(() => gets === 2)
})

test('repeated terminal snapshots preserve repeated legitimate content and one inbox result', async (t) => {
  const x = await pair(t)
  x.append('A')
  x.append('A')
  x.release()
  await until(() => x.b.store.task(x.remote).state === S.COMPLETED)
  const last = x.b.store.all('outbox').find((j) => j.event.task.status.state === S.COMPLETED)
  assert.ok(last)
  assert.equal(await post(x, last.event, last.id), 200)
  assert.equal(await post(x, last.event, last.id), 200)
  assert.equal(await post(x, last.event, 'another-delivery'), 200)
  await drain(x)
  assert.deepEqual(x.a.store.get('delegations', x.id).task.artifacts[0].parts, [{ text: 'A' }, { text: 'A' }])
  assert.deepEqual(
    x.a.store.all('inbox').map((i) => i.text),
    ['A\nA'],
  )
})

test('notification transaction failure returns an error and leaves receipt available for retry', async (t) => {
  const x = await pair(t)
  x.append('A')
  const item = x.b.store.all('outbox')[0],
    event = x.a.store.event.bind(x.a.store)
  let fail = true
  x.a.store.event = (...args) => {
    if (fail) throw Error('injected commit failure')
    return event(...args)
  }
  await x.b.ctx.meshPush.tick()
  assert.equal(x.b.store.get('outbox', item.id).status, 'pending')
  assert.equal(x.a.store.all('push-receipts').length, 0)
  assert.equal(x.a.store.get('delegations', x.id).task.artifacts?.length ?? 0, 0)
  fail = false
  x.b.store.put('outbox', item.id, { ...x.b.store.get('outbox', item.id), next: 0 })
  await x.b.ctx.meshPush.tick()
  assert.equal(x.b.store.get('outbox', item.id).status, 'delivered')
  assert.equal(x.a.store.all('push-receipts').length, 1)
  assert.equal(await post(x, { task: { ...item.event.task, artifacts: [] } }, item.id), 409)
})

test('external delta Push uses a base snapshot then applies ordinary fragments directly', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const d = new Delegations({ config: { nodeId: 'local' }, node: new NodeInfo({ nodeId: 'local' }), store, safe: (x) => x })
  const task = { id: 'remote', contextId: 'context', status: { state: S.WORKING }, artifacts: [{ artifactId: 'a', parts: [{ text: 'A' }] }] }
  store.put('delegations', 'd', {
    id: 'd',
    remoteTaskId: task.id,
    remoteContextId: task.contextId,
    target: { nodeId: 'remote', agentId: 'one' },
    task,
    phase: 'watching',
  })
  let gets = 0
  d.rpc = async () => {
    gets++
    return structuredClone(task)
  }
  const chunk = (text) => ({ artifactUpdate: { taskId: task.id, artifact: { artifactId: 'a', parts: [{ text }] }, append: true } })
  await d.observeEvent('d', chunk('A'), { source: 'push:1' })
  assert.equal(gets, 1)
  await d.observeEvent('d', chunk('B'), { source: 'push:1' })
  assert.equal(gets, 1)
  assert.deepEqual(store.get('delegations', 'd').task.artifacts[0].parts, [{ text: 'A' }, { text: 'B' }])
})
