import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { runtimePlugin } from '@agent-mesh/base'
import { connect } from '@agent-mesh/infra/ipc'
import { resolveEnvRef, SecretRegistry, secret } from '@agent-mesh/infra/secrets'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { validateConfig } from './config.mjs'
import { FixtureDriver, fixturePlugins, hostPlugins, node, TOKEN, until } from './helpers.mjs'

test('ordinary host MCP starts with host credentials, no execution grant, and retains task access across connections', async (t) => {
  const n = await node(t, { agents: { worker: { plugin: 'fake', cwd: process.cwd(), connector: 'worker' } } })
  const file = n.config.agents.worker.hostFile
  const p = spawn(process.execPath, ['bin/agent-mesh.mjs', 'mcp', '--host-file', file], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => p.kill())
  let buffer = '',
    stderr = ''
  const replies = new Map()
  p.stderr.on('data', (b) => (stderr += b))
  p.stdout.on('data', (b) => {
    buffer += b
    for (;;) {
      const i = buffer.indexOf('\n')
      if (i < 0) break
      const r = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      replies.set(r.id, r)
    }
  })
  const send = (id, method, params = {}) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n')
  send(1, 'initialize')
  assert.equal((await until(() => replies.get(1))).result.serverInfo.name, 'agent-mesh')
  send(undefined, 'notifications/initialized')
  send(2, 'tools/list')
  const tools = (await until(() => replies.get(2))).result.tools
  assert.equal(tools.length, 22)
  assert.ok(tools.every((t) => t.name.startsWith('agent_mesh_')))
  send(3, 'tools/call', { name: 'agent_mesh_task_send', arguments: { to: 'test/worker', text: 'ordinary session', waitMs: 0 } })
  let sent = (await until(() => replies.get(3))).result.structuredContent
  if (sent.disposition === 'pending') {
    send(4, 'tools/call', { name: 'agent_mesh_task_wait', arguments: { ref: sent.delegationRef, timeoutMs: 15000 } })
    sent = (await until(() => replies.get(4), 16000)).result.structuredContent
  }
  assert.equal(sent.disposition, 'completed', stderr)
  assert.equal(sent.task.metadata.mesh.source.agentId, 'worker')
  assert.equal(sent.task.metadata.mesh.source.assurance, 'local-agent')
  const peer = await connect(n.socket, { role: 'host', id: 'worker', token: TOKEN })
  t.after(() => peer.close())
  const call = (method, args = {}, extra = {}) => peer.request('host.command', { agentId: 'worker', method, args, ...extra })
  const got = await call('task.get', { ref: sent.taskRef }, { executionId: 'expired-context', epoch: 1 })
  assert.equal(got.disposition, 'completed')
  await assert.rejects(call('doctor'), /Operator/)
  await assert.rejects(call('session.open', { agent: 'worker' }), /Unknown Mesh command/)
  await assert.rejects(call('task.send', { to: 'forbidden/agent', text: 'x' }), /configured|Unknown|denied/i)
  await assert.rejects(call('agents.list', {}, { agentId: 'another' }), /cannot use/)
  await assert.rejects(connect(n.socket, { role: 'host', id: 'worker', token: 'wrong' }), /credential/)
  p.stdin.end()
})

