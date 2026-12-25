import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { connect } from '@agent-mesh/infra/ipc'
import { parse } from '../apps/cli/lib/args.js'
import { pluginCli } from '../apps/cli/lib/daemon.js'
import { helpFor } from '../apps/cli/lib/help.js'
import { exitCode } from '../apps/cli/lib/request.js'
import { credentials } from '../apps/cli/lib/session.js'
import { FixtureDriver, node, TOKEN, until } from './helpers.mjs'

const cli = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
const adminFile = (n) => join(n.config.stateDir, 'operator.json')
function child(args, env = {}) {
  const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '',
    stderr = ''
  p.stdout.on('data', (c) => (stdout += c))
  p.stderr.on('data', (c) => (stderr += c))
  return { p, done: new Promise((resolve) => p.once('close', (code) => resolve({ code, stdout, stderr }))) }
}
test('one CLI talks to existing daemon: operator session, scoped send/get, no spawned daemon', async (t) => {
  const n = await node(t)
  const admin = ['--socket', n.socket, '--admin-file', adminFile(n), '--json']
  const listed = await child(['agents', 'list', ...admin]).done
  assert.equal(listed.code, 0)
  assert.equal(JSON.parse(listed.stdout).agents.length, 2)
  const policy = await child(['scheduler', 'policy', ...admin]).done
  assert.equal(policy.code, 0)
  assert.deepEqual(Object.keys(JSON.parse(policy.stdout)).sort(), [
    'agents',
    'exclude',
    'models',
    'nodes',
    'preference',
    'rules',
    'skills',
    'source',
    'syncedAt',
    'updatedAt',
    'version',
  ])
  const hostFile = join(n.test.directory, 'one-host.json')
  writeFileSync(hostFile, JSON.stringify({ connectorId: 'one', token: TOKEN, agentId: 'one' }), { mode: 0o600 })
  const env = { AGENT_MESH_HOST_FILE: hostFile, MESH_SOCKET: n.socket }
  const sent = await child(['task', 'send', '--to', 'test/two', '--text', 'hello', '--wait', '1s', '--json'], env).done
  assert.equal(sent.code, 0)
  const result = JSON.parse(sent.stdout)
  assert.equal(result.disposition, 'completed')
  const got = await child(['task', 'get', result.taskRef, '--json'], env).done
  assert.equal(JSON.parse(got.stdout).task.id, result.task.id)
  const denied = await child(['doctor', '--json'], env).done
  assert.notEqual(denied.code, 0)
  assert.match(denied.stderr, /Operator/)
  assert.equal(n.ctx.meshEngine.active.size, 0)
})
test('CLI pending and uncertain have distinct exit codes; no success inferred from output text', async (t) => {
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
  const hostFile = join(n.test.directory, 'one-host.json')
  writeFileSync(hostFile, JSON.stringify({ connectorId: 'one', token: TOKEN, agentId: 'one' }), { mode: 0o600 })
  const result = await child(['task', 'send', '--to', 'test/one', '--text', 'work', '--wait', '0ms', '--json'], {
    MESH_SOCKET: n.socket,
    AGENT_MESH_HOST_FILE: hostFile,
  }).done
  assert.equal(result.code, 10)
  assert.equal(JSON.parse(result.stdout).disposition, 'pending')
  gate.resolve()
  assert.equal(exitCode({ disposition: 'uncertain' }, 'task.send'), 21)
  assert.equal(exitCode({ disposition: 'failed' }, 'task.get'), 20)
})
test('CLI rejects identity override, public credentials and symlinks', async (t) => {
  const n = await node(t),
    file = join(n.test.directory, 'public.json'),
    link = join(n.test.directory, 'link.json')
  writeFileSync(file, '{"token":"x"}', { mode: 0o644 })
  assert.throws(() => credentials({ 'host-file': file }), /private/)
  chmodSync(file, 0o600)
  symlinkSync(file, link)
  assert.throws(() => credentials({ 'host-file': link }), /private/)
  assert.throws(() => parse(['task', 'send', '--as-agent', 'someone']), /Unknown/)
  assert.equal(parse(['task', 'get', 'task:example', '--no-refresh']).flags['no-refresh'], true)
})
test('Skill install is single-source and refuses overwriting different content', async (t) => {
  const n = await node(t),
    directory = join(n.test.directory, 'skills')
  const a = await child(['skill', 'install', '--directory', directory]).done
  assert.equal(a.code, 0)
  const path = join(directory, 'agent-mesh', 'SKILL.md')
  assert.equal(readFileSync(path, 'utf8'), readFileSync(new URL('../skills/agent-mesh/SKILL.md', import.meta.url), 'utf8'))
  writeFileSync(path, 'other')
  assert.notEqual((await child(['skill', 'install', '--directory', directory]).done).code, 0)
})
test('MCP stdio initialize/list/call uses same command contract and rejects operator mode', async (t) => {
  const n = await node(t)
  const hostFile = join(n.test.directory, 'one-host.json')
  writeFileSync(hostFile, JSON.stringify({ connectorId: 'one', token: TOKEN, agentId: 'one' }), { mode: 0o600 })
  const process = child(['mcp', '--host-file', hostFile], { MESH_SOCKET: n.socket, AGENT_MESH_HOST_FILE: hostFile })
  t.after(() => process.p.kill())
  let buffer = ''
  const responses = new Map()
  process.p.stdout.on('data', (b) => {
    buffer += b
    for (;;) {
      const i = buffer.indexOf('\n')
      if (i < 0) break
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      const r = JSON.parse(line)
      responses.set(r.id, r)
    }
  })
  const send = (method, id, params = {}) =>
    process.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n')
  send('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  assert.equal((await until(() => responses.get(1))).result.protocolVersion, '2025-06-18')
  send('notifications/initialized')
  send('tools/list', 2)
  const names = (await until(() => responses.get(2))).result.tools.map((x) => x.name)
  assert.equal(names.length, 22)
  assert.ok(names.includes('agent_mesh_dispatch_policy'))
  assert.ok(!names.includes('agent_mesh_request_input'))
  send('tools/call', 3, { name: 'agent_mesh_task_send', arguments: { to: 'test/two', text: 'work', waitMs: 0 } })
  let called = (await until(() => responses.get(3))).result.structuredContent
  if (called.disposition === 'pending') {
    send('tools/call', 5, { name: 'agent_mesh_task_wait', arguments: { ref: called.delegationRef, timeoutMs: 15000 } })
    called = (await until(() => responses.get(5), 16000)).result.structuredContent
  }
  assert.equal(called.disposition, 'completed')
  send('tools/call', 4, { name: 'agent_mesh_task_send', arguments: { to: 'test/two', text: 'work', owner: 'forged' } })
  assert.equal((await until(() => responses.get(4))).result.isError, true)
  process.p.stdin.end()
  assert.equal((await process.done).code, 0)
  const denied = await child(['mcp', '--admin-file', adminFile(n), '--socket', n.socket]).done
  assert.notEqual(denied.code, 0)
})
test('IPC rejects agent and bridge roles; host cannot assert operator identity', async (t) => {
  const n = await node(t, {
    agents: { one: { plugin: 'fake', cwd: process.cwd(), connector: 'one' } },
  })
  await assert.rejects(
    connect(n.socket, { role: 'agent', token: 'synthetic' }),
    (error) => error.code === -32050 && /Authentication required/.test(error.message),
  )
  await assert.rejects(
    connect(n.socket, { role: 'bridge', id: 'one', token: TOKEN }),
    (error) => error.code === -32050 && /Authentication required/.test(error.message),
  )
  const peer = await connect(n.socket, { role: 'host', id: 'one', token: TOKEN })
  t.after(() => peer.close())
  await assert.rejects(peer.request('command', { method: 'doctor' }), (error) => error.code === -32004 && /Host must use host.command/.test(error.message))
  await assert.rejects(peer.request('host.command', { agentId: 'one', method: 'doctor' }), (error) => /Operator/.test(error.message))
})

test('帮助里写的选项都能解析，宿主插件的选项只在自己的命令里有效', async () => {
  const lines = (await helpFor([])).split('\n').filter((line) => line.startsWith('agent-mesh '))
  assert.ok(lines.length > 50)
  for (const line of lines) {
    const group = line.split(' ')[1]
    const own = pluginCli(group)?.options
    // shell exec 的 --env 可以重复，由 shell 命令自己取出。
    for (const option of new Set(line.match(/--[a-z][a-z-]*/g)?.filter((name) => name !== '--env')))
      assert.ok(Object.hasOwn(parse([group, option, 'x'], own).flags, option.slice(2)), line)
  }
  const { options } = pluginCli('t3')
  for (const name of [...options.switches, ...options.values]) assert.throws(() => parse(['task', 'list', `--${name}`, 'x']), /Unknown option/)
  assert.equal(pluginCli('unknown'), undefined)
})

test('凭据参数可以写在子命令之后', () => {
  const parsed = parse(['shell', 'exec', 'laptop', '--host-file', '/path/to/host.json'])
  assert.equal(parsed.flags['host-file'], '/path/to/host.json')
  assert.deepEqual(parsed.positionals, ['shell', 'exec', 'laptop'])
})
