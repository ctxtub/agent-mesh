// Synthetic transport failures; two isolated fixture nodes, no external hosts.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { NodeInfo } from '@agent-mesh/host/node'
import { MeshError } from '@agent-mesh/kernel/errors'
import { Store } from '@agent-mesh/store'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { FixtureDriver, link, node, operator, TOKEN, tmpRoot, until } from './helpers.mjs'

const cli = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
function child(args, env) {
  const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '',
    stderr = ''
  p.stdout.on('data', (x) => (stdout += x))
  p.stderr.on('data', (x) => (stderr += x))
  return { p, done: new Promise((resolve) => p.once('close', (code) => resolve({ code, stdout, stderr }))) }
}
function check(result) {
  assert.equal(result.disposition, 'failed')
  assert.equal(result.delivery.status, 'error')
  assert.equal(result.reason, 'PEER_RATE_LIMITED')
  assert.equal(result.data.peer, 'node-remote/one')
  assert.ok(Number.isInteger(result.data.retryAfterSec) && result.data.retryAfterSec >= 1 && result.data.retryAfterSec <= 60)
  assert.equal(result.task, null)
  assert.match(result.error, /rate limited this caller; retry after \d+s/)
}
test('对等节点入站限流默认每分钟 6000 次，可按节点配置覆盖', async (t) => {
  assert.equal((await node(t)).config.rateLimit, 6000)
  assert.equal((await node(t, { config: { rateLimit: 120 } })).config.rateLimit, 120)
})
test('two nodes: task send CLI/MCP expose PEER_RATE_LIMITED and retryAfterSec without quota cooldown or execution', async (t) => {
  let executed = 0
  const b = await node(t, {
    config: { nodeId: 'node-remote', rateLimit: 1 },
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async () => {
          executed++
          return { state: 'completed', text: 'done' }
        }),
      ],
    ]),
  })
  const root = tmpRoot('mesh-t3-caller-')
  const a = await node(t, { root, agents: { one: { hostFile: join(root, 'one-host.json') } } })
  link(a, 'remote', b)
  // Exhaust the caller's minute window without executing a task. The window is pinned
  // to "now" on every lookup: a slow child CLI/MCP start under a loaded test run can
  // cross a minute boundary, which resets the counter and lets the task through.
  const rates = b.http.rates,
    rawGet = rates.get.bind(rates)
  rates.get = (key) => (key === a.config.nodeId ? { minute: Math.floor(Date.now() / 60000), count: 1 } : rawGet(key))
  const rejected = await fetch(`${b.http.url}/a2a/one`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } })
  assert.equal(rejected.status, 429)
  assert.match(rejected.headers.get('retry-after'), /^[1-9]\d?$/)
  await rejected.text()
  let cooldownCalls = 0
  const original = a.ctx.meshModels.quota.recordCooldown.bind(a.ctx.meshModels.quota)
  a.ctx.meshModels.quota.recordCooldown = (...args) => {
    cooldownCalls++
    return original(...args)
  }
  const result = await a.host.command(operator, 'task.send', { to: 'remote/one', text: 'must not run', waitMs: 1000 })
  check(result)
  const hostFile = a.config.agents.one.hostFile
  const env = { MESH_SOCKET: a.socket, AGENT_MESH_HOST_FILE: hostFile }
  const sent = await child(['task', 'send', '--to', 'remote/one', '--text', 'must not run', '--wait', '1s', '--json'], env).done
  assert.equal(sent.code, 20)
  check(JSON.parse(sent.stdout))
  const mcp = child(['mcp', '--host-file', hostFile], env)
  t.after(() => {
    if (mcp.p.exitCode === null) mcp.p.kill()
  })
  const responses = new Map()
  let buffer = ''
  mcp.p.stdout.on('data', (x) => {
    buffer += x
    for (;;) {
      const i = buffer.indexOf('\n')
      if (i < 0) break
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      const r = JSON.parse(line)
      responses.set(r.id, r)
    }
  })
  const send = (method, id, params = {}) => mcp.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n')
  send('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  await until(() => responses.get(1))
  send('notifications/initialized')
  send('tools/call', 2, { name: 'agent_mesh_task_send', arguments: { to: 'remote/one', text: 'must not run', waitMs: 1000 } })
  const called = (await until(() => responses.get(2))).result
  check(called.structuredContent)
  mcp.p.stdin.end()
  assert.equal((await mcp.done).code, 0)
  for (const [method, params] of [
    ['mesh.shell.certify', { mode: 'exec' }],
    ['mesh.shell.certify', { mode: 'exec-lease' }],
    ['mesh.node.observe', {}],
    ['mesh.skill.read', {}],
  ]) {
    await assert.rejects(a.host.peer.rpc('node-remote', method, params), (e) => {
      assert.ok(e instanceof MeshError)
      assert.equal(e.code, -32004)
      assert.equal(e.reason, 'PEER_RATE_LIMITED')
      assert.ok(e.data.retryAfterSec >= 1 && e.data.retryAfterSec <= 60)
      assert.equal(e.data.peer, 'node-remote')
      assert.equal(e.json().data[0].metadata.retryAfterSec, String(e.data.retryAfterSec))
      return true
    })
  }
  assert.equal(executed, 0)
  assert.equal(cooldownCalls, 0)
  assert.equal(a.ctx.meshModels.quota.cooldowns.size, 0)
  console.log(
    `service/CLI/MCP disposition=failed phase=error reason=PEER_RATE_LIMITED retryAfterSec=${result.data.retryAfterSec}; shell certify/lease, observe, skill read same MeshError; executions=0 cooldownCalls=0 cooldowns=0`,
  )
})

test('host 429/rate limit retains cooldown; peer ingress rate limit never records it', async (t) => {
  const store = new Store(':memory:'),
    calls = [],
    config = { nodeId: 'local', alias: 'local', agents: { target: {} } }
  const d = new Delegations({
    config,
    node: new NodeInfo(config),
    store,
    safe: String,
    peer: {},
    localRpc: () => {},
  })
  d.setCooldowns((...args) => calls.push(args))
  t.after(async () => {
    await d.close()
    store.close()
  })
  for (const message of ['Host model returned 429', 'Host rate limit exceeded', 'Host error 1113']) {
    d.rpc = async () => {
      throw new MeshError(-32004, message, 'HOST_ERROR')
    }
    const r = await d.send(operator, { to: 'local/target', text: 'work', waitMs: 0 })
    assert.equal(r.disposition, 'failed')
  }
  assert.deepEqual(calls, [
    ['local/target', 'Host model returned 429'],
    ['local/target', 'Host rate limit exceeded'],
    ['local/target', 'Host error 1113'],
  ])
  d.rpc = async () => {
    throw Object.assign(new MeshError(-32004, 'Peer rate limited this caller', 'PEER_RATE_LIMITED', { peer: 'remote', retryAfterSec: '23' }), {
      data: { peer: 'remote', retryAfterSec: 23 },
    })
  }
  const r = await d.send(operator, { to: 'local/target', text: 'work', waitMs: 0 })
  assert.equal(r.reason, 'PEER_RATE_LIMITED')
  assert.equal(r.data.retryAfterSec, 23)
  assert.equal(calls.length, 3)
})
