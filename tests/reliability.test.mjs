import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { sleep, uid } from '@agent-mesh/kernel/crypto'
import { MeshError } from '@agent-mesh/kernel/errors'
import { FixtureDriver, hostFixture, node, operator, TOKEN, until } from './helpers.mjs'

test('late dispatch ACK leaves cancellation to the caller after missing task identity', async (t) => {
  const gate = deferred()
  t.after(() => gate.resolve())
  const { host, ctx, store } = await setup(t, { one: async () => ({ state: 'completed' }) })
  host.config.peers.remote = { alias: 'remote', baseUrl: 'https://synthetic.invalid' }
  let cancels = 0
  const task = { id: 'late-task', contextId: 'context', status: { state: S.WORKING }, artifacts: [] }
  ctx.meshDelegations.rpc = async (r, m) => {
    if (m === 'SendMessage') {
      await gate.promise
      return { task }
    }
    if (m === 'CancelTask') {
      if (++cancels === 1) throw new MeshError(-32004, 'temporary rejection')
      return { ...task, status: { state: S.CANCELED } }
    }
    return task
  }
  const pending = host.command({ id: 'host', agentId: 'one' }, 'task.send', { to: 'remote/a', text: 'work', waitMs: 0 })
  const d = store.all('delegations')[0]
  store.put('delegations', d.id, { ...d, parentTaskId: 'parent' })
  await assert.rejects(ctx.meshDelegations.cancel({ operator: true }, d.id), /identity is unknown/)
  gate.resolve()
  await pending
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await sleep(140)
  assert.equal(store.get('delegations', d.id).task.status.state, S.WORKING)
  assert.equal(cancels, 0)
  assert.match(store.get('delegations', d.id).cancelError, /identity is unknown/)
  await assert.rejects(ctx.meshDelegations.cancel({ operator: true }, d.id), /temporary rejection/)
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await sleep(80)
  assert.equal(cancels, 1)
  await ctx.meshDelegations.cancel({ operator: true }, d.id)
  assert.equal(cancels, 2)
  assert.equal(store.get('delegations', d.id).cancelError, undefined)
})