test('host execution context associates children without changing host ownership or surviving authorization', async (t) => {
  const n = await node(t, { agents: { worker: { plugin: 'fake', cwd: process.cwd(), connector: 'worker' } } })
  const plain = n.ctx.meshSessions.hostScope('worker', { agentId: 'worker' })
  const controller = new AbortController()
  n.ctx.meshEngine.active.set('parent', { agent: 'worker', controller, attempt: { id: 'execution', epoch: 4, taskId: 'parent' } })
  const task = n.ctx.meshSessions.hostScope('worker', { agentId: 'worker', executionId: 'execution', epoch: 4 })
  assert.equal(task.id, plain.id)
  assert.equal(task.parentTaskId, 'parent')
  n.ctx.meshEngine.active.delete('parent')
  assert.deepEqual(n.ctx.meshSessions.hostScope('worker', { agentId: 'worker', executionId: 'execution', epoch: 4 }), plain)
})
test('MCP bridge rereads a rotated identity after disconnect and never replays a lost in-flight call', async (t) => {
  let runs = 0
  const driver = new FixtureDriver(async (job) => {
    runs++
    await new Promise((_, reject) => job.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { reason: 'EXECUTION_UNKNOWN' }))))
  })
  const drivers = new Map([['worker', driver]])
  const n = await node(t, { drivers, agents: { worker: { plugin: 'fake', cwd: process.cwd(), connector: 'worker' } } })
  const file = n.config.agents.worker.hostFile
  // 桥经一个可随时切断的转发 socket 连守护，模拟守护崩溃时的断线。
  const relay = join(n.test.directory, 'relay.sock')
  const links = new Set()
  const server = createServer((downstream) => {
    const upstream = createConnection(n.socket)
    for (const [from, to] of [
      [downstream, upstream],
      [upstream, downstream],
    ]) {
      links.add(from)
      from.on('error', () => {})
      from.once('close', () => {
        links.delete(from)
        to.destroy()
      })
      from.pipe(to)
    }
  })
  await new Promise((resolve) => server.listen(relay, resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const p = spawn(process.execPath, ['bin/agent-mesh.mjs', 'mcp', '--host-file', file, '--socket', relay], {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => p.kill())
  let buffer = '',
    stderr = ''
  const replies = new Map()
  p.stderr.on('data', (b) => (stderr += b))
  p.stdout.on('data', (b) => {
    buffer += b
    for (;;) {
      const i = buffer.indexOf('\n')
      if (i < 0) break
      const r = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      replies.set(r.id, r)
    }
  })
  const send = (id, method, params = {}) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n')
  send(1, 'initialize')
  assert.equal((await until(() => replies.get(1))).result.serverInfo.name, 'agent-mesh')
  send(undefined, 'notifications/initialized')
  send(2, 'tools/call', { name: 'agent_mesh_agents_list', arguments: {} })
  assert.equal((await until(() => replies.get(2))).result.isError, undefined, stderr)
  // In-flight dispatch: the call reaches the daemon exactly once; when the socket
  // dies mid-flight the bridge must surface CONNECTION_LOST instead of retrying.
  send(3, 'tools/call', { name: 'agent_mesh_task_send', arguments: { to: 'test/worker', text: 'long work', waitMs: 60000 } })
  await until(() => runs === 1)
  const { directory, input, instanceRoot, plugins } = n.test
  await n.host.command({ id: 'operator', operator: true }, 'credential.rotate', { agent: 'worker' })
  assert.notEqual(JSON.parse(readFileSync(file, 'utf8')).token, TOKEN)
  for (const link of links) link.destroy()
  const lost = (await until(() => replies.get(3))).result
  assert.equal(lost.isError, true, stderr)
  assert.match(lost.content?.[0]?.text ?? '', /IPC disconnected/)
  await n.close()
  // New calls rebuild the peer (hello/auth redone) against the restarted daemon.
  const next = await new MeshNode(input, { instanceRoot, drivers, env: { TEST_TOKEN: TOKEN }, plugins }).start()
  t.after(async () => {
    await next.close()
    rmSync(directory, { recursive: true, force: true })
  })
  send(4, 'tools/call', { name: 'agent_mesh_agents_list', arguments: {} })
  assert.equal((await until(() => replies.get(4))).result.isError, undefined, stderr)
  send(5, 'tools/call', { name: 'agent_mesh_agents_list', arguments: {} })
  assert.equal((await until(() => replies.get(5))).result.isError, undefined, stderr)
  assert.equal(runs, 1)
  p.stdin.end()
})

test('graceful shutdown answers in-flight host commands before the socket closes', async (t) => {
  let running = false
  const driver = new FixtureDriver(async (job) => {
    running = true
    await new Promise((_, reject) => job.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { reason: 'EXECUTION_UNKNOWN' }))))
  })
  const n = await node(t, { drivers: new Map([['worker', driver]]) })
  const peer = await connect(n.socket, { role: 'host', id: 'worker', token: TOKEN })
  t.after(() => peer.close())
  const sent = peer.request('host.command', { agentId: 'worker', method: 'task.send', args: { to: 'test/worker', text: 'long work', waitMs: 60000 } })
  await until(() => running)
  await n.close()
  const result = await sent
  assert.equal(result.disposition, 'pending')
  assert.match(result.delegationRef, /^delegation:/)
  await until(() => peer.closed)
})

