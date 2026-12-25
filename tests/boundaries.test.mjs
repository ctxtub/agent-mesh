import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { RpcPeer } from '@agent-mesh/infra/ipc'
import { message, S } from '@agent-mesh/kernel/a2a'
import { sleep, uid } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { Engine } from '../packages/collab/tasks/lib/engine.js'
import { validateConfig } from './config.mjs'
import { FixtureDriver, pluginResolver, tmpRoot, until } from './helpers.mjs'

// 配置校验用合成宿主清单，与 node() 默认注入的同一张表。
const runtimePlugin = pluginResolver()

function fixture(t, run = async () => ({ state: 'completed', text: 'ok' })) {
  const dir = tmpRoot('mesh-boundary-')
  const input = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'node',
    alias: 'local',
    stateDir: join(dir, 'state'),
    agents: { one: { plugin: 'fake', cwd: dir, hostFile: join(dir, 'one-host.json') } },
  }
  const config = validateConfig(input, process.env, { plugins: runtimePlugin }),
    store = new Store(':memory:')
  const driver = new FixtureDriver(run),
    engine = new Engine(config, store, new Map([['one', driver]]))
  t.after(async () => {
    await engine.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { input, config, store, driver, engine, dir }
}
const req = (text = 'work', extra = {}) => ({ message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text }], ...extra } })
function latch() {
  let release
  const promise = new Promise((r) => (release = r))
  return { promise, release }
}
async function hold(gate, signal) {
  if (signal.aborted) throw signal.reason
  let abort
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([gate.promise, stopped])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

test('two independent sessions in one workspace can run concurrently', async (t) => {
  const gate = latch()
  let running = 0
  const { engine } = fixture(t, async (job) => {
    running++
    await hold(gate, job.signal)
    return { state: 'completed', text: 'ok' }
  })
  t.after(() => gate.release())
  const tasks = Array.from({ length: 2 }, () => engine.accept('one', 'owner', req()))
  await until(() => running === 2)
  assert.equal(engine.active.size, 2)
  gate.release()
  for (const task of tasks) assert.equal((await engine.wait('one', 'owner', task.id)).status.state, S.COMPLETED)
})
test('one bound native session still has a single writer', async (t) => {
  let running = 0,
    peak = 0
  const { engine } = fixture(t, async () => {
    running++
    peak = Math.max(peak, running)
    await new Promise((resolve) => setImmediate(resolve))
    running--
    return { state: 'completed', text: 'ok' }
  })
  const tasks = Array.from({ length: 3 }, () => engine.accept('one', 'owner', req('work', { contextId: 'shared-context' })))
  await Promise.all(tasks.map((t) => engine.wait('one', 'owner', t.id)))
  assert.equal(peak, 1)
})
test('a completed context accepts one explicit follow-up as a new Task', async (t) => {
  const { engine, store } = fixture(t)
  for (let i = 0; i < 2; i++) {
    const task = engine.accept('one', 'owner', req('work', { contextId: 'context' }))
    await engine.wait('one', 'owner', task.id)
  }
  assert.equal(store.all('bindings')[0].turns, 2)
})
test('Mesh installs no wall-clock execution timer', async (t) => {
  const gate = latch()
  let signal
  const { engine, config, store } = fixture(t, async (job) => {
    signal = job.signal
    await hold(gate, signal)
    return { state: 'completed', text: 'ok' }
  })
  // Deliberately inject a former setting below config validation: Core must not consume it.
  config.agents.one.maxRunMs = 1
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  const task = engine.accept('one', 'owner', req())
  await until(() => !!signal)
  await sleep(40)
  assert.equal(signal.aborted, false)
  assert.equal(store.task(task.id).state, S.WORKING)
  gate.release()
  assert.equal((await engine.wait('one', 'owner', task.id)).status.state, S.COMPLETED)
})
test('observer wait expiry is not Task expiry', async (t) => {
  const gate = latch()
  let signal
  const { engine, store } = fixture(t, async (job) => {
    signal = job.signal
    await hold(gate, signal)
    return { state: 'completed', text: 'done' }
  })
  const task = engine.accept('one', 'owner', req())
  await until(() => !!signal)
  const snapshot = await engine.wait('one', 'owner', task.id, undefined, 1)
  assert.equal(snapshot.status.state, S.WORKING)
  assert.equal(signal.aborted, false)
  gate.release()
  await engine.wait('one', 'owner', task.id)
  assert.equal(store.task(task.id).state, S.COMPLETED)
})
test('explicit caller cancellation still reaches the execution', async (t) => {
  const gate = latch()
  let signal
  const { engine } = fixture(t, async (job) => {
    signal = job.signal
    await hold(gate, signal)
    return { state: 'completed', text: 'unexpected' }
  })
  const task = engine.accept('one', 'owner', req())
  await until(() => !!signal)
  assert.equal((await engine.cancel('one', 'owner', task.id)).status.state, S.CANCELED)
  assert.equal(signal.reason, 'cancel')
})
test('removing budgets does not remove Task ownership and terminal protections', async (t) => {
  const { engine } = fixture(t)
  const task = engine.accept('one', 'owner', req())
  await engine.wait('one', 'owner', task.id)
  assert.throws(() => engine.owned('one', 'other', task.id), { code: -32001 })
  assert.throws(() => engine.accept('one', 'owner', req('again', { taskId: task.id })), /send a new task in the same conversation/)
})
test('lineage depth and same-Agent delegation do not impose execution budgets', async (t) => {
  const { engine, store } = fixture(t)
  engine.kick = () => {}
  const parent = engine.accept('one', 'owner', req())
  store.put('task-depth', parent.id, { depth: 1 })
  const calls = []
  const delegations = new Delegations({
    config: engine.c,
    node: new NodeInfo(engine.c),
    drivers: engine.drivers,
    store,
    safe: (v) => engine.safe(v),
    peer: {},
    localRpc: async (agent, owner, method, params) => {
      calls.push({ agent, owner, method, params })
      return { message: message('done') }
    },
  })
  t.after(() => delegations.close())
  const result = await delegations.send({ id: 'source', agentId: 'one', parentTaskId: parent.id }, { to: 'local/one', text: 'independent subtask', waitMs: 0 })
  assert.equal(result.disposition, 'completed')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.message.taskId, undefined)
  assert.equal(store.all('delegations')[0].depth, 2)
})

