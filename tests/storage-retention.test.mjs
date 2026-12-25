// 持久化资产的登记，以及按登记规则执行的过期清理。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { pluginTree } from '@agent-mesh/base'
import { storageEntries, storageTable } from '@agent-mesh/contracts/storage'
import { REPO_ROOT } from '@agent-mesh/infra/paths'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { RETENTION_MS } from '@agent-mesh/store/retention'
import { MeshNode, storageRegistry } from '../apps/cli/lib/daemon.js'
import { Memo } from '../packages/assistant/assistant/lib/memo.js'
import { Engine } from '../packages/collab/tasks/lib/engine.js'
import { sweepTasks } from '../packages/collab/tasks/lib/io/retention.js'
import { TranscriptLog } from '../packages/collab/tasks/lib/io/transcript-log.js'
import { ShellAuditLog } from '../packages/device/shell/lib/io/files.js'
import { hostFixture, hostPlugins, node, until } from './helpers.mjs'

const DAY = 86400000
const now = Date.parse('2026-11-20T12:00:00Z')
const cutoff = now - RETENTION_MS
const LIMIT = 500

/** 挂好全部插件但不启动；retain 跑一批各插件登记的清理，与守护每天执行的是同一组函数。 */
async function fixture(t, config = {}) {
  const f = await hostFixture(t, { config: { automation: { enabled: true }, ...config } })
  const { host, store, stateDir } = f
  const log = new TranscriptLog({ stateDir, nodeId: host.node.nodeId, store })
  const errors = []
  const retain = ({ at = now, limit = LIMIT } = {}) => {
    const counts = {}
    const reportError = (error) => errors.push(error.message)
    for (const run of host.sweeps)
      try {
        for (const [name, count] of Object.entries(run({ now: at, limit, reportError }))) counts[name] = (counts[name] ?? 0) + count
      } catch (error) {
        reportError(error)
      }
    return counts
  }
  function task(id, state, updated, binding = id, context = id) {
    store.createTask({ agent: 'one', owner: 'peer', binding, task: { id, contextId: context, status: { state, timestamp: new Date(updated).toISOString() } } })
  }
  return { ...f, log, errors, retain, task }
}

/** 完整登记表：底座、全部能力与生产宿主适配插件。 */
async function registryFixture(t) {
  const f = await hostFixture(t, { plugins: hostPlugins, config: { agents: { one: { plugin: 'caller', connector: 'one' } } } })
  return { ...f, registry: storageRegistry(f.host, hostPlugins) }
}

const KV = 'KV 桶'
const named = (registry, ...kinds) => registry.filter(({ kind }) => kinds.includes(kind)).map(({ name }) => name)

test('每张表、每个桶、每个状态路径都有且只有一个插件登记归属和保留规则', async (t) => {
  const { host, store, registry } = await registryFixture(t)
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all()
  assert.deepEqual(named(registry, '表').sort(), tables)
  assert.equal(new Set(registry.map(({ name }) => name)).size, registry.length)
  const owners = new Set([...host.plugins.map(({ name }) => name), ...Object.keys(hostPlugins).map((id) => `plugins/${id}`)])
  for (const entry of registry) {
    assert.ok(owners.has(entry.owner), `${entry.name}: ${entry.owner}`)
    for (const field of ['ownership', 'retention', 'basis']) assert.ok(entry[field]?.trim(), `${entry.name} needs ${field}`)
  }
  assert.throws(
    () => storageTable(registry, storageEntries('another-plugin', [['tasks', '表', '自有', '随任务', 'id']])),
    /Duplicate storage registration: tasks/,
  )
})

test('守护启动时核对登记：插件重复登记同名资产时拒绝启动', async (t) => {
  const mesh = await node(t)
  const { input, instanceRoot, drivers, plugins } = mesh.test
  await mesh.close()
  const notify = pluginTree().find(({ name }) => name === 'mesh-notify')
  const extra = [{ ...notify, storage: [...notify.storage, ['tasks', '表', '自有', '随任务', 'id']] }]
  await assert.rejects(
    new MeshNode(input, { instanceRoot, drivers, plugins, extra, env: { TEST_TOKEN: 'x'.repeat(32) } }).start(),
    /Duplicate storage registration: tasks/,
  )
})

