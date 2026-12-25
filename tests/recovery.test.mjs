import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { S } from '@agent-mesh/kernel/a2a'
import { digest, sleep, uid } from '@agent-mesh/kernel/crypto'
import { MeshError } from '@agent-mesh/kernel/errors'
import { InstanceLock, Store } from '@agent-mesh/store'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { validateConfig } from './config.mjs'
import { FixtureDriver, fixturePlugins, node, operator, pluginResolver, request, TOKEN, tmpRoot } from './helpers.mjs'

test('kernel lock is released after SIGKILL without blindly deleting stale files', async (t) => {
  const root = tmpRoot('mesh-lock-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'lock.sqlite'),
    script = fileURLToPath(new URL('./fixtures/lock-holder.mjs', import.meta.url))
  const p = spawn(process.execPath, [script, path], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => p.kill('SIGKILL'))
  const closed = new Promise((r) => p.once('close', r))
  await new Promise((r) => p.stdout.once('data', r))
  assert.throws(() => new InstanceLock(path), /already owns/)
  p.kill('SIGKILL')
  await closed
  const next = new InstanceLock(path)
  next.close()
  assert.ok(existsSync(path))
})
test('persistent Task, cursor secret and message idempotency survive daemon restart', async (t) => {
  const n = await node(null),
    { directory, input, instanceRoot } = n.test
  const body = request(),
    task = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', body)).task,
    secret = n.store.secret
  await n.close()
  const drivers = new Map([
    [
      'one',
      new FixtureDriver(() => {
        throw new Error('must not replay')
      }),
    ],
    ['two', new FixtureDriver()],
  ])
  // 重启沿用首次启动的合成插件注入表（input.agents.*.plugin 为 fake）。
  const next = await new MeshNode(input, { instanceRoot, drivers, env: { TEST_TOKEN: TOKEN }, plugins: fixturePlugins }).start()
  t.after(async () => {
    await next.close()
    rmSync(directory, { recursive: true, force: true })
  })
  assert.equal(next.store.secret, secret)
  assert.equal((await next.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', body)).task.id, task.id)
  assert.equal((await next.ctx.meshAgentApi.rpc('one', 'peer', 'GetTask', { id: task.id })).status.state, S.COMPLETED)
})
test('interrupted work reports failure and accepts a new task in the same session', async (t) => {
  const n = await node(null),
    { directory, input, instanceRoot } = n.test
  await n.close()
  const store = new Store(join(input.stateDir, 'mesh.sqlite')),
    taskId = uid(),
    contextId = uid(),
    bindingId = digest([input.nodeId, 'one', 'peer', contextId]),
    attemptId = uid()
  const task = { id: taskId, contextId, status: { state: S.WORKING, timestamp: new Date().toISOString() }, history: [], artifacts: [] }
  store.createTask({ task, agent: 'one', owner: 'peer', binding: bindingId })
  store.put('bindings', bindingId, {
    id: bindingId,
    agentId: 'one',
    cwd: input.agents.one.cwd,
    turns: 1,
    epoch: 1,
    runtimeSessionId: 'old',
  })
  store.put('attempts', attemptId, { id: attemptId, taskId, bindingId, epoch: 1, phase: 'running', text: 'write', deliveries: [] })
  store.close()
  let executions = 0
  const drivers = new Map([
    [
      'one',
      new FixtureDriver(async (job) => {
        executions++
        assert.equal(job.binding.runtimeSessionId, 'old')
        return { state: 'completed', text: 'new' }
      }),
    ],
    ['two', new FixtureDriver()],
  ])
  // 重启沿用首次启动的合成插件注入表（input.agents.*.plugin 为 fake）。
  const next = await new MeshNode(input, { instanceRoot, drivers, env: { TEST_TOKEN: TOKEN }, plugins: fixturePlugins }).start()
  t.after(async () => {
    await next.close()
    rmSync(directory, { recursive: true, force: true })
  })
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await sleep(80)
  assert.equal(executions, 0)
  assert.equal(next.store.task(taskId).state, S.FAILED)
  await assert.rejects(next.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('retry', { taskId })), /send a new task in the same conversation/)
  assert.equal((await next.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('new explicit work', { contextId }))).task.status.state, S.COMPLETED)
  assert.equal(executions, 1)
})
test('unknown outcome retains diagnostics and permits a new task in the same context', async (t) => {
  let calls = 0
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (job) => {
          if (++calls === 1) {
            job.checkpoint({ runtimeSessionId: 'same-session', pid: process.pid })
            throw new MeshError(-32050, 'X execution outcome unconfirmed: Runtime output line too large', 'EXECUTION_UNKNOWN')
          }
          assert.equal(job.binding.runtimeSessionId, 'same-session')
          return { state: 'completed', text: 'new work' }
        }),
      ],
    ]),
  })
  const task = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request())).task
  assert.equal(task.status.state, S.FAILED)
  assert.equal(task.metadata.failureCode, 'EXECUTION_UNKNOWN')
  assert.match(task.status.message.parts[0].text, /Cause: X execution outcome unconfirmed: Runtime output line too large/)
  assert.equal(n.store.all('attempts')[0].pid, process.pid)
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'peer', 'CancelTask', { id: task.id }), { code: -32002 })
  const next = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('new work', { contextId: task.contextId }))).task
  assert.equal(next.status.state, S.COMPLETED)
  assert.notEqual(next.id, task.id)
  assert.equal(calls, 2)
})
test('restart repairs an ambiguous outbound dispatch without resending', async (t) => {
  const n = await node(t)
  n.store.put('delegations', 'unknown', {
    id: 'unknown',
    scope: 'operator',
    phase: 'dispatching',
    target: { nodeId: 'missing', agentId: 'one' },
    conversation: 'x',
  })
  n.ctx.meshDelegations.repair()
  const r = await n.host.command(operator, 'task.get', { ref: 'delegation:unknown', refresh: false })
  assert.equal(r.disposition, 'uncertain')
  assert.equal(r.taskRef, null)
  assert.equal(n.store.tasks().length, 0)
})
test('failed transaction does not publish or run accepted work', async (t) => {
  let executions = 0
  const n = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          executions++
          return { state: 'completed', text: 'x' }
        }),
      ],
    ]),
  })
  const original = n.store.remember
  n.store.remember = () => {
    throw new Error('disk failure fixture')
  }
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request()), /disk failure/)
  n.store.remember = original
  // 观察窗口：验证不会自动重试、取消或唤醒任务。
  await sleep(40)
  assert.equal(executions, 0)
  assert.equal(n.store.tasks().length, 0)
  assert.equal(n.store.all('attempts').length, 0)
})
test('unsupported schema, network wildcard, missing TLS and duplicate identity fail closed', async (t) => {
  const n = await node(t),
    file = join(n.test.directory, 'unknown.sqlite'),
    db = new DatabaseSync(file)
  db.exec('PRAGMA user_version=201')
  assert.throws(() => new Store(file), /Unsupported database schema: 201/)
  db.exec('PRAGMA user_version=999')
  db.close()
  assert.throws(() => new Store(file), /数据库版本 999 高于程序支持的/)
  // 拒绝打开时不改动数据库。
  const untouched = new DatabaseSync(file)
  assert.equal(untouched.prepare('PRAGMA user_version').get().user_version, 999)
  assert.equal(untouched.prepare('SELECT count(*) AS n FROM sqlite_master').get().n, 0)
  untouched.close()
  // 配置校验沿用合成插件表解析（input.agents.*.plugin 为 fake；生产解析器不认识合成宿主）。
  const resolve = pluginResolver()
  assert.throws(() => validateConfig({ ...n.test.input, listen: { host: '0.0.0.0' } }, { TEST_TOKEN: TOKEN }, { plugins: resolve }), /Wildcard/)
  assert.throws(() => validateConfig({ ...n.test.input, listen: { host: '192.0.2.10', port: 9000 } }, { TEST_TOKEN: TOKEN }, { plugins: resolve }), /TLS/)
  assert.throws(
    () =>
      validateConfig(
        { ...n.test.input, peers: { a: { alias: 'aa', inboundSecretEnv: 'TEST_TOKEN' }, b: { alias: 'bb', inboundSecretEnv: 'TEST_TOKEN' } } },
        { TEST_TOKEN: TOKEN },
        { plugins: resolve },
      ),
    /Duplicate/,
  )
})
