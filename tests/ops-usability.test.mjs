import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { buildInfo } from '@agent-mesh/infra/paths'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import { shellCommand } from '../apps/cli/lib/shell.js'
import { AgentDirectory } from '../packages/collab/delegation/lib/directory.js'
import { node, operator } from './helpers.mjs'

for (const [args, expected] of [
  [['bash', '-lc', 'a; b'], "bash -lc 'a; b'"],
  [['echo', '*'], "echo '*'"],
  [['printf', '%s\\n', "it's"], "printf '%s\\n' 'it'\\''s'"],
  [['ls', '-la', '/tmp'], 'ls -la /tmp'],
  [['echo', ''], "echo ''"],
  [['echo', 'a\nb'], "echo 'a\nb'"],
  [['cd /x && ls'], 'cd /x && ls'],
  [['echo', '--help'], 'echo --help'],
])
  test(`shell argument quoting ${JSON.stringify(args)}`, () => assert.equal(shellCommand(args), expected))
for (const args of [
  ['shell', 'push', '--help'],
  ['shell', 'exec', '--help'],
  ['task', '--help'],
  ['--help', 'shell', 'exec'],
]) {
  test(`help without credentials ${args.join(' ')}`, () => {
    const output = execFileSync(process.execPath, ['bin/agent-mesh.mjs', ...args], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_MESH_HOST_FILE: '/nonexistent' },
    })
    assert.match(output, new RegExp(`agent-mesh ${args.includes('shell') ? 'shell' : 'task'}`))
    if (args.includes('exec')) assert.match(output, /POSIX/)
  })
}
test('local directory and session info expose daemon build identity', async (t) => {
  const mesh = await node(t)
  const local = await mesh.ctx.meshDirectory.local('one')
  assert.equal(local.mesh.version, PRODUCT_VERSION)
  assert.equal(local.mesh.commit, buildInfo().commit)
  const session = await mesh.host.command(operator, 'session.info', {})
  assert.deepEqual(session.daemon, { version: PRODUCT_VERSION, ...buildInfo() })
})
test('CLI keeps --help and --env after separator as remote arguments', async (t) => {
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { main } = await import('../apps/cli/lib/index.js')
  const mesh = await node(t)
  const admin = join(mesh.test.directory, 'ops-admin.json')
  writeFileSync(admin, JSON.stringify({ token: mesh.adminToken, socket: mesh.socket }), { mode: 0o600 })
  const original = mesh.host.command
  const seen = []
  mesh.host.command = async (scope, method, args) => {
    if (method !== 'shell.exec') return original(scope, method, args)
    seen.push(args)
    return { exitCode: 0, stdout: 'synthetic', stderr: '' }
  }
  const log = console.log
  console.log = () => {}
  try {
    assert.equal(await main(['shell', 'exec', 'synthetic', '--admin-file', admin, '--', 'echo', '--help']), 0)
    assert.equal(await main(['shell', 'exec', 'synthetic', '--admin-file', admin, '--', 'echo', '--env', 'A=B']), 0)
  } finally {
    console.log = log
  }
  assert.equal(seen[0].command, 'echo --help')
  assert.equal(seen[1].command, 'echo --env A=B')
})
test('directory preserves remote build on disconnection/staleness and accepts legacy nodes', async () => {
  let fail = false
  const response = {
    plugin: 'fixture',
    capabilities: {},
    agentRef: { nodeId: 'remote', agentId: 'one' },
    mesh: { nodeId: 'remote', alias: 'r', version: 'synthetic', commit: null },
    online: true,
    status: 'ready',
  }
  const config = { nodeId: 'local', alias: 'local', agents: {}, peers: { remote: { alias: 'r', baseUrl: 'https://synthetic.invalid' } } }
  const directory = new AgentDirectory({
    config,
    node: new NodeInfo(config),
    drivers: new Map(),
    peer: {
      rpc: async () => {
        if (fail) throw Error('synthetic disconnected')
        return { mesh: response.mesh, agents: [response] }
      },
    },
  })
  try {
    await directory.observe('remote')
    assert.equal(directory.cache.get('remote').mesh.version, 'synthetic')
    fail = true
    await directory.observe('remote')
    assert.equal(directory.cache.get('remote').mesh.commit, null)
    assert.equal(directory.cache.get('remote').mesh.version, 'synthetic')
    directory.cache.get('remote').checkedAt = '2000-01-01T00:00:00Z'
    assert.equal((await directory.list({ operator: true })).agents[0].mesh.version, 'synthetic')
    await Promise.all(directory.pending.values())
    fail = false
    delete response.mesh.version
    delete response.mesh.commit
    await directory.observe('remote')
    assert.equal(Object.hasOwn(directory.cache.get('remote').mesh, 'version'), false)
    assert.equal(Object.hasOwn(directory.cache.get('remote').mesh, 'commit'), false)
  } finally {
    await directory.close()
  }
})

test('whoami prints daemon identity from IPC', async (t) => {
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { main } = await import('../apps/cli/lib/index.js')
  const mesh = await node(t)
  const admin = join(mesh.test.directory, 'whoami-admin.json')
  writeFileSync(admin, JSON.stringify({ token: mesh.adminToken, socket: mesh.socket }), { mode: 0o600 })
  const original = mesh.host.command
  mesh.host.command = async (scope, method, args) =>
    method === 'session.info'
      ? { ...(await original(scope, method, args)), daemon: { version: 'synthetic-daemon', commit: 'synthetic-commit', dirty: false } }
      : original(scope, method, args)
  const output = [],
    log = console.log
  console.log = (value) => output.push(value)
  try {
    assert.equal(await main(['whoami', '--admin-file', admin]), 0)
  } finally {
    console.log = log
  }
  assert.deepEqual(JSON.parse(output[0]).daemon, { version: 'synthetic-daemon', commit: 'synthetic-commit', dirty: false })
})