/** 产品源码及其归属插件；库包和应用不是插件，写入的桶只能是底座登记的。 */
function productSources() {
  const plugins = new Set(pluginTree().map(({ name }) => name))
  const roots = ['packages', 'apps'].flatMap((base) =>
    readdirSync(join(REPO_ROOT, base), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ['src', 'server'].includes(entry.name) && !entry.parentPath.includes('node_modules'))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((dir) => existsSync(join(dirname(dir), 'package.json'))),
  )
  return roots.flatMap((root) => {
    const { name } = JSON.parse(readFileSync(join(dirname(root), 'package.json'), 'utf8'))
    const plugin = name.replace('@agent-mesh/', 'mesh-')
    return readdirSync(root, { recursive: true })
      .filter((path) => path.endsWith('.ts'))
      .map((path) => ({
        path: relative(REPO_ROOT, join(root, path)),
        owner: plugins.has(plugin) ? plugin : 'mesh-host',
        source: readFileSync(join(root, path), 'utf8'),
      }))
  })
}

/** 桶名由变量决定的写入点，逐个写明可能的取值。 */
const DYNAMIC_BUCKETS = {
  // 主节点按变更日志重放从节点的两个桶。
  'packages/core/host/src/replica-hub.ts: bucket': ['delegations', 'dispatch'],
  'packages/assistant/assistant/src/memo.ts: `assistant-${kind}s`': ['assistant-todos', 'assistant-notes'],
}