test('credential references validate secrets and registry includes runtime revocation', () => {
  const env = { VALID: 'v'.repeat(32), SHORT: 'short', NL: 'x'.repeat(32) + '\n' }
  assert.equal(secret({ secretEnv: 'VALID' }, env), env.VALID)
  for (const ref of [{ secretEnv: 'SHORT' }, { secretEnv: 'NL' }, { secretEnv: 'MISSING' }, {}, null]) assert.throws(() => secret(ref, env), { code: -32602 })
  assert.equal(resolveEnvRef('env:VALID', env), env.VALID)
  assert.equal(resolveEnvRef('env:MISSING', env), '')
  const registry = new SecretRegistry({ peers: { p: { token: 'peer', inboundToken: 'in' } } })
  registry.set('host:c', 'connector')
  registry.set('session', 'runtime')
  assert.deepEqual(registry.list(), ['peer', 'in', 'connector', 'runtime'])
  registry.delete('session')
  assert.ok(!registry.list().includes('runtime'))
})

test('IPC hello accepts only operator and host; rejects bridge, agent and unknown roles', async (t) => {
  const n = await node(t, {
    agents: {
      one: { plugin: 'fake', cwd: process.cwd(), connector: 'one', shellExec: true },
      two: { plugin: 'fake', cwd: process.cwd(), connector: 'two', shellExec: false },
    },
  })

  await assert.rejects(
    connect(n.socket, { role: 'bridge', id: 'one', token: TOKEN }),
    (error) => error.code === -32050 && /Authentication required/.test(error.message),
  )

  await assert.rejects(
    connect(n.socket, { role: 'agent', token: 'synthetic-token' }),
    (error) => error.code === -32050 && /Authentication required/.test(error.message),
  )

  await assert.rejects(connect(n.socket, { role: 'unknown', token: 'any' }), (error) => error.code === -32050 && /Authentication required/.test(error.message))

  const opPeer = await connect(n.socket, { role: 'operator', token: n.adminToken })
  t.after(() => opPeer.close())
  assert.equal(opPeer.hello.apiVersion, 'mesh.command/2')
  assert.equal(opPeer.hello.agents, undefined)

  const hostPeer1 = await connect(n.socket, { role: 'host', id: 'one', token: TOKEN })
  t.after(() => hostPeer1.close())
  assert.deepEqual(hostPeer1.hello.agents, { one: { shellExec: true } })

  const hostPeer2 = await connect(n.socket, { role: 'host', id: 'two', token: TOKEN })
  t.after(() => hostPeer2.close())
  assert.deepEqual(hostPeer2.hello.agents, { two: { shellExec: false } })
})

