import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { digest, uid } from '@agent-mesh/kernel/crypto'
import { PushService } from '../packages/collab/tasks/lib/push.js'
import { link, node, operator, request, taskCommand } from './helpers.mjs'

// 轮询间隔取上限，周期任务在用例期间不会触发，投递只由用例显式推进。
const PAUSED = { pollMs: 60000 }

test('failed registration retains identity for allowlist correction and retry', async (t) => {
  const a = await node(t, { config: { nodeId: 'source', alias: 'source' } }),
    b = await node(t, { config: { nodeId: 'target', alias: 'target', pushTargets: ['https://approved.invalid/hook'] } })
  link(a, 'target', b)
  const r = await taskCommand(a, operator, 'task.send', { to: 'target/one', text: 'work' })
  await assert.rejects(a.host.command(operator, 'task.push.create', { ref: r.taskRef }), /not allowlisted/)
  assert.equal(a.store.all('callbacks').length, 1)
  const before = a.store.all('callbacks')[0]
  b.config.pushTargets = [`${a.http.url}/callbacks/mesh`]
  const cfg = await a.host.command(operator, 'task.push.create', { ref: r.taskRef })
  assert.equal(cfg.id, before.id)
  const wrong = await fetch(cfg.url, {
    method: 'POST',
    headers: { authorization: ['Bearer', cfg.authentication.credentials].join(' ') },
    body: JSON.stringify({ task: { id: 'another-task', status: { state: S.COMPLETED } } }),
  })
  assert.equal(wrong.status, 400)
  await a.host.command(operator, 'task.push.delete', { ref: r.taskRef, id: cfg.id })
  const revoked = await fetch(cfg.url, {
    method: 'POST',
    headers: { authorization: ['Bearer', cfg.authentication.credentials].join(' ') },
    body: JSON.stringify({ task: b.store.task(cfg.taskId).value }),
  })
  assert.equal(revoked.status, 401)
})

test('CLI exposes stable endpoint before any task or callback exists', async (t) => {
  const a = await node(t)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const result = await promisify(execFile)(process.execPath, [
    new URL('../bin/agent-mesh.mjs', import.meta.url).pathname,
    'task',
    'push',
    'endpoint',
    '--admin-file',
    join(a.config.stateDir, 'operator.json'),
    '--socket',
    a.socket,
  ]).catch((error) => assert.fail(error.message))
  assert.deepEqual(JSON.parse(result.stdout), { url: `${a.http.url}/callbacks/mesh` })
  assert.equal(a.store.all('callbacks').length, 0)
  await assert.rejects(a.host.command({ id: 'session', agentId: 'one' }, 'task.push.endpoint'), /Operator/)
})

test('receipt and append commit together; event ID content conflict is rejected', async (t) => {
  const x = await receiver(t),
    cb = x.url.split('/').at(-1),
    store = x.a.store
  const original = store.event.bind(store)
  let fail = true
  store.event = (...args) => {
    if (fail) {
      fail = false
      throw Error('injected database failure')
    }
    return original(...args)
  }
  await assert.rejects(x.a.ctx.meshCallbacks.receive(cb, x.token, x.event, 'retry-id'), /database failure/)
  assert.equal(store.all('push-receipts').length, 0)
  assert.deepEqual(store.get('delegations', x.id).task.artifacts, [])
  await x.a.ctx.meshCallbacks.receive(cb, x.token, x.event, 'retry-id')
  await x.a.ctx.meshCallbacks.receive(cb, x.token, x.event, 'retry-id')
  assert.deepEqual(store.get('delegations', x.id).task.artifacts[0].parts, [{ text: 'A' }])
  assert.equal(store.events(`out:${x.id}`).length, 1)
  const response = await fetch(x.url, {
    method: 'POST',
    headers: { authorization: ['Bearer', x.token].join(' '), 'x-mesh-event-id': 'retry-id' },
    body: JSON.stringify({ ...x.event, artifactUpdate: { ...x.event.artifactUpdate, append: false } }),
  })
  assert.equal(response.status, 409)
  assert.equal(store.events(`out:${x.id}`).length, 1)
})

