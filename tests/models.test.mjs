import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { FixtureDriver, link, node, operator, rpc } from './helpers.mjs'

const exec = promisify(execFile)

test('model discovery is live across authenticated nodes and creates no tasks', async (t) => {
  let calls = 0
  const d = new FixtureDriver()
  d.models = async () => ({ models: [{ id: `model-${++calls}`, name: 'Configured', default: true }] })
  const a = await node(t, { config: { nodeId: 'source', alias: 'source' } }),
    b = await node(t, { drivers: new Map([['one', d]]), config: { nodeId: 'target', alias: 'target' } })
  link(a, 'target', b)
  const query = () => a.host.command(operator, 'models.list', { to: 'target/one' })
  const res1 = await query()
  const res2 = await query()
  const first = res1.models[0].id
  const second = res2.models[0].id
  assert.notEqual(first, second)
  assert.match(first, /^model-\d+$/)
  assert.match(second, /^model-\d+$/)
  for (const res of [res1, res2]) {
    assert.equal(res.source, 'live-host')
    assert.equal(typeof res.durationMs, 'number')
    assert.ok(res.durationMs >= 0)
    assert.equal(typeof res.fetchedAt, 'string')
    assert.ok(!Number.isNaN(Date.parse(res.fetchedAt)))
  }
  assert.equal(a.store.all('delegations').length, 0)
  assert.equal(b.store.db.prepare('select count(*) n from tasks').get().n, 0)

  assert.equal((await a.host.command({ id: 'member', agentId: 'one' }, 'models.list', { to: 'target/one' })).source, 'live-host')
  assert.equal((await rpc(b, 'one', 'mesh.models.list', {}, 'wrong')).status, 401)
  d.models = async () => {
    throw new Error('host failed')
  }
  await assert.rejects(query(), /Internal error/)
})

test('unknown host catalog is unsupported rather than an empty success', async (t) => {
  const n = await node(t)
  await assert.rejects(n.host.command(operator, 'models.list', { to: 'test/one' }), (e) => e.reason === 'UNSUPPORTED')
})

test('CLI exposes the same configured model catalog', async (t) => {
  const d = new FixtureDriver()
  d.models = async () => ({ models: [{ provider: 'p', id: 'm', name: 'Model' }] })
  const n = await node(t, { drivers: new Map([['one', d]]) })
  const { stdout } = await exec(process.execPath, [
    'bin/agent-mesh.mjs',
    'models',
    'list',
    '--to',
    'test/one',
    '--socket',
    n.socket,
    '--admin-file',
    join(n.config.stateDir, 'operator.json'),
    '--json',
  ])
  const parsed = JSON.parse(stdout)
  assert.deepEqual(parsed.models, [{ provider: 'p', id: 'm', name: 'Model' }])
  assert.equal(parsed.source, 'live-host')
  assert.equal(typeof parsed.durationMs, 'number')
  assert.ok(parsed.durationMs >= 0)
  assert.equal(typeof parsed.fetchedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(parsed.fetchedAt)))
})
