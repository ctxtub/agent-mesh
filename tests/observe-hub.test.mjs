// provenance: synthetic nodes and records.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { definePlugin } from '@agent-mesh/host'
import { sectionTable } from '@agent-mesh/host/registry'
import { replicaChanges } from '@agent-mesh/host/replica-changes'
import { ReplicaHub } from '@agent-mesh/host/replica-hub'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { RETENTION_MS } from '@agent-mesh/store/retention'
import { sweepTasks } from '../packages/collab/tasks/lib/io/retention.js'
import { ShellAuditLog, ShellSessionFiles } from '../packages/device/shell/lib/io/files.js'
import { link, node, operator, tmpRoot, until } from './helpers.mjs'

/** 建连前的占位地址，link() 之后换成对方的真实地址。 */
const PENDING = 'http://127.0.0.1:9'
const peer = (alias, baseUrl = PENDING) => ({ alias, baseUrl, secretEnv: 'TEST_TOKEN' })
const secondaryOf = (t, nodeId, alias) => node(t, { config: { nodeId, alias, topology: { primary: 'hub' }, peers: { 'hub-node': peer('hub') } } })
const primaryOf = (t, peers) => node(t, { config: { nodeId: 'hub-node', alias: 'hub', topology: { primary: 'hub' }, peers } })
const observe = async (mesh, args) => (await mesh.host.observation.query({}, args)).meshes[0]

test('primary replicates records, preserves query filters and routes details live', async (t) => {
  const remote = await secondaryOf(t, 'remote-node', 'remote')
  const hub = await primaryOf(t, { 'remote-node': peer('remote') })
  const { rpc } = hub.host.peer
  const polls = []
  t.mock.method(hub.host.peer, 'rpc', function (...args) {
    if (args[1] === 'mesh.replica.changes') polls.push([args[2].waitMs, args[5]])
    return rpc.apply(this, args)
  })
  link(hub, 'remote', remote)
  const { store } = remote
  // 用当前时间：过期记录会被远端自己的留存清理先删掉。
  const now = Date.now()
  const timestamp = new Date(now).toISOString()
  for (let i = 0; i < 3; i++)
    store.createTask({
      agent: 'one',
      owner: 'peer',
      binding: `b${i}`,
      task: {
        id: `task-${i}`,
        contextId: `c${i}`,
        history: [{ role: 'user', parts: [{ text: 'synthetic' }] }],
        status: { state: S.COMPLETED, timestamp },
      },
    })
  store.put('delegations', 'delegated', {
    id: 'delegated',
    created: now,
    phase: 'settled',
    target: { nodeId: 'remote-node', alias: 'remote', agentId: 'one' },
    task: {
      id: 'delegated-task',
      history: [{ role: 'user', parts: [{ text: 'synthetic' }] }],
      status: { state: 'completed', timestamp },
    },
  })
  store.put('dispatch', 'd', { id: 'd', at: 100, task: 'synthetic' })
  const dispatched = async () => (await observe(hub, { mesh: 'remote', section: 'dispatch' })).result.items.length
  await until(dispatched)
  for (const [kind, total] of [
    ['received', 3],
    ['delegated', 1],
  ])
    assert.equal((await observe(hub, { mesh: 'remote', section: 'tasks', kind })).result.items.length, total)
  const combinations = [
    {},
    { q: 'synthetic' },
    { since: 1 },
    { targetNode: 'remote' },
    { targetAgent: 'one' },
    { offset: 1, limit: 1 },
    { bucket: 'failed' },
    { bucket: 'failed', q: 'synthetic', since: 1, targetNode: 'remote', targetAgent: 'one', offset: 1 },
  ]
  for (const kind of ['received', 'delegated'])
    for (const filters of combinations) {
      const args = { mesh: 'remote', section: 'tasks', kind, ...filters }
      const actual = await observe(hub, args)
      assert.equal(actual.ok, true)
      assert.deepEqual(actual.result, await remote.host.observation.local('tasks', args))
      assert.equal(actual.sync.online, true)
    }
  assert.deepEqual((await observe(hub, { mesh: 'remote', section: 'dispatch' })).result, await remote.host.observation.local('dispatch', {}))
  assert.equal((await observe(hub, { mesh: 'remote', section: 'task', taskId: 'task-0' })).sync, undefined)
  store.db.prepare('UPDATE tasks SET updated=0 WHERE id=?').run('task-1')
  assert.equal(sweepTasks(store, { now: RETENTION_MS + 1, limit: 500 }).tasks, 1)
  store.del('dispatch', 'd')
  await until(async () => !(await dispatched()))
  const left = (await observe(hub, { mesh: 'remote', section: 'tasks', kind: 'received' })).result.items
  assert.deepEqual(left.map(({ id }) => id).sort(), ['task-0', 'task-2'])
  // 追平后转入长轮询，请求超时要比等待时间多留 15 秒。
  await until(() => polls.some(([waitMs]) => waitMs === 20000))
  for (const [waitMs, timeoutMs] of polls) assert.equal(timeoutMs, waitMs + 15000)
})