test('wrong-task webhook is a failed HTTP ACK and sender retains retry', async (t) => {
  const x = await receiver(t)
  const b = await node(t, { config: { ...PAUSED, pushTargets: [x.url] } })
  const task = await b.ctx.meshEngine.accept('one', 'owner', request('work'))
  await b.ctx.meshEngine.wait('one', 'owner', task.id)
  b.ctx.meshPush.create('one', 'owner', { id: 'subscription', taskId: task.id, url: x.url, authentication: { scheme: 'Bearer', credentials: x.token } })
  b.ctx.meshPush.enqueue(task.id, 123)
  await b.ctx.meshPush.tick()
  const item = b.store.all('outbox')[0]
  assert.equal(item.status, 'pending')
  assert.match(item.error, /Webhook HTTP 4/)
  assert.equal(x.a.store.events(`out:${x.id}`).length, 0)
  assert.equal(x.a.store.all('push-receipts').length, 0)
})

test('normal push create uses preconfigurable exact callback URL across tasks', async (t) => {
  const a = await node(t, { config: { nodeId: 'source', alias: 'source' } })
  const endpoint = `${a.http.url}/callbacks/mesh`
  const b = await node(t, { config: { nodeId: 'target', alias: 'target', pushTargets: [endpoint] } })
  link(a, 'target', b)
  for (const text of ['first', 'second']) {
    const r = await taskCommand(a, operator, 'task.send', { to: 'target/one', text })
    const cfg = await a.host.command(operator, 'task.push.create', { ref: r.taskRef }).catch((error) => assert.fail(error.message))
    assert.equal(cfg.url, endpoint)
    const again = await a.host.command(operator, 'task.push.create', { ref: r.taskRef })
    assert.deepEqual(again, cfg)
    const task = b.store.task(cfg.taskId).value
    const response = await fetch(cfg.url, {
      method: 'POST',
      headers: { authorization: ['Bearer', cfg.authentication.credentials].join(' '), 'content-type': 'application/a2a+json', 'x-mesh-event-id': uid() },
      body: JSON.stringify({ task }),
    })
    assert.equal(response.status, 200)
  }
  assert.equal(a.store.all('callbacks').length, 2)
  assert.throws(() => b.ctx.meshPush.validate({ url: endpoint + '/escape' }), /not allowlisted/)
  assert.throws(() => b.ctx.meshPush.validate({ url: 'http://169.254.169.254/latest/meta-data/' }), /not allowlisted/)
})