for (const initial of [S.AUTH_REQUIRED, S.WORKING])
  test(`HTTP polling observes host authorization from ${initial}`, async (t) => {
    const a = await node(t)
    let state = initial,
      gets = 0,
      subscriptions = 0
    const task = () => ({
      id: 'remote-task',
      contextId: 'context',
      status: { state, timestamp: '2026-01-01T00:00:00Z' },
      artifacts: state === S.COMPLETED ? [{ artifactId: 'reply', parts: [{ text: 'authorized result' }] }] : [],
    })
    const peer = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      if (req.method === 'GET') {
        res.end(
          JSON.stringify({
            name: 'independent',
            skills: [],
            capabilities: { streaming: false },
            supportedInterfaces: [{ url: `http://127.0.0.1:${peer.address().port}/a2a/a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
          }),
        )
        return
      }
      const q = JSON.parse(raw)
      if (q.method === 'GetTask') gets++
      if (q.method === 'SubscribeToTask' || q.method === 'SendStreamingMessage') subscriptions++
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: q.method === 'SendMessage' ? { task: task() } : task() }))
    })
    await new Promise((ok) => peer.listen(0, '127.0.0.1', ok))
    t.after(
      () =>
        new Promise((ok) => {
          peer.close(ok)
          peer.closeAllConnections()
        }),
    )
    const base = `http://127.0.0.1:${peer.address().port}`
    a.config.peers['remote'] = { alias: 'remote', baseUrl: base, token: TOKEN, timeoutMs: 1000 }
    await a.host.command(operator, 'task.send', { to: 'remote/a', text: 'work', waitMs: 0 })
    state = S.AUTH_REQUIRED
    await until(() => a.store.all('delegations')[0].phase === 'auth-paused')
    state = S.COMPLETED
    await until(() => a.store.all('delegations')[0].phase === 'settled')
    assert.ok(gets > 0)
    assert.equal(subscriptions, 0)
    assert.equal(a.store.all('inbox').filter((i) => i.taskState === S.COMPLETED).length, 1)
  })

const deferred = () => {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}
async function setup(t, runs) {
  const fixture = await hostFixture(t, {
    config: {
      nodeId: 'source',
      agents: Object.fromEntries(Object.keys(runs).map((id) => [id, { plugin: 'fake', connector: id }])),
      cancelMs: 100,
      pollMs: 20,
    },
    drivers: new Map(Object.entries(runs).map(([id, run]) => [id, new FixtureDriver(run)])),
  })
  await fixture.host.start()
  return fixture
}
const req = (text) => ({ message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text }] }, configuration: { returnImmediately: true } })

test('child results remain available without another parent turn', async (t) => {
  const gate = deferred(),
    seen = []
  t.after(() => gate.resolve())
  const { ctx, store } = await setup(t, {
    parent: async (j) => {
      seen.push(j.text)
      if (seen.length === 1) {
        for (const to of ['test/a', 'test/b']) assert.equal((await j.call('task.send', { to, text: 'work', waitMs: 0 })).disposition, 'pending')
        await gate.promise
      }
      return { state: 'completed', text: 'done' }
    },
    a: async () => ({ state: 'completed', text: 'RESULT_A' }),
    b: async () => ({ state: 'completed', text: 'RESULT_B' }),
  })
  const task = (await ctx.meshAgentApi.rpc('parent', 'owner', 'SendMessage', req('start'))).task
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await until(() => store.all('inbox').length === 2)
  gate.resolve()
  await until(() => store.task(task.id).state === S.COMPLETED)
  await sleep(30)
  assert.equal(
    store.all('inbox').every((i) => i.status === 'unread'),
    true,
  )
  assert.deepEqual(seen, ['start'])
})

test('explicit parent input is passed without injecting child results', async (t) => {
  const gate = deferred(),
    seen = []
  t.after(() => gate.resolve())
  const { ctx, store } = await setup(t, {
    parent: async (j) => {
      seen.push(j.text)
      if (seen.length === 1) {
        await j.call('task.send', { to: 'test/child', text: 'work', waitMs: 0 })
        await j.call('task.request_input', { question: 'Decision?' })
      }
      return { state: 'completed' }
    },
    child: async () => {
      await gate.promise
      return { state: 'completed', text: 'CHILD_RESULT' }
    },
  })
  const task = (await ctx.meshAgentApi.rpc('parent', 'owner', 'SendMessage', req('start'))).task
  await until(() => store.task(task.id).state === S.INPUT_REQUIRED)
  gate.resolve()
  await until(() => store.all('inbox').length === 1)
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await sleep(30)
  assert.deepEqual(seen, ['start'])
  const input = req('decision')
  input.message.taskId = task.id
  await ctx.meshAgentApi.rpc('parent', 'owner', 'SendMessage', input)
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await until(() => store.task(task.id).state === S.COMPLETED)
  await sleep(30)
  assert.deepEqual(seen, ['start', 'decision'])
  assert.equal(store.all('inbox')[0].status, 'unread')
  ctx.meshEngine.mark(task.id, S.WORKING)
  assert.equal(store.task(task.id).state, S.COMPLETED)
})

test('parent cancellation leaves children running until explicitly canceled', async (t) => {
  const stop = deferred(),
    childStop = deferred()
  let started = false,
    canceled = false
  t.after(() => {
    stop.resolve()
    childStop.resolve()
  })
  const { ctx, store } = await setup(t, {
    parent: async (j) => {
      await j.call('task.send', { to: 'test/child', text: 'work', waitMs: 0 })
      started = true
      await stop.promise
      return { state: 'completed' }
    },
    child: async (j) => {
      j.signal.addEventListener(
        'abort',
        () => {
          canceled = true
          childStop.resolve()
        },
        { once: true },
      )
      await childStop.promise
      return { state: 'completed' }
    },
  })
  const task = (await ctx.meshAgentApi.rpc('parent', 'owner', 'SendMessage', req('start'))).task
  await until(() => started && store.tasks().some((r) => r.agent === 'child' && r.state === S.WORKING))
  await assert.rejects(ctx.meshAgentApi.rpc('parent', 'owner', 'CancelTask', { id: task.id }), (e) => e.reason === 'EXECUTION_UNKNOWN')
  stop.resolve()
  await until(() => store.task(task.id).state === S.CANCELED)
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await ctx.meshAgentApi.rpc('parent', 'owner', 'CancelTask', { id: task.id })
  await sleep(30)
  assert.equal(store.all('delegations')[0].cancelRequested, undefined)
  assert.equal(canceled, false)
  await ctx.meshDelegations.cancel({ operator: true }, store.all('delegations')[0].id)
  assert.equal(canceled, true)
})

test('failed child cancellation is reported without retry after repair', async (t) => {
  const { host, ctx, store } = await setup(t, { one: async () => ({ state: 'completed' }) })
  host.config.peers.remote = { alias: 'remote', baseUrl: 'https://synthetic.invalid' }
  let calls = 0
  const remote = { id: 'remote-task', contextId: 'remote-context', status: { state: S.WORKING }, artifacts: [] }
  ctx.meshDelegations.rpc = async (r, m) => {
    if (m === 'CancelTask') {
      calls++
      if (calls === 1) throw Error('ACK lost')
      return { ...remote, status: { state: S.CANCELED } }
    }
    return remote
  }
  store.put('delegations', 'child', {
    id: 'child',
    scope: 'owner',
    parentTaskId: 'stopped-parent',
    target: { nodeId: 'remote', agentId: 'a' },
    remoteTaskId: remote.id,
    phase: 'watching',
    notify: true,
    task: remote,
  })
  await assert.rejects(ctx.meshDelegations.cancel({ operator: true }, 'child'), /ACK lost/)
  assert.equal(calls, 1)
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  ctx.meshDelegations.repair()
  await sleep(140)
  assert.equal(store.get('delegations', 'child').task.status.state, S.WORKING)
  assert.equal(calls, 1)
  assert.equal(ctx.meshDelegations.envelope(store.get('delegations', 'child')).cancelError, 'ACK lost')
})

for (const initial of [S.AUTH_REQUIRED, S.WORKING])
  test(`observes authorization through remote completion from ${initial}`, async (t) => {
    const { host, ctx, store } = await setup(t, { one: async () => ({ state: 'completed' }) })
    host.config.peers.remote = { alias: 'remote', baseUrl: 'https://synthetic.invalid' }
    let state = initial,
      gets = 0
    ctx.meshDelegations.rpc = async (r, m) => {
      if (m === 'GetTask') gets++
      const task = { id: 'remote-task', contextId: 'context', status: { state, timestamp: new Date().toISOString() }, artifacts: [] }
      return m === 'SendMessage' ? { task } : task
    }
    await host.command({ id: 'host', agentId: 'one', deliveryMode: 'manual-inbox' }, 'task.send', { to: 'remote/a', text: 'work', waitMs: 0 })
    state = S.AUTH_REQUIRED
    await until(() => store.all('delegations')[0].phase === 'auth-paused')
    state = S.COMPLETED
    await until(() => store.all('delegations')[0].phase === 'settled')
    assert.equal(store.all('delegations')[0].phase, 'settled')
    assert.ok(gets > 0)
    assert.equal(store.all('inbox').filter((i) => i.taskState === S.COMPLETED).length, 1)
  })

test('valid host result survives cancellation during cleanup and records cleanup errors separately', async (t) => {
  const gate = deferred()
  t.after(() => gate.resolve())
  const { ctx, store } = await setup(t, {
    one: async () => {
      await gate.promise
      return { state: 'completed', text: 'host result', hostFinal: true, cleanupErrors: ['cleanup was unconfirmed'] }
    },
  })
  const task = (await ctx.meshAgentApi.rpc('one', 'owner', 'SendMessage', req('work'))).task
  await until(() => store.task(task.id).state === S.WORKING)
  const cancel = ctx.meshAgentApi.rpc('one', 'owner', 'CancelTask', { id: task.id })
  cancel.catch(() => {})
  gate.resolve()
  await assert.rejects(cancel, (e) => e.code === -32002)
  assert.equal(store.task(task.id).state, S.COMPLETED)
  assert.equal(store.task(task.id).value.artifacts[0].parts[0].text, 'host result')
  assert.deepEqual(store.all('attempts')[0].cleanupErrors, ['cleanup was unconfirmed'])
  // 诊断键是随机 id，启动时还有存储清理诊断：按内容找，不依赖顺序。
  assert.ok(store.all('diagnostics').some((d) => d.kind === 'cleanup'))
})