test('远程执行和技能变更从副本回答：内容与对端一致，断线后照样能看', async (t) => {
  const remote = await secondaryOf(t, 'remote-node', 'remote')
  const hub = await primaryOf(t, { 'remote-node': peer('remote') })
  link(hub, 'remote', remote)
  const { stateDir } = remote.config
  const audit = new ShellAuditLog({ stateDir })
  for (const n of [1, 2, 3])
    audit.append({ event: 'exec-requested', direction: 'in', sessionId: `shl-000${n}`, from: 'hub-node/@operator', command: `echo ${n}` })
  new ShellSessionFiles({ stateDir }).write({
    sessionId: 'shl-live0001',
    status: 'awaiting',
    from: 'hub-node/@operator',
    unixUser: 'synthetic',
    mode: 'pty',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  })
  for (const title of ['第一版', '第二版']) remote.store.audit('skill_audit', 'node:skl_a', 'overwrite', { title })
  const shell = { mesh: 'remote', section: 'shell', limit: 300 }
  const skills = { mesh: 'remote', section: 'audit', domain: 'skill' }
  // 对端读本机的记录时先把新的记下来，变更随即送到主节点。
  const expected = await remote.host.observation.local('shell', { limit: 300 })
  assert.deepEqual(
    expected.audit.map(({ command }) => command),
    ['echo 1', 'echo 2', 'echo 3'],
  )
  assert.equal(expected.sessions.length, 1)
  await until(async () => (await observe(hub, shell)).result.audit.length === 3 && (await observe(hub, skills)).result.items.length === 2)
  assert.deepEqual((await observe(hub, shell)).result, expected)
  for (const params of [{}, { limit: 1 }, { ref: 'node:skl_a' }, { before: 2 }])
    assert.deepEqual((await observe(hub, { ...skills, ...params })).result, await remote.host.observation.local('audit', { domain: 'skill', ...params }))

  await remote.close()
  const offline = await until(async () => {
    const answer = await observe(hub, shell)
    return answer.sync.online === false && answer
  })
  assert.deepEqual(offline.result, expected)
  assert.ok(offline.sync.at)
  assert.equal((await observe(hub, skills)).result.items.length, 2)
})

const REMOTE = { nodeId: 'remote-node', alias: 'remote' }
const SECTIONS = sectionTable([
  definePlugin({
    name: 'fixture',
    observe: {
      dispatch: { ownership: 'owned', replica: 'store', readStore: () => {} },
      info: { ownership: 'owned', replica: { intervalMs: 60000 }, read: () => {} },
    },
    apply() {},
  }),
])

/** 对端存储：写入时记下批次标识，与守护启动时的做法一致。 */
function remoteStore(t, epoch) {
  const store = new Store(':memory:')
  store.put('system', 'replica-epoch', epoch)
  t.after(() => store.close())
  return store
}