test('源码写入的桶都已登记在写入方或底座名下，登记的桶都有写入点', async (t) => {
  const { registry } = await registryFixture(t)
  const sources = productSources()
  const constants = new Map()
  for (const { path, source } of sources)
    for (const [, name, value] of source.matchAll(/\bconst (\w+) = '([^']+)'/g)) {
      constants.set(`${path}: ${name}`, value)
      if (source.includes(`export const ${name} =`)) constants.set(name, value)
    }
  const owners = new Map(registry.filter(({ kind }) => kind === KV).map(({ name, owner }) => [name, owner]))
  const written = new Set()
  const unregistered = []
  const dynamic = new Set()
  for (const { path, owner, source } of sources)
    for (const [, arg] of source.matchAll(/\.put\(\s*('[^']+'|`[^`]+`|\w+(?:\(\w+\))?)\s*,/g)) {
      const site = `${path}: ${arg}`
      const constant = arg.startsWith("'") ? arg.slice(1, -1) : (constants.get(site) ?? (/^[A-Z_]+$/.test(arg) ? constants.get(arg) : undefined))
      if (constant === undefined) dynamic.add(site)
      const buckets = constant === undefined ? DYNAMIC_BUCKETS[site] : [constant]
      assert.ok(buckets, `${site}: 写明这个写入点可能的桶名`)
      for (const bucket of buckets) {
        written.add(bucket)
        if (!owners.has(bucket)) unregistered.push(`${path}: ${bucket}`)
        else if (owner !== 'mesh-host') assert.ok([owner, 'mesh-host'].includes(owners.get(bucket)), `${path} 写入了 ${owners.get(bucket)} 的 ${bucket}`)
      }
    }
  assert.deepEqual([...new Set(unregistered)], [])
  assert.deepEqual([...dynamic].sort(), Object.keys(DYNAMIC_BUCKETS).sort())
  assert.deepEqual(
    [...owners.keys()].filter((name) => !written.has(name)),
    [],
  )
})

/** 底座之外直接读写别的插件数据的文件，逐个写明理由。 */
const FOREIGN_ACCESS = [
  // T3 换授权可能在守护之外的进程里进行，只读查询还有没有执行在用旧授权。
  'packages/adapter/adapter-t3/src/auth.ts: mesh-tasks 的 attempts',
]

test('桶只由登记它的插件读写，任务表只由任务插件写入', async (t) => {
  const { registry } = await registryFixture(t)
  const owners = new Map(registry.filter(({ kind }) => kind === KV).map(({ name, owner }) => [name, owner]))
  const ACCESS = [
    /\.(?:get|put|del|all|inPhase|withField|kvPage|kvTrim)(?:<[^>()]*>)?\(\s*('[\w-]+')/g,
    /\bexpireRecords\(\s*[\w.]+\s*,\s*('[\w-]+')/g,
    /\bbucket\s*(?:=|IN)\s*\(?((?:'[\w-]+',?\s*)+)/g,
  ]
  const foreign = new Set()
  for (const { path, owner, source } of productSources()) {
    if (path.startsWith('packages/core/')) continue
    for (const pattern of ACCESS)
      for (const [, names] of source.matchAll(pattern))
        for (const [, bucket] of names.matchAll(/'([\w-]+)'/g)) {
          const holder = owners.get(bucket)
          if (holder && ![owner, 'mesh-host'].includes(holder)) foreign.add(`${path}: ${holder} 的 ${bucket}`)
        }
    if (owner !== 'mesh-tasks' && /\.(?:createTask|saveTask)\(/.test(source)) foreign.add(`${path}: mesh-tasks 的任务表`)
  }
  assert.deepEqual([...foreign].sort(), FOREIGN_ACCESS)
})

/** 已登记目录里不单独登记的子目录。 */
const NESTED_PATHS = { 'assistant/brain/sessions': 'assistant/brain' }

test('源码里 stateDir 下的文件和目录与登记一致', async (t) => {
  const { registry } = await registryFixture(t)
  const declared = named(registry, '文件', '目录').map((path) => path.replace(/\/$/, ''))
  const found = new Set()
  const stateJoin =
    /\b(?:join|resolve)\(\s*(shellRoot\([^()]+\)|transcriptsRoot\([^()]+\)|mediaRoot\([^()]+\)|(?:#?\w+\.)*stateDir(?:\s+as\s+string)?)\s*,\s*((?:['"][^'"]+['"]\s*,?\s*)*)/g
  const prefixes = { shell: 'shell', transcripts: 'transcripts', media: 'assistant/media' }
  for (const { path, source: original } of productSources()) {
    // 先赋给局部变量的 shell 根目录，还原成原来的表达式再查。
    const alias = /const (\w+) = stateDir \? shellRoot\(stateDir\)/.exec(original)?.[1]
    const source = alias ? original.replaceAll(`join(${alias},`, 'join(shellRoot(stateDir),') : original
    for (const [, root, components] of source.matchAll(stateJoin)) {
      const prefix = prefixes[/^(\w+)Root\(/.exec(root)?.[1]] ?? ''
      const parts = [...components.matchAll(/['"]([^'"]+)['"]/g)].map(([, part]) => part)
      assert.ok(parts.length || prefix, `${path} must name its stateDir collection`)
      // 媒体目录按渠道和日期分子目录，整棵由 assistant/media 一条登记。
      const name = prefix === 'assistant/media' ? prefix : [prefix, ...parts].filter(Boolean).join('/')
      found.add(NESTED_PATHS[name] ?? name)
    }
  }
  // 公钥由 ssh-keygen 随 CA 私钥生成。
  if (found.has('shell/ca')) found.add('shell/ca.pub')
  assert.deepEqual([...found].sort(), declared.sort())
})

// 登记有变化时重写文档里的表：UPDATE_SNAPSHOT=1 node --test tests/storage-retention.test.mjs
test('整体架构文档的存储表与登记一致', async (t) => {
  const { registry } = await registryFixture(t)
  const path = join(REPO_ROOT, 'docs/02-核心设计/整体架构.md')
  const document = readFileSync(path, 'utf8')
  const rows = registry.map(
    ({ name, kind, ownership, owner, retention, basis }) => `| \`${name}\` | ${kind} | ${ownership} | ${owner} | ${retention} | ${basis} |`,
  )
  const [table] = document.match(/(?:^\| `[^`]+` \| (?:表|KV 桶|文件|目录) \|.*\n)+/m)
  if (process.env.UPDATE_SNAPSHOT === '1')
    return writeFileSync(
      path,
      document.replace(table, () => `${rows.join('\n')}\n`),
    )
  assert.deepEqual(table.trimEnd().split('\n'), rows)
})

/** 登记的保留规则写明天数的资产：怎样造一条时间为 at 的记录。 */
const at = (field, extra) => (store, name, key, ms) => store.put(name, key, { ...extra, [field]: new Date(ms).toISOString() })
const audit = (op) => (store, name, key, ms) => store.db.prepare(`INSERT INTO ${name}(at,ref,op,value) VALUES (?,?,?,'{}')`).run(ms, key, op)
const DATED = {
  inbox: at('created'),
  'push-receipts': at('receivedAt'),
  outbox: at('created', { taskId: 'gone' }),
  'delegation-operations': (store, name, key, ms) => store.put(name, key, { delegationId: 'gone', created: ms }),
  delegations: (store, name, key, ms) => store.put(name, key, { id: key, phase: 'working', created: 0, lastActivityAt: ms }),
  diagnostics: at('at'),
  'assistant-logs': at('at'),
  'assistant-process': at('at'),
  'assistant-works': at('updatedAt', { state: 'done' }),
  'assistant-actions': at('answeredAt'),
  'automation-runs': at('finishedAt'),
  'automation-notices': at('created'),
  skill_audit: audit('distribute'),
  mcp_audit: audit('undistribute'),
  settings_audit: audit('drift'),
  tasks: (store, _name, id, ms) =>
    store.createTask({
      agent: 'one',
      owner: 'peer',
      binding: id,
      task: { id, contextId: id, status: { state: S.COMPLETED, timestamp: new Date(ms).toISOString() } },
    }),
}
const keysOf = (store, name) => {
  const sql = name === 'tasks' ? 'SELECT id FROM tasks' : name.endsWith('_audit') ? `SELECT ref FROM ${name}` : `SELECT key FROM kv WHERE bucket='${name}'`
  return store.db.prepare(sql).pluck().all().sort()
}

test('登记写明天数的资产：早于期限的删除，恰好到期和更晚的保留', async (t) => {
  const { host, store, stateDir, errors, retain } = await fixture(t)
  const registry = storageRegistry(host, {})
  const days = new Map(registry.flatMap(({ name, retention }) => (/(\d+) 天/.test(retention) ? [[name, Number(/(\d+) 天/.exec(retention)[1])]] : [])))
  // 待办和便签由助理自己按同样的天数清理；目录按日期文件名清理。
  const memo = ['assistant-todos', 'assistant-notes']
  const directories = ['shell/audit/', 'mcp-calls/', 'assistant/media/']
  assert.deepEqual([...days.keys()].sort(), [...Object.keys(DATED), ...memo, ...directories].sort())

  for (const [name, seed] of Object.entries(DATED)) {
    const limit = now - days.get(name) * DAY
    for (const [key, ms] of Object.entries({ old: limit - 1, boundary: limit, recent: limit + 1 })) seed(store, name, key, ms)
  }
  const day = (name, offset) => new Date(now - (days.get(name) + offset) * DAY).toISOString().slice(0, 10)
  const files = Object.fromEntries(
    directories.map((name) => {
      const [suffix, parent] = name === 'assistant/media/' ? ['', 'feishu'] : ['.jsonl', '']
      const paths = [1, 0].map((offset) => join(stateDir, name, parent, day(name, offset) + suffix))
      for (const path of paths) {
        mkdirSync(suffix ? dirname(path) : path, { recursive: true })
        if (suffix) writeFileSync(path, '')
      }
      return [name, paths]
    }),
  )
  const closed = (id, name, status, field, ms) =>
    store.put(name, id, { id, title: id, createdAt: new Date(0).toISOString(), status, [field]: new Date(ms).toISOString() })
  for (const [prefix, name, status, field] of [
    ['t-', 'assistant-todos', 'done', 'closedAt'],
    ['n-', 'assistant-notes', 'removed', 'removedAt'],
  ]) {
    const limit = now - days.get(name) * DAY
    closed(`${prefix}old`, name, status, field, limit - 1)
    closed(`${prefix}recent`, name, status, field, limit + 1)
  }

  const counts = retain()
  new Memo({ store, now: () => now, env: () => ({}) }).prune(now)
  assert.deepEqual(errors, [])
  for (const name of Object.keys(DATED)) assert.deepEqual(keysOf(store, name), ['boundary', 'recent'], name)
  for (const [name, [old, boundary]] of Object.entries(files)) assert.deepEqual([existsSync(old), existsSync(boundary)], [false, true], name)
  assert.deepEqual(keysOf(store, 'assistant-todos'), ['t-recent'])
  assert.deepEqual(keysOf(store, 'assistant-notes'), ['n-recent'])

  // 清理函数按登记的资产名报告删除条数，诊断里不会出现没登记的名字。
  const assets = new Set(registry.map(({ name }) => name.replace(/\/$/, '')))
  assert.deepEqual(
    Object.keys(counts).filter((name) => !assets.has(name)),
    ['transcript-pending'],
  )
})

test('没有结束时间的记录不过期', async (t) => {
  const { store, retain } = await fixture(t)
  store.put('assistant-works', 'running', { state: 'running', updatedAt: new Date(0).toISOString() })
  store.put('assistant-actions', 'open', { createdAt: new Date(0).toISOString() })
  store.put('automation-runs', 'active', { startedAt: new Date(0).toISOString(), finishedAt: null })
  retain()
  assert.ok(store.get('assistant-works', 'running'))
  assert.ok(store.get('assistant-actions', 'open'))
  assert.ok(store.get('automation-runs', 'active'))
})

test('可配置的保留天数以本节点配置为准', async (t) => {
  const retentionDays = 3
  const { store, stateDir, retain } = await fixture(t, {
    automation: { enabled: true, notices: { retentionDays }, runs: { retentionDays } },
    mcp: { callLog: { retentionDays } },
    shell: { audit: { retentionDays } },
  })
  const old = now - (retentionDays + 1) * DAY
  store.put('automation-notices', 'old', { created: new Date(old).toISOString() })
  store.put('automation-runs', 'old', { finishedAt: new Date(old).toISOString() })
  for (const name of ['mcp-calls', 'shell/audit']) {
    mkdirSync(join(stateDir, name), { recursive: true })
    writeFileSync(join(stateDir, name, `${new Date(old).toISOString().slice(0, 10)}.jsonl`), '')
  }
  const counts = retain()
  for (const name of ['automation-notices', 'automation-runs', 'mcp-calls', 'shell/audit']) assert.equal(counts[name], 1, name)
})

test('retention removes expired tasks and associated state together while preserving live references', async (t) => {
  const { stateDir, store, log, retain, task } = await fixture(t)
  task('old', S.COMPLETED, cutoff - 1)
  task('failed', S.FAILED, cutoff - 1, 'shared', 'common')
  task('canceled', S.CANCELED, cutoff - 1)
  task('rejected', S.REJECTED, cutoff - 1)
  task('boundary', S.COMPLETED, cutoff)
  task('running', S.WORKING, cutoff + 1, 'shared', 'common')
  task('waiting', S.INPUT_REQUIRED, cutoff + 1)
  task('approval', S.AUTH_REQUIRED, cutoff + 1)
  task('winding-down', S.CANCELED, cutoff)
  for (const id of ['old', 'running', 'winding-down']) {
    store.event(id, { test: id })
    store.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)').run('one', 'peer', id, 'hash', id)
    store.put('attempts', `attempt-${id}`, { taskId: id })
    store.put('controls', `attempt-${id}`, { question: '?' })
    for (const bucket of ['task-depth', 'input-holds']) store.put(bucket, id, {})
    for (const bucket of ['approvals', 'outbox', 'push']) store.put(bucket, id, { taskId: id, created: cutoff })
    mkdirSync(dirname(log.fileFor(id)), { recursive: true })
    writeFileSync(log.fileFor(id), 'synthetic')
  }
  for (const binding of ['old', 'shared', 'unrelated']) store.put('bindings', binding, {})
  for (const context of ['old', 'common']) store.put('contexts', `mapping-${context}`, { remoteContextId: context })
  store.put('system', 'nodeId', 'synthetic')
  const audit = new ShellAuditLog({ stateDir })
  mkdirSync(audit.dir, { recursive: true })
  writeFileSync(audit.fileFor(new Date(now - 91 * 86400000)), '')
  const cutoffDay = audit.fileFor(new Date(now - 90 * 86400000))
  writeFileSync(cutoffDay, '')
  writeFileSync(audit.fileFor(new Date(now - 89 * 86400000)), '')
  const seq = store.changeSeq()
  const changes = retain()
  assert.equal(changes.tasks, 4)
  assert.equal(changes['shell/audit'], 1)
  assert.equal(existsSync(cutoffDay), true)
  assert.equal(changes.transcripts, 1)
  assert.equal(existsSync(log.fileFor('old')), false)
  assert.equal(existsSync(log.fileFor('running')), true)
  assert.equal(store.events('old').length, 0)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2)
  for (const bucket of ['approvals', 'outbox', 'push', 'task-depth', 'input-holds']) {
    assert.equal(store.get(bucket, 'old'), undefined, bucket)
    assert.ok(store.get(bucket, 'running'), bucket)
    assert.ok(store.get(bucket, 'winding-down'), bucket)
  }
  for (const bucket of ['attempts', 'controls']) assert.equal(store.get(bucket, 'attempt-old'), undefined)
  for (const id of ['boundary', 'running', 'waiting', 'approval', 'winding-down']) assert.ok(store.task(id), id)
  for (const [bucket, id] of [
    ['bindings', 'old'],
    ['bindings', 'unrelated'],
    ['contexts', 'mapping-old'],
  ])
    assert.equal(store.get(bucket, id), undefined)
  for (const [bucket, id] of [
    ['bindings', 'shared'],
    ['contexts', 'mapping-common'],
  ])
    assert.ok(store.get(bucket, id))
  assert.equal(store.get('system', 'nodeId'), 'synthetic')
  assert.equal(store.changesAfter(seq, 20).filter((change) => change.kind === 'task' && change.row === null).length, 4)
})

test('retention limits each batch, prunes delegation events and keeps undated receipts', async (t) => {
  const { store, retain, task } = await fixture(t)
  for (const id of ['aa', 'bb', 'cc']) task(id, S.COMPLETED, 0)
  for (const id of ['old-delegation', 'remaining-delegation']) {
    store.put('delegations', id, { id, phase: 'settled', created: id === 'old-delegation' ? cutoff - 1 : cutoff, contextKey: 'mapping' })
    store.event(`out:${id}`, {})
  }
  store.put('callbacks', 'old-cb', { delegationId: 'old-delegation' })
  store.put('contexts', 'mapping', { remoteContextId: 'remote' })
  store.put('push-receipts', 'untimed', { callbackId: 'old-cb', eventId: 'legacy', hash: 'hash' })
  for (const [bucket, timestamp] of [
    ['inbox', 'created'],
    ['diagnostics', 'at'],
    ['push-receipts', 'receivedAt'],
  ]) {
    store.put(bucket, 'old', { [timestamp]: new Date(cutoff - 1).toISOString() })
    store.put(bucket, 'boundary', { [timestamp]: cutoff })
  }
  const first = retain({ limit: 2 })
  assert.equal(first.tasks, 2)
  assert.equal(first.delegations, 1)
  assert.equal(first.callbacks, 1)
  assert.equal(store.events('out:old-delegation').length, 0)
  assert.equal(store.events('out:remaining-delegation').length, 1)
  assert.ok(store.get('contexts', 'mapping'))
  assert.ok(store.get('push-receipts', 'untimed'))
  for (const bucket of ['inbox', 'diagnostics', 'push-receipts']) {
    assert.equal(store.get(bucket, 'old'), undefined)
    assert.ok(store.get(bucket, 'boundary'))
  }
  assert.equal(retain({ at: now + 1, limit: 2 }).tasks, 1)
  assert.equal(store.get('contexts', 'mapping'), undefined)
})

test('task rollback preserves transcript and file failures retry via the durable queue', async (t) => {
  const { store, log, task } = await fixture(t)
  const sweep = (options) => sweepTasks(store, { now, limit: LIMIT, removeTranscript: (id) => log.remove(id), ...options })
  task('old', S.COMPLETED, 0)
  const file = log.fileFor('old')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'synthetic')
  log.counts.set('old', 1)
  store.event('old', {})
  store.db.exec("CREATE TRIGGER fail_task_retention BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT,'synthetic failure'); END")
  assert.throws(() => sweep(), /synthetic failure/)
  assert.ok(store.task('old'))
  assert.equal(store.events('old').length, 1)
  assert.equal(existsSync(file), true)
  assert.equal(store.get('system', 'retention/transcript/old'), undefined)
  store.db.exec('DROP TRIGGER fail_task_retention')
  const failures = []
  sweep({
    removeTranscript: () => {
      throw Error('synthetic I/O failure')
    },
    reportError: (error) => failures.push(error.message),
  })
  assert.equal(store.task('old'), undefined)
  assert.equal(existsSync(file), true)
  assert.deepEqual(failures, ['synthetic I/O failure'])
  assert.ok(store.get('system', 'retention/transcript/old'))
  assert.equal(sweep().transcripts, 1)
  assert.equal(existsSync(file), false)
  assert.equal(log.counts.has('old'), false)
  assert.equal(store.get('system', 'retention/transcript/old'), undefined)
})

test('retention removes expired tasks with pending deliveries and independent dated records', async (t) => {
  const { store, retain, task } = await fixture(t)
  task('ending', S.COMPLETED, 0)
  task('running', S.WORKING, 0)
  store.put('outbox', 'in-flight', { taskId: 'ending', status: 'pending', created: 0 })
  store.put('outbox', 'running', { taskId: 'running', status: 'pending', created: 0 })
  store.put('outbox', 'orphan', { taskId: 'gone', status: 'failed', created: 0, failed: 0 })
  retain()
  assert.equal(store.task('ending'), undefined)
  assert.equal(store.get('outbox', 'in-flight'), undefined)
  assert.equal(store.get('outbox', 'orphan'), undefined)
  assert.equal(store.get('outbox', 'running'), undefined)
})

test('retention leaves files behind a symlinked shell audit directory untouched', async (t) => {
  const { stateDir, errors, retain } = await fixture(t)
  const outside = join(stateDir, 'synthetic-outside-audit')
  const audit = new ShellAuditLog({ stateDir })
  const file = join(outside, '2020-01-01.jsonl')
  mkdirSync(outside)
  mkdirSync(dirname(audit.dir), { recursive: true })
  writeFileSync(file, 'synthetic')
  symlinkSync(outside, audit.dir, 'dir')
  retain()
  assert.equal(existsSync(file), true)
  assert.deepEqual(errors, ['Invalid shell audit directory'])
})

test('retention removes events whose task or delegation no longer exists', async (t) => {
  const { store, retain, task } = await fixture(t)
  task('live-task', S.COMPLETED, now)
  store.put('delegations', 'live-delegation', { id: 'live-delegation', phase: 'watching', created: now })
  store.put('delegations', 'keyed-only', { phase: 'settled', created: now })
  for (const owner of ['live-task', 'out:live-delegation', 'out:keyed-only', 'gone-task', 'out:gone-delegation']) {
    store.event(owner, {})
    store.event(owner, {})
  }
  const counts = retain()
  assert.equal(counts.events, 4)
  for (const owner of ['live-task', 'out:live-delegation', 'out:keyed-only']) assert.equal(store.events(owner).length, 2)
  for (const owner of ['gone-task', 'out:gone-delegation']) assert.equal(store.events(owner).length, 0)
})

test('retention batches expired skill installation audits and preserves the 90-day boundary and library operations', async (t) => {
  const { store, retain } = await fixture(t)
  const boundary = now - 90 * 86400000
  const insert = store.db.prepare("INSERT INTO skill_audit(at,ref,op,value) VALUES (?,'synthetic',?,'{}')")
  for (const op of ['distribute', 'undistribute', 'create', 'overwrite', 'other']) insert.run(boundary - 1, op)
  insert.run(boundary, 'distribute')
  insert.run(boundary + 1, 'undistribute')

  assert.equal(retain({ limit: 1 }).skill_audit, 1)
  assert.equal(retain({ limit: 1 }).skill_audit, 1)
  assert.equal(retain({ limit: 1 }).skill_audit, 0)
  assert.deepEqual(
    store.audits('skill_audit').map(({ at, op }) => [at, op]),
    [
      [boundary - 1, 'create'],
      [boundary - 1, 'overwrite'],
      [boundary - 1, 'other'],
      [boundary, 'distribute'],
      [boundary + 1, 'undistribute'],
    ],
  )
})

test('daemon runs retention at startup and daily, drains batches without overlap, and stops between batches', async (t) => {
  const reconciliationMs = 300000
  const intervals = new Map()
  const setInterval = globalThis.setInterval
  const intervalSpy = t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === reconciliationMs || ms === DAY) {
      assert.ok(!intervals.has(ms))
      intervals.set(ms, callback)
    }
    return setInterval(callback, ms, ...args)
  })
  const reconcile = t.mock.method(Engine.prototype, 'sweep', async () => {})
  const mesh = await node(t)
  intervalSpy.mock.restore()
  const { host, store } = mesh
  const immediate = () => new Promise((resolve) => setImmediate(resolve))
  const summaries = (source = store) =>
    source.db
      .prepare("SELECT value FROM kv WHERE bucket='diagnostics' AND json_extract(value,'$.kind')='storage-retention'")
      .all()
      .map(({ value }) => JSON.parse(value))
  await until(() => summaries().length === 1)
  assert.equal(summaries()[0].batches, 1)
  assert.equal(reconcile.mock.callCount(), 1)
  assert.deepEqual(
    [...intervals.keys()].sort((a, b) => a - b),
    [reconciliationMs, DAY],
  )

  const seed = () => {
    for (let i = 0; i < LIMIT + 1; i++) store.put('inbox', `expired-${i}`, { created: 0 })
  }
  const remaining = (source = store) => source.db.prepare("SELECT count(*) n FROM kv WHERE bucket='inbox'").get().n
  let batches = 0
  let failBatch = false
  host.sweeps.add(({ limit }) => {
    batches++
    assert.equal(limit, LIMIT)
    if (failBatch) throw new Error('synthetic retention failure')
    return {}
  })
  const triggerDaily = intervals.get(DAY)
  const dir = join(mesh.config.stateDir, 'mcp-calls')
  mkdirSync(dir, { recursive: true })
  const expired = join(dir, `${new Date(Date.now() - 31 * DAY).toISOString().slice(0, 10)}.jsonl`)
  writeFileSync(expired, '')
  seed()
  intervals.get(reconciliationMs)()
  await immediate()
  assert.equal(reconcile.mock.callCount(), 2)
  assert.equal(batches, 0)

  triggerDaily()
  await immediate()
  assert.equal(remaining(), 1)
  triggerDaily()
  await until(() => summaries().length === 2)
  assert.equal(remaining(), 0)
  assert.equal(batches, 3)
  const drained = summaries().find(({ deleted }) => deleted.inbox === LIMIT + 1)
  assert.equal(drained?.batches, 3)
  assert.equal(drained.deleted['mcp-calls'], 1)
  assert.equal(existsSync(expired), false)
  assert.equal(reconcile.mock.callCount(), 2)

  // 一项清理出错只记进汇总，其余照常执行。
  failBatch = true
  store.put('inbox', 'expired-beside-failure', { created: 0 })
  triggerDaily()
  await until(() => summaries().length === 3)
  const failed = summaries().find(({ errors }) => errors)
  assert.equal(failed?.error, 'synthetic retention failure')
  assert.equal(failed.deleted.inbox, 1)
  assert.equal(remaining(), 0)
  failBatch = false
  batches = 0

  seed()
  triggerDaily()
  await immediate()
  assert.equal(remaining(), 1)
  await mesh.close()
  const reopened = new Store(join(mesh.config.stateDir, 'mesh.sqlite'))
  t.after(() => reopened.close())
  assert.equal(remaining(reopened), 1)
  assert.equal(batches, 1)
  const persisted = summaries(reopened)
  assert.equal(persisted.length, 4)
  const interrupted = persisted.find(({ deleted }) => deleted.inbox === LIMIT)
  assert.equal(interrupted?.batches, 1)
})

test('超过 30 天的未结束任务按最后活动清理，保留截止点以内的任务', async (t) => {
  const { store, retain, task } = await fixture(t)
  for (const state of [S.WORKING, S.INPUT_REQUIRED]) {
    task('old-' + state, state, cutoff - 1)
    task('new-' + state, state, cutoff + 1)
  }
  assert.equal(retain().tasks, 2)
  for (const state of [S.WORKING, S.INPUT_REQUIRED]) {
    assert.equal(store.task('old-' + state), undefined)
    assert.ok(store.task('new-' + state))
  }
})