test('hostScope associates the running execution; unassociated calls stay valid', async (t) => {
  const mixed = { ...fixturePlugins, t3: hostPlugins.t3 }
  const n = await node(t, {
    plugins: mixed,
    agents: {
      worker: { plugin: 'fake', cwd: process.cwd(), connector: 'worker' },
      dsh: { plugin: 't3', host: 'dsh', connector: 'dsh-acp', t3InstanceId: 'acpLocal_dsh', t3ProjectId: 'workspace', runtimeMode: 'full-access' },
    },
  })

  const workerBase = n.ctx.meshSessions.hostScope('worker', { agentId: 'worker' })

  const controller = new AbortController()
  n.ctx.meshEngine.active.set('task-worker', {
    agent: 'worker',
    controller,
    attempt: { id: 'exec-worker-1', epoch: 2, taskId: 'task-worker' },
  })
  n.ctx.meshEngine.active.set('task-dsh', {
    agent: 'dsh',
    controller,
    attempt: { id: 'exec-dsh-1', epoch: 5, taskId: 'task-dsh' },
  })

  const workerMatched = n.ctx.meshSessions.hostScope('worker', { agentId: 'worker', executionId: 'exec-worker-1', epoch: 2 })
  assert.equal(workerMatched.id, workerBase.id)
  assert.equal(workerMatched.parentTaskId, 'task-worker')
  assert.equal(workerMatched.executionId, 'exec-worker-1')
  assert.equal(workerMatched.epoch, 2)

  const dshMatched = n.ctx.meshSessions.hostScope('dsh-acp', { agentId: 'dsh', executionId: 'exec-dsh-1', epoch: 5 })
  assert.equal(dshMatched.agentId, 'dsh')
  assert.equal(dshMatched.parentTaskId, 'task-dsh')
  assert.equal(dshMatched.executionId, 'exec-dsh-1')
  assert.equal(dshMatched.epoch, 5)

  const workerBadEpoch = n.ctx.meshSessions.hostScope('worker', { agentId: 'worker', executionId: 'exec-worker-1', epoch: 99 })
  assert.equal(workerBadEpoch.parentTaskId, undefined)
  assert.equal(workerBadEpoch.executionId, undefined)

  const dshWrongAgent = n.ctx.meshSessions.hostScope('dsh-acp', { agentId: 'dsh', executionId: 'exec-worker-1', epoch: 2 })
  assert.equal(dshWrongAgent.parentTaskId, undefined)
  assert.equal(dshWrongAgent.executionId, undefined)

  controller.abort()
  const workerAborted = n.ctx.meshSessions.hostScope('worker', { agentId: 'worker', executionId: 'exec-worker-1', epoch: 2 })
  assert.equal(workerAborted.parentTaskId, undefined)
  assert.equal(workerAborted.executionId, undefined)
})

test('DSH accepts host identity configuration; caller rejects overrides', () => {
  const base = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'test-node',
    alias: 'test',
    stateDir: process.cwd(),
  }
  const env = { TEST_TOKEN: 'x'.repeat(32) }

  const dshInput = {
    ...base,
    agents: { dsh: { plugin: 't3', host: 'dsh', connector: 'dsh-acp', t3InstanceId: 'acpLocal_dsh', t3ProjectId: 'workspace', runtimeMode: 'full-access' } },
  }
  assert.equal(validateConfig(dshInput, env, { plugins: runtimePlugin }).agents.dsh.plugin, 't3')
  const withHostFile = (hostFile) => ({ ...base, agents: { dsh: { ...dshInput.agents.dsh, hostFile } } })
  assert.throws(() => validateConfig(withHostFile('relative.json'), env, { plugins: runtimePlugin }), /absolute hostFile/)
  const absolute = join(process.cwd(), 'dsh-host.json')
  assert.equal(validateConfig(withHostFile(absolute), env, { plugins: runtimePlugin }).agents.dsh.hostFile, absolute)

  const callerInput = {
    ...base,
    agents: { caller: { plugin: 'caller', connector: 'caller' } },
  }
  assert.throws(
    () => validateConfig({ ...callerInput, agents: { caller: { ...callerInput.agents.caller, hostFile: '/tmp/custom' } } }, env, { plugins: runtimePlugin }),
    /Caller-only identity does not execute tasks: hostFile/,
  )
  assert.equal(validateConfig(callerInput, { TEST_TOKEN: 'x'.repeat(32) }, { plugins: runtimePlugin }).agents.caller.plugin, 'caller')
})