/** 单独运行一个 ReplicaHub；remote.store 可换，remote.down 让同步请求失败。 */
function startHub(t, remote, { stateDir = tmpRoot(), nodes = [REMOTE] } = {}) {
  const stop = new AbortController()
  const calls = []
  let snapshots = 0
  const hub = new ReplicaHub({
    stateDir,
    nodes,
    sections: SECTIONS,
    signal: stop.signal,
    rpc: async (_key, _method, params, timeoutMs) => {
      calls.push({ at: Date.now(), params, timeoutMs })
      if (remote.down) throw new Error('synthetic original failure')
      return replicaChanges(remote.store, params, stop.signal)
    },
    observe: async () => ({ snapshot: ++snapshots }),
    readLocal: async () => ({}),
    readStore: (_section, _params, { store }) => store.all('dispatch').map(({ id }) => id),
  })
  hub.start()
  let closing
  const close = () => {
    stop.abort()
    closing ??= hub.close()
    return closing
  }
  t.after(close)
  return {
    calls,
    close,
    hub,
    stateDir,
    dispatch: () => hub.read(REMOTE, 'dispatch', {}),
    info: (cachedOnly) => hub.read(REMOTE, 'info', {}, cachedOnly),
  }
}

test('replica survives RPC failures, resumes its cursor and starts over when the remote epoch changes', async (t) => {
  const remote = { store: remoteStore(t, 'first-epoch'), down: true }
  const { calls, dispatch } = startHub(t, remote)
  const failed = await until(async () => {
    const { sync } = await dispatch()
    return sync.error && sync
  })
  assert.equal(failed.online, false)
  assert.equal(failed.error, 'synthetic original failure')
  remote.down = false
  await until(async () => (await dispatch()).sync.online)
  assert.ok(calls[1].at - calls[0].at >= 990)
  assert.equal(calls[0].timeoutMs, 15000)
  await until(() => calls.at(-1).params.waitMs === 20000)
  assert.equal(calls.at(-1).timeoutMs, 35000)

  remote.store.put('dispatch', 'old', { id: 'old' })
  await until(async () => (await dispatch()).result.includes('old'))
  await until(() => calls.at(-1).params.after === remote.store.changeSeq())
  assert.equal(calls.at(-1).params.epoch, 'first-epoch')

  // 对端换成另一份数据库（例如从备份恢复）：副本清空后重拉。
  const previous = remote.store
  remote.store = remoteStore(t, 'second-epoch')
  remote.store.put('dispatch', 'restored', { id: 'restored' })
  previous.put('dispatch', 'wake', { id: 'wake' })
  await until(async () => (await dispatch()).result.includes('restored'))
  assert.deepEqual((await dispatch()).result, ['restored'])
})

test('replica restart keeps cursor and timestamp, removes unconfigured peers and caches snapshots', async (t) => {
  const remote = { store: remoteStore(t, 'epoch'), down: false }
  remote.store.put('dispatch', 'a', { id: 'a' })
  const first = startHub(t, remote)
  await until(async () => (await first.dispatch()).sync.online)
  const { result, sync } = await first.info()
  assert.deepEqual(sync, { online: true }, '在线时不带同步时间，内容没变时两次查询完全相同')
  assert.equal((await first.info()).result, result)

  // 断线：长轮询被新写入唤醒，下一次请求失败；快照沿用并标明离线。
  remote.down = true
  remote.store.put('dispatch', 'b', { id: 'b' })
  await until(async () => !(await first.dispatch()).sync.online)
  const offline = await first.info()
  assert.equal(offline.sync.online, false)
  assert.ok(offline.sync.at)
  assert.equal(offline.result, result)
  await assert.rejects(first.hub.snapshotOf('remote-node', 'info'), /Replica offline/)
  // 恢复后断线期间的快照作废；新写入让重连后的长轮询立即返回。
  const recovering = Date.now()
  remote.down = false
  remote.store.put('dispatch', 'c', { id: 'c' })
  await until(async () => (await first.dispatch()).sync.online)
  assert.ok((await first.info()).result.snapshot > result.snapshot)
  await until(() => first.calls.at(-1).params.waitMs === 20000)
  await first.close()
  const closed = Date.now()

  remote.down = true
  const second = startHub(t, remote, { stateDir: first.stateDir })
  const restored = await second.dispatch()
  assert.deepEqual(restored.result.sort(), ['a', 'b', 'c'])
  assert.equal(restored.sync.online, false)
  const at = Date.parse(restored.sync.at)
  assert.ok(at >= recovering && at <= closed, '重启后标的是停机前最后一次同步的时间')
  assert.equal(second.calls[0].params.after, remote.store.changeSeq())
  await assert.rejects(second.info(true), /Snapshot unavailable/)
  await second.close()

  const file = join(first.stateDir, 'replicas', 'remote-node.sqlite')
  assert.equal(existsSync(file), true)
  startHub(t, remote, { stateDir: first.stateDir, nodes: [] })
  assert.equal(existsSync(file), false)
})

