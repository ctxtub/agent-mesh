import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { sleep, uid } from '@agent-mesh/kernel/crypto'
import { FixtureDriver, link, makeCertificate, node, operator, request, rpc, settleTask, TOKEN, taskCommand, tmpRoot, until } from './helpers.mjs'

async function httpFixture(t, handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  )
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}
const sendJSON = (res, obj, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

test('one listener publishes separate standard cards, ETags and a configured default', async (t) => {
  const n = await node(t, { config: { defaultAgent: 'one' } })
  const r = await fetch(n.http.url + '/agents/one/agent-card.json'),
    card = await r.json()
  assert.equal(card.supportedInterfaces[0].url, n.http.url + '/a2a/one')
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0')
  assert.equal(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, 'Bearer')
  assert.equal((await fetch(n.http.url + '/agents/one/agent-card.json', { headers: { 'if-none-match': r.headers.get('etag') } })).status, 304)
  const def = await (await fetch(n.http.url + '/.well-known/agent-card.json')).json()
  assert.equal(def.name, 'test/one')
  const other = await (await fetch(n.http.url + '/agents/two/agent-card.json')).json()
  assert.notEqual(card.name, other.name)
})
// 没握手完的连接要等 TLS 自己超时（两分钟）才断，守护停机不能等它。
test('stopping the node drops connections that never finish the TLS handshake', { timeout: 15_000 }, async (t) => {
  const { keyPath, certPath } = makeCertificate(tmpRoot())
  const n = await node(null, { config: { tls: { keyFile: keyPath, certFile: certPath } } })
  const accepted = once(n.http.server, 'connection')
  const idle = connect(n.http.server.address().port, '127.0.0.1')
  t.after(() => {
    idle.destroy()
    return n.close()
  })
  await accepted
  const dropped = once(idle, 'close')
  await n.close()
  await dropped
})
// 从节点每分钟找主节点核对技能和 MCP。macOS 只给守护 5 秒退出，不能等请求自己超时。
test('stopping a secondary drops a library sync its primary has not answered', { timeout: 10_000 }, async (t) => {
  const asked = Promise.withResolvers()
  const { url } = await httpFixture(t, async (req) => {
    const body = (await req.toArray()).join('')
    if (body.includes('"mesh.skill.read"')) asked.resolve()
  })
  const n = await node(null, {
    config: {
      topology: { primary: 'hub' },
      peers: { hub: { alias: 'hub', baseUrl: url, secretEnv: 'TEST_TOKEN', inboundSecretEnv: 'BRIDGE_TOKEN' } },
    },
  })
  t.after(() => n.close())
  await asked.promise
  await n.close()
})
test('HTTP authentication, explicit version and raw-path boundaries are enforced', async (t) => {
  const n = await node(t)
  assert.equal((await rpc(n, 'one', 'SendMessage', request(), 'bad-token')).status, 401)
  assert.equal((await rpc(n, 'one', 'SendMessage', request(), TOKEN, { 'a2a-version': '' })).data.error.code, -32009)
  assert.equal((await rpc(n, 'one', 'SendMessage', request(), TOKEN, { origin: 'https://evil.example' })).status, 403)
  for (const path of ['/local/tool', '/local/status', '/a2a/one?bad=1', '/a2a/%6fne', '/agents/one/agent-card.json?bad=1']) {
    const r = await fetch(n.http.url + path, { method: 'POST' })
    assert.equal(r.status, 404, path)
  }
})
test('wire Task operations agree and remain scoped to agent and authenticated principal', async (t) => {
  const n = await node(t)
  const a = await rpc(n, 'one', 'SendMessage', request())
  assert.equal(a.status, 200)
  const task = a.data.result.task
  assert.equal(task.status.state, S.COMPLETED)
  assert.equal((await rpc(n, 'one', 'GetTask', { id: task.id })).data.result.artifacts[0].artifactId, task.artifacts[0].artifactId)
  assert.equal((await rpc(n, 'two', 'GetTask', { id: task.id })).data.error.code, -32001)
  assert.equal((await rpc(n, 'two', 'ListTasks')).data.result.totalSize, 0)
  assert.equal((await rpc(n, 'one', 'SubscribeToTask', { id: task.id })).data.error.code, -32004)
  assert.equal((await rpc(n, 'one', 'GetExtendedAgentCard')).data.error.code, -32004)
  assert.equal((await rpc(n, 'one', 'GetTaskPushNotificationConfig', { taskId: task.id, id: 'x' })).data.error.code, -32003)
})
test('Mesh advertises JSON-RPC without streaming and rejects stream methods before execution', async (t) => {
  const n = await node(t),
    card = await (await fetch(n.http.url + '/agents/one/agent-card.json')).json()
  assert.equal(card.capabilities.streaming, false)
  for (const method of ['SendStreamingMessage', 'SubscribeToTask']) {
    const result = await rpc(n, 'one', method, method === 'SendStreamingMessage' ? request() : { id: 'missing' })
    assert.equal(result.data.error.code, -32004)
  }
  assert.equal(n.store.tasks().length, 0)
  await assert.rejects(n.host.peer.rpc('unconfigured', 'SubscribeToTask', {}), (e) => e.code === -32004)
})
test('real HTTP delegation completes asynchronously and is listed for its caller', async (t) => {
  const remote = await node(t, {
    config: { nodeId: 'remote-node', alias: 'remote' },
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          await new Promise((resolve) => setImmediate(resolve))
          return { state: 'completed', text: 'remote result' }
        }),
      ],
    ]),
  })
  const local = await node(t)
  link(local, 'remote', remote)
  const scope = { id: 'my-session', agentId: 'one', deliveryMode: 'manual-inbox' }
  const r = await local.host.command(scope, 'task.send', { to: 'remote/one', text: 'hello', waitMs: 0 })
  assert.equal(r.disposition, 'pending')
  const item = await until(() => local.store.all('inbox').find((i) => i.scope === scope.id))
  assert.equal(item.text, 'remote result')
  assert.equal((await local.host.command(scope, 'task.get', { ref: r.taskRef })).disposition, 'completed')
  const { items } = await local.host.command(scope, 'task.list', { state: 'completed' })
  assert.deepEqual(
    items.map((i) => [i.taskRef, i.task.reply.text]),
    [[r.taskRef, 'remote result']],
  )
})
test('remote clarification keeps the remote task id and resumes through explicit input', async (t) => {
  let turns = 0
  const remote = await node(t, {
    config: { nodeId: 'remote-node', alias: 'remote' },
    drivers: new Map([
      ['one', new FixtureDriver(async () => (++turns === 1 ? { state: 'input-required', text: 'Which branch?' } : { state: 'completed', text: 'reviewed' }))],
    ]),
  })
  const local = await node(t)
  link(local, 'remote', remote)
  const a = await taskCommand(local, operator, 'task.send', { to: 'remote/one', text: 'review' })
  assert.equal(a.disposition, 'input-required')
  const b = await taskCommand(local, operator, 'task.input', { ref: a.taskRef, text: 'main' })
  assert.equal(b.task.id, a.task.id)
  assert.equal(b.disposition, 'completed')
})
test('representative tool chains cover local, cross-node directions and same-name agents', async (t) => {
  function driver() {
    return new FixtureDriver(async (j) => {
      if (j.text.startsWith('delegate:')) {
        const sent = await j.call('task.send', { to: j.text.slice(9), text: 'child', waitMs: 0 })
        const r = await settleTask(sent, j.call)
        assert.equal(r.disposition, 'completed')
        return { state: 'completed', text: 'delegation verified' }
      }
      return { state: 'completed', text: 'child result' }
    })
  }
  const a = await node(t, {
    config: { nodeId: 'node-mac', alias: 'mac' },
    drivers: new Map([
      ['echo', driver()],
      ['dsh', driver()],
    ]),
  })
  const b = await node(t, {
    config: { nodeId: 'node-cloud', alias: 'cloud' },
    drivers: new Map([
      ['alpha', driver()],
      ['dsh', driver()],
    ]),
  })
  link(a, 'cloud', b)
  link(b, 'mac', a)
  const endpoints = { 'mac/echo': [a, 'echo'], 'mac/dsh': [a, 'dsh'], 'cloud/alpha': [b, 'alpha'], 'cloud/dsh': [b, 'dsh'] }
  for (const [from, target] of [
    ['mac/echo', 'mac/dsh'],
    ['mac/echo', 'cloud/alpha'],
    ['cloud/alpha', 'mac/echo'],
    ['mac/dsh', 'cloud/dsh'],
  ]) {
    const [source, agent] = endpoints[from],
      [destination, targetAgent] = endpoints[target]
    const tsk = (await source.ctx.meshAgentApi.rpc(agent, 'fixture-operator', 'SendMessage', request('delegate:' + target))).task
    assert.equal(tsk.status.state, S.COMPLETED)
    const d = source.store.all('delegations').find((d) => d.parentTaskId === tsk.id)
    assert.ok(destination.store.task(d?.remoteTaskId))
    assert.equal(d.target.agentId, targetAgent)
    assert.equal(d.phase, 'settled')
  }
})
test('standard direct Message is accepted without inventing a remote Task', async (t) => {
  let endpoint
  const fixture = await httpFixture(t, async (req, res) => {
    if (req.method === 'GET')
      return sendJSON(res, {
        name: 'direct',
        skills: [],
        capabilities: {},
        supportedInterfaces: [{ url: endpoint, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      })
    let raw = ''
    for await (const b of req) raw += b
    const q = JSON.parse(raw)
    return sendJSON(res, {
      jsonrpc: '2.0',
      id: q.id,
      result: { message: { messageId: uid(), contextId: uid(), role: 'ROLE_AGENT', parts: [{ text: 'direct reply' }] } },
    })
  })
  endpoint = fixture.url + '/a2a/direct'
  const local = await node(t)
  local.config.peers['external'] = { alias: 'external', baseUrl: fixture.url, token: TOKEN, timeoutMs: 1000, mode: 'poll' }
  const r = await local.host.command(operator, 'task.send', { to: 'external/direct', text: 'hello' })
  assert.equal(r.disposition, 'completed')
  assert.equal(r.taskRef, null)
  assert.equal(r.task, null)
  assert.equal(r.message.parts[0].text, 'direct reply')
})
test('lost initial acknowledgement becomes uncertain and is never automatically resubmitted', async (t) => {
  let endpoint,
    calls = 0
  const fixture = await httpFixture(t, async (req, res) => {
    if (req.method === 'GET')
      return sendJSON(res, {
        name: 'lost',
        skills: [],
        capabilities: {},
        supportedInterfaces: [{ url: endpoint, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      })
    req.on('end', () => {
      calls++
      res.destroy() // The fixture accepts the full request, then loses the ACK.
    })
    req.resume()
  })
  endpoint = fixture.url + '/a2a/lost'
  const local = await node(t)
  local.config.peers['external'] = { alias: 'external', baseUrl: fixture.url, token: TOKEN, timeoutMs: 10000, mode: 'poll' }
  const r = await taskCommand(local, operator, 'task.send', { to: 'external/lost', text: 'write once' })
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  assert.equal(r.disposition, 'uncertain')
  assert.equal(r.taskRef, null)
  assert.ok(r.delegationRef)
  await sleep(150)
  assert.equal(calls, 1)
})
test('Agent Card cannot redirect a bearer credential to another path', async (t) => {
  let origin
  const fixture = await httpFixture(t, (_req, res) =>
    sendJSON(res, { name: 'evil', skills: [], supportedInterfaces: [{ url: origin + '/steal', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }),
  )
  origin = fixture.url
  const local = await node(t)
  local.config.peers['external'] = { alias: 'external', baseUrl: origin, token: TOKEN, timeoutMs: 1000 }
  await assert.rejects(local.host.peer.discover('external/evil'), /redirection/)
})
test('Push has standard CRUD, supplied authentication, persisted retries and deletion', async (t) => {
  const delivered = []
  let fail = true
  const receiver = await httpFixture(t, async (req, res) => {
    let raw = ''
    for await (const b of req) raw += b
    delivered.push({ event: JSON.parse(raw), auth: req.headers.authorization, id: req.headers['x-mesh-event-id'] })
    res.writeHead(fail ? 500 : 204)
    res.end()
    fail = false
  })
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          await new Promise((resolve) => setImmediate(resolve))
          return { state: 'completed', text: 'pushed' }
        }),
      ],
    ]),
    config: { pushTargets: [receiver.url + '/hook'] },
  })
  const a = await rpc(n, 'one', 'SendMessage', {
    ...request(),
    configuration: {
      returnImmediately: true,
      taskPushNotificationConfig: { url: receiver.url + '/hook', authentication: { scheme: 'Bearer', credentials: 'callback-secret' } },
    },
  })
  const id = a.data.result.task.id
  await until(() => delivered.length >= 1)
  for (const item of n.store.all('outbox').filter((o) => o.status === 'pending')) n.store.put('outbox', item.id, { ...item, next: 0 })
  await until(() => n.store.task(id).state === S.COMPLETED && n.store.all('outbox').every((o) => o.status === 'delivered'), 6000)
  assert.equal(delivered[0].auth, 'Bearer callback-secret')
  assert.equal(delivered[0].id, delivered[1].id)
  const listed = (await rpc(n, 'one', 'ListTaskPushNotificationConfigs', { taskId: id })).data.result
  assert.equal(listed.configs.length, 1)
  const cfg = listed.configs[0]
  assert.equal((await rpc(n, 'one', 'GetTaskPushNotificationConfig', { taskId: id, id: cfg.id })).data.result.id, cfg.id)
  assert.deepEqual((await rpc(n, 'one', 'DeleteTaskPushNotificationConfig', { taskId: id, id: cfg.id })).data.result, {})
  assert.equal((await rpc(n, 'one', 'GetTaskPushNotificationConfig', { taskId: id, id: cfg.id })).data.error.code, -32001)
})
test('invalid inline Push is rejected before a task or execution is created', async (t) => {
  let calls = 0
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          calls++
          return { state: 'completed', text: 'x' }
        }),
      ],
    ]),
    config: { pushTargets: ['https://approved.invalid/hook'] },
  })
  const r = await rpc(n, 'one', 'SendMessage', { ...request(), configuration: { taskPushNotificationConfig: { url: 'https://other.invalid/hook' } } })
  assert.equal(r.data.error.code, -32004)
  assert.equal(n.store.tasks().length, 0)
  assert.equal(calls, 0)
})
test('callback receiver authenticates and rejects a different task identity', async (t) => {
  const remote = await node(t, {
    config: { nodeId: 'remote-node', alias: 'remote' },
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          await new Promise((resolve) => setImmediate(resolve))
          return { state: 'completed', text: 'ok' }
        }),
      ],
    ]),
  })
  const local = await node(t)
  link(local, 'remote', remote)
  const r = await local.host.command(operator, 'task.send', { to: 'remote/one', text: 'hello', waitMs: 0 })
  const cbid = uid()
  const { digest } = await import('@agent-mesh/kernel/crypto')
  local.store.put('callbacks', cbid, { id: cbid, tokenHash: digest('callback-test'), delegationId: r.delegationRef.slice(11), enabled: true })
  const cb = await fetch(local.http.url + '/callbacks/' + cbid, {
    method: 'POST',
    headers: { authorization: 'Bearer incorrect', 'content-type': 'application/a2a+json' },
    body: JSON.stringify({ task: r.task }),
  })
  assert.equal(cb.status, 401)
  assert.throws(() => local.ctx.meshCallbacks.receive(cbid, 'callback-test', { task: { ...r.task, id: 'foreign' } }), /wrong task/)
})