async function ipcFixture(t, handler) {
  const dir = tmpRoot('mesh-ipc-boundary-'),
    path = join(dir, 'ipc.sock')
  let serverPeer
  const server = createServer((socket) => (serverPeer = new RpcPeer(socket, handler)))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  const socket = createConnection(path)
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const client = new RpcPeer(socket)
  await until(() => !!serverPeer)
  t.after(async () => {
    client.close()
    serverPeer.close()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  return { client, serverPeer }
}
test('IPC execution request has no task deadline', async (t) => {
  const gate = latch()
  const { client, serverPeer } = await ipcFixture(t, async () => {
    await gate.promise
    return { ok: true }
  })
  const calls = Array.from({ length: 1 }, () => client.request('runtime.run', {}, null))
  calls.forEach((p) => p.catch(() => {}))
  try {
    await until(() => serverPeer.inflight.size === 1)
    assert.equal(client.closed, false)
    assert.ok([...client.pending.values()].every((p) => p.timer === null))
    gate.release()
    assert.ok((await Promise.all(calls)).every((r) => r.ok))
  } finally {
    gate.release()
  }
})
test('finite IPC control request timeouts remain available', async (t) => {
  const gate = latch()
  const { client } = await ipcFixture(t, async () => {
    await gate.promise
    return {}
  })
  try {
    await assert.rejects(client.request('control.inspect', {}, 5), { reason: 'TIMEOUT' })
  } finally {
    gate.release()
  }
})
test('a disconnected unlimited execution request rejects rather than hanging', async (t) => {
  const gate = latch()
  const { client, serverPeer } = await ipcFixture(t, async () => gate.promise)
  const result = client.request('runtime.run', {}, null)
  serverPeer.close()
  await assert.rejects(result, { reason: 'CONNECTION_LOST' })
  gate.release()
})