test('同步内容的版本不同的副本在启动时删掉，从头同步', async (t) => {
  const remote = { store: remoteStore(t, 'epoch'), down: false }
  remote.store.put('dispatch', 'a', { id: 'a' })
  const first = startHub(t, remote)
  await until(async () => (await first.dispatch()).result.includes('a'))
  await first.close()
  const path = join(first.stateDir, 'replicas', 'remote-node.sqlite')
  const old = new Store(path)
  old.put('dispatch', 'stale', { id: 'stale' })
  old.del('system', 'replica-format')
  old.close()
  const second = startHub(t, remote, { stateDir: first.stateDir })
  await until(async () => (await second.dispatch()).result.includes('a'))
  assert.equal(second.calls[0].params.after, 0)
  assert.deepEqual((await second.dispatch()).result, ['a'])
})

test('secondary asks the primary for other nodes and falls back to them directly', async (t) => {
  const remote = await secondaryOf(t, 'remote-node', 'remote')
  const client = await secondaryOf(t, 'client-node', 'client')
  const hub = await primaryOf(t, { 'remote-node': peer('remote'), 'client-node': peer('client') })
  link(hub, 'remote', remote)
  link(client, 'hub', hub)
  link(hub, 'client', client)
  link(client, 'remote', remote)
  const all = (await client.host.observation.query({}, { mesh: 'all', section: 'tasks', kind: 'received' })).meshes
  assert.deepEqual(all.map((m) => m.nodeId).sort(), ['client-node', 'hub-node', 'remote-node'])
  assert.deepEqual(
    all.filter((m) => m.local).map((m) => m.nodeId),
    ['client-node'],
  )
  const { rpc } = client.host.peer
  t.mock.method(client.host.peer, 'rpc', function (...args) {
    return args[1] === 'mesh.console.query' ? Promise.reject(new Error('synthetic hub unavailable')) : rpc.apply(this, args)
  })
  const fallback = await observe(client, { mesh: 'remote', section: 'dispatch' })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.sync, undefined)
  const serve = (owner, section) => hub.host.nodeRpc(owner, 'mesh.console.query', { mesh: 'local', section })
  await assert.rejects(serve('unknown', 'tasks'), /Authentication required/)
  await assert.rejects(serve('client-node', 'events'), /Unsupported replica section/)
})