async function receiver(t) {
  const a = await node(t, { config: PAUSED })
  const id = uid(),
    taskId = uid(),
    contextId = uid(),
    callbackId = uid(),
    token = 'push-reliability-token'
  a.store.put('delegations', id, {
    id,
    scope: 'operator',
    phase: 'watching',
    notify: true,
    remoteTaskId: taskId,
    remoteContextId: contextId,
    task: { id: taskId, contextId, status: { state: S.WORKING }, artifacts: [] },
  })
  a.store.put('callbacks', callbackId, { id: callbackId, delegationId: id, tokenHash: digest(token), enabled: true })
  return {
    a,
    id,
    taskId,
    contextId,
    token,
    url: `${a.http.url}/callbacks/${callbackId}`,
    event: { artifactUpdate: { taskId, contextId, artifact: { artifactId: 'chunk', parts: [{ text: 'A' }] }, append: true } },
  }
}
test('real sender retries the same full snapshot after lost ACK', async (t) => {
  const x = await receiver(t)
  const { createServer } = await import('node:http')
  let requests = 0
  const proxy = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests++
    const response = await fetch(x.url, { method: 'POST', headers: req.headers, body })
    await response.text()
    if (requests === 1) res.destroy()
    else {
      res.writeHead(response.status)
      res.end('{}')
    }
  })
  await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok))
  t.after(
    () =>
      new Promise((ok) => {
        proxy.close(ok)
        proxy.closeAllConnections()
      }),
  )
  const url = `http://127.0.0.1:${proxy.address().port}/hook`
  const b = await node(t, { config: { ...PAUSED, pushTargets: [url] } })
  const task = await b.ctx.meshEngine.accept('one', 'owner', request('work'))
  await b.ctx.meshEngine.wait('one', 'owner', task.id)
  b.ctx.meshPush.create('one', 'owner', { id: 'subscription', taskId: task.id, url, authentication: { scheme: 'Bearer', credentials: x.token } })
  const record = x.a.store.get('delegations', x.id)
  x.a.store.put('delegations', x.id, {
    ...record,
    remoteTaskId: task.id,
    remoteContextId: task.contextId,
    task: { id: task.id, contextId: task.contextId, status: { state: S.WORKING }, artifacts: [] },
  })
  const snapshot = b.store.task(task.id).value
  snapshot.artifacts = [{ artifactId: 'chunk', parts: [{ text: 'A' }] }]
  b.store.saveTask(snapshot)
  b.ctx.meshPush.enqueue(task.id, 123)
  await b.ctx.meshPush.tick()
  let item = b.store.all('outbox').find((i) => i.sequence === 123)
  assert.equal(item.status, 'pending')
  assert.equal(item.attempts, 1)
  b.store.put('outbox', item.id, { ...item, next: 0 })
  await b.ctx.meshPush.tick()
  assert.equal(b.store.get('outbox', item.id).status, 'delivered')
  assert.equal(requests, 2)
  assert.deepEqual(x.a.store.get('delegations', x.id).task.artifacts[0].parts, [{ text: 'A' }])
  assert.equal(x.a.store.events(`out:${x.id}`).length, 1)
})

test('notification stops after three persisted attempts without changing the task', async (t) => {
  const { createServer } = await import('node:http')
  let requests = 0
  const receiver = createServer((req, res) => {
    requests++
    req.resume()
    res.writeHead(503)
    res.end()
  })
  await new Promise((ok) => receiver.listen(0, '127.0.0.1', ok))
  t.after(
    () =>
      new Promise((ok) => {
        receiver.close(ok)
        receiver.closeAllConnections()
      }),
  )
  const url = `http://127.0.0.1:${receiver.address().port}/hook`
  const n = await node(t, { config: { ...PAUSED, pushTargets: [url] } })
  // 每次用新的 PushService，投递次数只能来自落库的记录。
  const freshTick = () =>
    new PushService({ config: n.config, store: n.store, safe: (v) => n.host.safe(v), owned: (a, o, t) => n.ctx.meshEngine.owned(a, o, t) }).tick()
  const task = (await n.ctx.meshAgentApi.rpc('one', 'owner', 'SendMessage', request('work'))).task
  n.ctx.meshPush.create('one', 'owner', { id: 'subscription', taskId: task.id, url })
  n.ctx.meshPush.enqueue(task.id, 123)
  const id = n.store.all('outbox')[0].id
  for (let attempt = 1; attempt <= 3; attempt++) {
    const item = n.store.get('outbox', id)
    n.store.put('outbox', id, { ...item, next: 0 })
    await freshTick()
    assert.equal(n.store.get('outbox', id).attempts, attempt)
    assert.equal(n.store.get('outbox', id).status, attempt === 3 ? 'failed' : 'pending')
  }
  await freshTick()
  assert.equal(requests, 3)
  assert.equal(n.store.task(task.id).state, S.COMPLETED)
  assert.equal(n.store.all('attempts').length, 1)
  const doctor = await n.host.command(operator, 'doctor')
  assert.equal(doctor.failedNotifications[0].id, id)
  // A crash after reserving the last attempt also must not permit a fourth send.
  n.store.put('outbox', id, { ...n.store.get('outbox', id), status: 'pending', next: 0 })
  await freshTick()
  assert.equal(requests, 3)
  assert.equal(n.store.get('outbox', id).status, 'failed')
})
