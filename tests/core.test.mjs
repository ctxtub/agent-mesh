import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { S, taskView, validateMessage } from '@agent-mesh/kernel/a2a'
import { sleep, uid } from '@agent-mesh/kernel/crypto'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { FixtureDriver, node, request, TOKEN, tmpRoot, until } from './helpers.mjs'

test('one device service hosts multiple independently addressable agents', async (t) => {
  const n = await node(t)
  const first = await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request())
  const second = await n.ctx.meshAgentApi.rpc('two', 'p', 'SendMessage', request())
  assert.equal(first.task.status.state, S.COMPLETED)
  assert.equal(second.task.status.state, S.COMPLETED)
  assert.notEqual(first.task.id, second.task.id)
  await assert.rejects(n.ctx.meshAgentApi.rpc('two', 'p', 'GetTask', { id: first.task.id }), { code: -32001 })
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'other', 'GetTask', { id: first.task.id }), { code: -32001 })
})
test('device singleton is independent of the chosen stateDir', async (t) => {
  const n = await node(t)
  const input = { ...n.test.input, stateDir: join(n.test.directory, 'other-state') }
  await assert.rejects(
    new MeshNode(input, { instanceRoot: n.test.instanceRoot, drivers: n.test.drivers, env: { TEST_TOKEN: TOKEN }, plugins: n.test.plugins }).start(),
    /already owns/,
  )
  assert.equal((await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request())).task.status.state, S.COMPLETED)
})
test('same message id is idempotent; changing its content is rejected', async (t) => {
  let calls = 0
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          calls++
          return { state: 'completed', text: 'ok' }
        }),
      ],
    ]),
  })
  const p = request()
  const a = await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', p),
    b = await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', p)
  assert.equal(a.task.id, b.task.id)
  assert.equal(calls, 1)
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', { message: { ...p.message, parts: [{ text: 'changed' }] } }), /reused/)
})
test('input-required resumes the same Task and explicit context; terminal input is rejected', async (t) => {
  let calls = 0
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => (++calls === 1 ? { state: 'input-required', text: 'Which branch?' } : { state: 'completed', text: 'main reviewed' })),
      ],
    ]),
  })
  const a = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('review'))).task
  assert.equal(a.status.state, S.INPUT_REQUIRED)
  const b = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('main', { taskId: a.id }))).task
  assert.equal(b.id, a.id)
  assert.equal(b.contextId, a.contextId)
  assert.equal(b.status.state, S.COMPLETED)
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('again', { taskId: a.id })), { code: -32004 })
  const c = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('new', { contextId: a.contextId }))).task
  assert.notEqual(c.id, a.id)
  assert.equal(c.contextId, a.contextId)
})
test('mismatched task/context is rejected without another execution', async (t) => {
  const n = await node(t, { drivers: new Map([['one', new FixtureDriver(async () => ({ state: 'input-required', text: 'more' }))]]) })
  const a = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request())).task
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('answer', { taskId: a.id, contextId: 'wrong' })), /mismatch/)
})
test('returnImmediately and observer disconnect do not cancel execution', async (t) => {
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          await gate.promise
          return { state: 'completed', text: 'done' }
        }),
      ],
    ]),
  })
  const a = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', { ...request(), configuration: { returnImmediately: true } })).task
  assert.equal(a.status.state, S.SUBMITTED)
  const c = new AbortController()
  const waiter = n.ctx.meshEngine.wait('one', 'p', a.id, c.signal)
  c.abort()
  await assert.rejects(waiter)
  gate.resolve()
  await until(() => n.store.task(a.id).state === S.COMPLETED)
})
test('cancellation waits for the driver to stop and is idempotent', async (t) => {
  let stopped = false
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (j) => {
          try {
            await new Promise((_, reject) => {
              if (j.signal.aborted) reject(j.signal.reason)
              else j.signal.addEventListener('abort', () => reject(j.signal.reason), { once: true })
            })
          } finally {
            await nextTurn()
            stopped = true
          }
          return { state: 'completed', text: 'not reached' }
        }),
      ],
    ]),
  })
  const a = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', { ...request(), configuration: { returnImmediately: true } })).task
  await until(() => n.store.task(a.id).state === S.WORKING)
  const canceled = await n.ctx.meshAgentApi.rpc('one', 'p', 'CancelTask', { id: a.id })
  assert.equal(stopped, true)
  assert.equal(canceled.status.state, S.CANCELED)
  assert.equal((await n.ctx.meshAgentApi.rpc('one', 'p', 'CancelTask', { id: a.id })).status.state, S.CANCELED)
})
test('non-explicit runtime success cannot become successful Task completion', async (t) => {
  const n = await node(t, { drivers: new Map([['one', new FixtureDriver(async () => ({ text: 'looks good' }))]]) })
  assert.equal((await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request())).task.status.state, S.FAILED)
})
test('continued contexts are not turn-budgeted; unsupported input still fails before execution', async (t) => {
  let calls = 0
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          calls++
          return { state: 'completed', text: 'ok' }
        }),
      ],
    ]),
  })
  const a = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request())).task
  const b = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('again', { contextId: a.contextId }))).task
  assert.equal(b.status.state, S.COMPLETED)
  assert.equal(b.contextId, a.contextId)
  assert.notEqual(b.id, a.id)
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ data: { x: 1 } }] } }), {
    code: -32005,
  })
  assert.equal(calls, 2)
})
test('standard list uses scoped keyset cursors and omits artifacts by default', async (t) => {
  const n = await node(t)
  const ids = []
  for (let i = 0; i < 4; i++) ids.push((await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request('x', { contextId: 'list' }))).task.id)
  const a = await n.ctx.meshAgentApi.rpc('one', 'p', 'ListTasks', { pageSize: 2, contextId: 'list' })
  assert.equal(a.pageSize, 2)
  assert.equal(a.totalSize, 4)
  assert.equal(a.tasks.length, 2)
  assert.ok(a.nextPageToken)
  assert.ok(a.tasks.every((t) => !Object.hasOwn(t, 'artifacts')))
  const b = await n.ctx.meshAgentApi.rpc('one', 'p', 'ListTasks', { pageSize: 2, contextId: 'list', pageToken: a.nextPageToken })
  assert.equal(b.nextPageToken, '')
  assert.equal(new Set([...a.tasks, ...b.tasks].map((t) => t.id)).size, 4)
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'other', 'ListTasks', { pageSize: 2, contextId: 'list', pageToken: a.nextPageToken }), /cursor|pageToken/i)
  const full = await n.ctx.meshAgentApi.rpc('one', 'p', 'ListTasks', { includeArtifacts: true, historyLength: 0, status: S.COMPLETED })
  assert.ok(full.tasks.every((t) => t.artifacts.length === 1 && !Object.hasOwn(t, 'history')))
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'p', 'ListTasks', { pageSize: 0 }))
})
test('independent sessions sharing a workspace are not mesh-serialized', async (t) => {
  let active = 0,
    max = 0
  const run = async () => {
    active++
    max = Math.max(max, active)
    await until(() => max === 2)
    active--
    return { state: 'completed', text: 'ok' }
  }
  const root = tmpRoot('mesh-workspace-')
  const agents = { one: { plugin: 'fake', cwd: root }, two: { plugin: 'fake', cwd: root } }
  const n = await node(t, {
    root,
    agents,
    drivers: new Map([
      ['one', new FixtureDriver(run)],
      ['two', new FixtureDriver(run)],
    ]),
  })
  await Promise.all(['one', 'two'].map((agent) => n.ctx.meshAgentApi.rpc(agent, 'p', 'SendMessage', request())))
  assert.equal(max, 2)
})
test('same-device child result remains in the source inbox after parent completion', async (t) => {
  const root = tmpRoot('mesh-child-')
  let parentTurns = 0
  const parent = new FixtureDriver(async (job) => {
    parentTurns++
    const r = await job.call('task.send', { to: 'test/child', text: 'work', waitMs: 0 })
    assert.equal(r.disposition, 'pending')
    return { state: 'completed', text: 'waiting' }
  })
  const child = new FixtureDriver(async () => {
    await nextTurn()
    return { state: 'completed', text: 'child work' }
  })
  const agents = { parent: { plugin: 'fake', cwd: root }, child: { plugin: 'fake', cwd: root } }
  const n = await node(t, {
    root,
    agents,
    drivers: new Map([
      ['parent', parent],
      ['child', child],
    ]),
  })
  const a = (await n.ctx.meshAgentApi.rpc('parent', 'p', 'SendMessage', { ...request(), configuration: { returnImmediately: true } })).task
  await until(() => n.store.task(a.id).state === S.COMPLETED, 6000)
  await until(() => n.store.all('inbox').length === 1)
  n.ctx.meshDelegations.tick()
  assert.equal(parentTurns, 1)
  assert.equal(n.store.task(a.id).value.artifacts[0].parts[0].text, 'waiting')
  assert.equal(n.store.all('inbox')[0].parentTaskId, a.id)
  assert.equal(n.store.all('inbox')[0].status, 'unread')
})
test('context mappings and manual inbox are isolated by trusted source scope', async (t) => {
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          await nextTurn()
          return { state: 'completed', text: 'ok' }
        }),
      ],
    ]),
  })
  const s1 = { id: 'session-1', agentId: 'one', deliveryMode: 'manual-inbox' },
    s2 = { ...s1, id: 'session-2' }
  const a = await n.host.command(s1, 'task.send', { to: 'test/one', text: 'x', conversation: 'same', waitMs: 0 })
  const b = await n.host.command(s2, 'task.send', { to: 'test/one', text: 'x', conversation: 'same', waitMs: 0 })
  await until(() => n.store.all('inbox').length === 2)
  const ra = await n.host.command(s1, 'task.get', { ref: a.taskRef }),
    rb = await n.host.command(s2, 'task.get', { ref: b.taskRef })
  assert.notEqual(ra.task.contextId, rb.task.contextId)
  await assert.rejects(n.host.command(s2, 'task.get', { ref: a.taskRef }), { code: -32001 })
  assert.deepEqual(
    (await n.host.command(s1, 'task.list')).items.map((i) => i.taskRef),
    [a.taskRef],
  )
})
test('clarification tool records intent and does not change task state until the turn stops', async (t) => {
  let seen
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (j) => {
          await j.call('task.request_input', { question: 'Which repository?' })
          seen = n.store.task(j.taskId).state
          await assert.rejects(j.call('task.send', { to: 'test/one', text: 'not allowed' }), /end the current turn/)
          return { state: 'completed', text: 'question' }
        }),
      ],
    ]),
  })
  const a = (await n.ctx.meshAgentApi.rpc('one', 'p', 'SendMessage', request())).task
  assert.equal(seen, S.WORKING)
  assert.equal(a.status.state, S.INPUT_REQUIRED)
})
test('protocol validation preserves data shape while rejecting malformed unions and legacy roles', () => {
  const m = { messageId: 'm', role: 'ROLE_USER', parts: [{ data: { x: 1 }, mediaType: 'application/json' }] }
  assert.deepEqual(validateMessage(m), m)
  assert.throws(() => validateMessage({ ...m, role: 'user' }))
  assert.throws(() => validateMessage({ ...m, parts: [{ text: 'x', data: {} }] }))
  assert.equal(Object.hasOwn(taskView({ id: 't', history: [m], artifacts: [] }, 0, false), 'history'), false)
})
test('caller explicitly starts new parent tasks to answer and read child clarification', async (t) => {
  let childTurns = 0,
    parentTurns = 0,
    ref
  const parent = new FixtureDriver(async (j) => {
    parentTurns++
    if (parentTurns === 1) {
      ref = (await j.call('task.send', { to: 'test/child', text: 'review', waitMs: 0 })).taskRef
      return { state: 'completed', text: 'waiting' }
    }
    const child = await j.call('task.get', { ref, refresh: true })
    if (child.disposition === 'input-required') {
      await j.call('task.input', { ref, text: 'main', waitMs: 0 })
      return { state: 'completed', text: 'answered' }
    }
    return { state: 'completed', text: 'combined' }
  })
  const child = new FixtureDriver(async () => {
    await nextTurn()
    return ++childTurns === 1 ? { state: 'input-required', text: 'Which branch?' } : { state: 'completed', text: 'done' }
  })
  const n = await node(t, {
    drivers: new Map([
      ['parent', parent],
      ['child', child],
    ]),
  })
  const task = (await n.ctx.meshAgentApi.rpc('parent', 'p', 'SendMessage', { ...request(), configuration: { returnImmediately: true } })).task
  await until(() => n.store.task(task.id).state === S.COMPLETED, 6000)
  await until(() => n.store.tasks().some((r) => r.agent === 'child' && r.state === S.INPUT_REQUIRED))
  n.ctx.meshDelegations.tick()
  assert.equal(parentTurns, 1)
  await n.ctx.meshAgentApi.rpc('parent', 'p', 'SendMessage', request('Answer child', { contextId: task.contextId }))
  await until(() => n.store.tasks().some((r) => r.agent === 'child' && r.state === S.COMPLETED))
  await n.ctx.meshAgentApi.rpc('parent', 'p', 'SendMessage', request('Read child result', { contextId: task.contextId }))
  assert.equal(childTurns, 2)
  assert.equal(parentTurns, 3)
  assert.equal(n.store.tasks().filter((x) => x.agent === 'child').length, 1)
})
test('an explicit peer-input hold is not bypassed by a late child result', async (t) => {
  let parentTurns = 0
  const parent = new FixtureDriver(async (j) => {
    if (++parentTurns === 1) {
      await j.call('task.send', { to: 'test/child', text: 'work', waitMs: 0 })
      await j.call('task.request_input', { question: 'Need your decision' })
      return { state: 'completed', text: 'waiting' }
    }
    return { state: 'completed', text: 'received decision' }
  })
  const child = new FixtureDriver(async () => {
    await nextTurn()
    return { state: 'completed', text: 'child' }
  })
  const n = await node(t, {
    drivers: new Map([
      ['parent', parent],
      ['child', child],
    ]),
  })
  const task = (await n.ctx.meshAgentApi.rpc('parent', 'p', 'SendMessage', request())).task
  await until(() => n.store.all('inbox').length === 1)
  // 验证迟到结果在观察窗口内不会自动启动父任务。
  await sleep(80)
  assert.equal(parentTurns, 1)
  assert.equal(n.store.task(task.id).state, S.INPUT_REQUIRED)
  const continued = (await n.ctx.meshAgentApi.rpc('parent', 'p', 'SendMessage', request('decision', { taskId: task.id }))).task
  assert.equal(continued.status.state, S.COMPLETED)
  assert.equal(parentTurns, 2)
})

test('sleep：正常到期后摘除 abort 监听，不在长生命周期 signal 上累积', async () => {
  const ac = new AbortController()
  // 此处直接测试 sleep 本身的监听器清理，不是等待异步结算。
  for (let i = 0; i < 20; i++) await sleep(1, ac.signal)
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0)
  const p = sleep(10000, ac.signal)
  ac.abort()
  await assert.rejects(p)
})