test('topology starts replication only on primary and routes observations without relay RPCs', async (t) => {
  const secondary = await node(t, {
    config: {
      nodeId: 'edge-node',
      alias: 'edge',
      topology: { primary: 'central' },
      peers: { 'central-node': { alias: 'central', baseUrl: 'http://127.0.0.1:9', secretEnv: 'TEST_TOKEN' } },
    },
  })
  const other = await node(t, {
    config: {
      nodeId: 'other-node',
      alias: 'other',
      topology: { primary: 'central' },
      peers: { 'central-node': { alias: 'central', baseUrl: 'http://127.0.0.1:9', secretEnv: 'TEST_TOKEN' } },
    },
  })
  const standalone = await node(t, {
    config: {
      nodeId: 'standalone-node',
      alias: 'standalone',
      peers: { 'central-node': { alias: 'central', inboundSecretEnv: 'TEST_TOKEN' } },
    },
  })
  const primary = await node(t, {
    config: {
      nodeId: 'central-node',
      alias: 'central',
      topology: { primary: 'central' },
      peers: {
        'edge-node': { alias: 'edge', baseUrl: secondary.http.url, secretEnv: 'TEST_TOKEN', inboundSecretEnv: 'TEST_TOKEN' },
        'other-node': { alias: 'other', baseUrl: other.http.url, secretEnv: 'TEST_TOKEN' },
        'inbound-node': { alias: 'inbound', inboundSecretEnv: 'BRIDGE_TOKEN' },
      },
    },
  })
  link(secondary, 'central', primary)
  link(other, 'central', primary)
  // 从节点可以直接连第三个节点，查详情和主节点不可用时用。
  secondary.config.peers['other-node'] = { ...primary.config.peers['other-node'] }

  const replicas = (mesh, file = '') => existsSync(join(mesh.config.stateDir, 'replicas', file))
  assert.deepEqual(
    ['edge-node', 'other-node', 'inbound-node'].map((key) => replicas(primary, `${key}.sqlite`)),
    [true, true, false],
  )
  assert.equal(replicas(secondary), false)
  assert.equal(replicas(standalone), false)
  for (const [n, proxy] of [
    [primary, false],
    [secondary, true],
    [standalone, false],
  ])
    assert.equal(n.ctx.meshSkills.isProxy, proxy)

  const observed = (n) => {
    const calls = []
    const original = n.host.peer.rpc.bind(n.host.peer)
    t.mock.method(n.host.peer, 'rpc', (...args) => {
      if (['mesh.node.observe', 'mesh.console.query', 'mesh.skill.read'].includes(args[1])) {
        calls.push([args[0], args[1], args[2].section ?? args[2].op, args[2].installationsOnly, args[5]])
      }
      return original(...args)
    })
    return () => calls.splice(0)
  }
  // 技能巡检每个周期只跑一次；先跑完首轮，后面的请求记录里就只有查询本身。
  await secondary.ctx.meshSkills.tick()
  await secondary.ctx.meshSkills.distributeAll()
  const primaryCalls = observed(primary)
  const secondaryCalls = observed(secondary)
  const standaloneCalls = observed(standalone)
  const query = async (n, mesh, section, params = {}) => (await n.host.observation.query({}, { mesh, section, ...params })).meshes

  // 主节点还没有这个节点的快照时，转来的查询不会临时去拉。
  const cold = (await query(secondary, 'other', 'models'))[0]
  assert.equal(cold.ok, false)
  assert.match(cold.error, /Snapshot unavailable/)
  assert.deepEqual(primaryCalls(), [])
  assert.deepEqual(secondaryCalls(), [['central-node', 'mesh.console.query', 'models', undefined, 10000]])

  primary.config.skills = { targets: { one: join(primary.config.stateDir, 'installed') } }
  secondary.config.skills = { targets: { one: join(secondary.config.stateDir, 'installed') } }
  const skill = await primary.host.command(operator, 'skill.update', { name: 'shared-demo', text: '# Shared' })
  await secondary.ctx.meshSkills.distributeAll()
  assert.equal((await secondary.ctx.meshSkills.installations())[0].name, 'shared-demo')
  secondaryCalls()

  // 从节点装好技能后主节点才能连上它们，首轮快照因此已含安装结果。
  link(primary, 'edge', secondary)
  link(primary, 'other', other)
  for (const n of [secondary, other]) assert.ok((await n.host.nodeRpc('central-node', 'mesh.replica.changes', {})).epoch)
  await assert.rejects(standalone.host.nodeRpc('central-node', 'mesh.replica.changes', {}), { code: -32004 })
  await assert.rejects(primary.host.nodeRpc('edge-node', 'mesh.replica.changes', {}), { code: -32004 })
  for (const n of [secondary, standalone])
    await assert.rejects(n.host.nodeRpc('central-node', 'mesh.console.query', { mesh: 'local', section: 'info' }), /Unsupported replica section/)

  // serveQuery 只读缓存：等首轮快照全部取回，后面的请求记录里就没有主节点的定时拉取。
  for (const mesh of ['edge', 'other'])
    for (const section of ['info', 'channels', 'models', 'skills', 'mcps', 'settings'])
      await until(async () => (await primary.host.observation.serveQuery('central-node', { mesh, section })).meshes[0].ok)
  assert.ok(primaryCalls().some((call) => call[0] === 'edge-node' && call[2] === 'skills' && call[3] === true))
  assert.deepEqual(secondaryCalls(), [])

  const installedOn = (mesh) => [...new Set(mesh.result.items[0].distributions.map((d) => d.targetNodeId))]
  assert.deepEqual(installedOn((await query(primary, 'edge', 'skills'))[0]), ['edge-node'])
  assert.deepEqual(installedOn((await query(secondary, 'local', 'skills'))[0]), ['edge-node'])
  assert.deepEqual(secondaryCalls(), [['central-node', 'mesh.skill.read', 'list', undefined, undefined]])
  assert.deepEqual(installedOn((await query(secondary, 'central', 'skills'))[0]), ['central-node'])
  assert.deepEqual(secondaryCalls(), [['central-node', 'mesh.console.query', 'skills', undefined, 10000]])
  const file = (await query(secondary, 'other', 'skills', { ref: skill.ref, file: 'SKILL.md' }))[0]
  assert.equal(file.ok, true, file.error)
  assert.match(JSON.stringify(file.result), /# Shared/)
  assert.deepEqual(secondaryCalls(), [['central-node', 'mesh.node.observe', 'skills', undefined, undefined]])

  const listed = { tasks: { kind: 'received' }, dispatch: {}, shell: {}, audit: { domain: 'skill' }, info: {}, channels: {}, models: {} }
  for (const [section, params] of Object.entries(listed)) {
    const local = (await query(secondary, 'local', section, params))[0]
    assert.equal(local.ok, true, local.error)
    assert.deepEqual(secondaryCalls(), [])
    const remote = (await query(secondary, 'other', section, params))[0]
    assert.equal(remote.ok, true, remote.error)
    assert.equal(remote.sync.online, true)
    assert.deepEqual(secondaryCalls(), [['central-node', 'mesh.console.query', section, undefined, 10000]])
    assert.deepEqual(primaryCalls(), [])
  }
  const ownedDetails = {
    task: { taskId: 'synthetic-missing' },
    events: { taskId: 'synthetic-missing' },
    transcript: { taskId: 'synthetic-missing' },
  }
  for (const [section, params] of Object.entries(ownedDetails)) {
    await query(secondary, 'other', section, params)
    assert.deepEqual(secondaryCalls(), [['other-node', 'mesh.node.observe', section, undefined, undefined]])
    assert.deepEqual(primaryCalls(), [])
  }

  link(standalone, 'edge', secondary)
  const live = (await query(standalone, 'edge', 'info'))[0]
  assert.equal(live.ok, true)
  assert.equal(live.sync, undefined)
  assert.deepEqual(standaloneCalls(), [['edge-node', 'mesh.node.observe', 'info', undefined, undefined]])
  assert.deepEqual(secondaryCalls(), [])

  const rpc = secondary.host.peer.rpc.bind(secondary.host.peer)
  const attempted = []
  t.mock.method(secondary.host.peer, 'rpc', (...args) => {
    if (args[1] === 'mesh.console.query' || args[1] === 'mesh.node.observe' || args[1] === 'mesh.skill.read') {
      attempted.push([args[0], args[1], args[2].section, args[2].installationsOnly, args[5]])
      if (args[0] === 'central-node') return Promise.reject(new Error('synthetic primary unavailable'))
    }
    return rpc(...args)
  })
  assert.equal((await query(secondary, 'local', 'info'))[0].ok, true)
  assert.deepEqual(attempted.splice(0), [])
  const fallback = (await query(secondary, 'other', 'info'))[0]
  assert.equal(fallback.ok, true)
  assert.equal(fallback.sync, undefined)
  assert.deepEqual(attempted.splice(0), [
    ['central-node', 'mesh.console.query', 'info', undefined, 10000],
    ['other-node', 'mesh.node.observe', 'info', undefined, undefined],
  ])
  assert.equal((await query(secondary, 'other', 'skills'))[0].ok, false)
  assert.deepEqual(attempted.splice(0), [
    ['central-node', 'mesh.console.query', 'skills', undefined, 10000],
    ['central-node', 'mesh.node.observe', 'skills', undefined, undefined],
    ['other-node', 'mesh.node.observe', 'skills', true, undefined],
  ])
  assert.equal((await query(secondary, 'local', 'skills'))[0].ok, false)
  assert.deepEqual(attempted.splice(0), [['central-node', 'mesh.skill.read', undefined, undefined, undefined]])
})

test('primary reports a standalone peer offline with the replica authorization error', async (t) => {
  const standalone = await node(t, {
    config: {
      nodeId: 'standalone-node',
      alias: 'standalone',
      peers: { 'central-node': { alias: 'central', inboundSecretEnv: 'TEST_TOKEN' } },
    },
  })
  const primary = await node(t, {
    config: {
      nodeId: 'central-node',
      alias: 'central',
      topology: { primary: 'central' },
      peers: { 'standalone-node': { alias: 'standalone', baseUrl: standalone.http.url, secretEnv: 'TEST_TOKEN' } },
    },
  })
  const message = 'Replica changes are only available to the primary'
  await assert.rejects(primary.host.peer.rpc('standalone-node', 'mesh.replica.changes', {}), { code: -32004, message })
  const peer = await until(async () => {
    const { meshes } = await primary.host.observation.query({}, { mesh: 'all', section: 'tasks', kind: 'received' })
    const found = meshes.find((mesh) => mesh.nodeId === 'standalone-node')
    return found.sync.error && found
  })
  assert.equal(peer.ok, true)
  assert.equal(peer.sync.online, false)
  assert.equal(peer.sync.error, message)
})

test('secondary starts its local read alongside its single primary query', async (t) => {
  const n = await node(t)
  n.config.peers.primary = { alias: 'primary', baseUrl: 'http://127.0.0.1:9' }
  n.config.topology = { role: 'secondary', primary: 'primary' }

  // Each side releases the other only after it has received its own call.
  const localStarted = Promise.withResolvers()
  const remoteStarted = Promise.withResolvers()
  const local = t.mock.method(n.host.observation, 'local', async () => {
    localStarted.resolve()
    await remoteStarted.promise
    await delay(100)
    return { source: 'local' }
  })
  const original = n.host.peer.rpc.bind(n.host.peer)
  const calls = []
  t.mock.method(n.host.peer, 'rpc', async (...args) => {
    if (args[1] !== 'mesh.console.query') return original(...args)
    calls.push(args)
    remoteStarted.resolve()
    await localStarted.promise
    await delay(150)
    return {
      meshes: [
        { nodeId: 'primary', alias: 'primary', local: true, ok: true, result: { source: 'primary' } },
        { nodeId: n.config.nodeId, alias: n.config.alias, ok: true, result: { source: 'duplicate' } },
      ],
    }
  })
  const result = await Promise.race([n.host.observation.query({}, { mesh: 'all', section: 'info' }), delay(1000, 'serialized', { ref: false })])
  // 双方都要等对方开始才放行：串行实现会互等到超时，这里即为并行的证明（不用墙钟断言，负载下不稳定）。
  assert.notEqual(result, 'serialized')
  assert.deepEqual(
    result.meshes.map((m) => [m.local, m.result.source]),
    [
      [true, 'local'],
      [undefined, 'primary'],
    ],
  )
  assert.equal(local.mock.callCount(), 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][2], { mesh: 'all', section: 'info' })
  assert.equal(calls[0][5], 10000)
})
