import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import {
  blockedBy,
  DISK_MARGIN_BYTES,
  deploy,
  installedDepsMatch,
  nodeDataCommand,
  parseArgs,
  semverCompare,
  validateConfig,
  verifiedNode,
} from '../scripts/deploy.mjs'
import { tmpRoot } from './helpers.mjs'

const sha = 'a'.repeat(40),
  old = 'b'.repeat(40)
const config = () => ({
  cli: ['mesh'],
  remote: 'origin',
  branch: 'main',
  nodes: [
    { alias: 'cloud', local: true, repo: '/synthetic', config: '/synthetic/mesh-cloud.json', restart: ['restart-local'] },
    { alias: 'laptop', shell: 'laptop', repo: '/synthetic', config: '/synthetic/mesh-laptop.json', restart: ['restart-remote'], rescueSsh: 'synthetic-rescue' },
  ],
})
const threeNodes = () => {
  const { nodes, ...rest } = config()
  return { ...rest, nodes: [...nodes, { ...nodes[1], alias: 'mac', shell: 'mac' }] }
}
// 形状取自 npm 10 的锁文件：本仓库的每个包有一条自己的记录，和一条 node_modules 下的链接
const lockPackages = () => ({
  '': { version: '2.0.0' },
  'packages/core/kernel': { version: '2.0.0' },
  'node_modules/@agent-mesh/kernel': { resolved: 'packages/core/kernel', link: true },
  'node_modules/dep': { version: '2.0.0', resolved: 'synthetic', integrity: 'synthetic' },
  'node_modules/opt': { version: '1.0.0', optional: true },
})
/** 已装依赖的记录。本仓库自己的版本号总是旧的，只有它不同时不重装。 */
function installedPackages(kind) {
  const hidden = lockPackages()
  for (const key of ['', 'packages/core/kernel']) hidden[key].version = '1.0.0'
  if (kind === 'version') hidden['node_modules/dep'].version = '1.0.0'
  if (kind === 'extra') hidden['node_modules/extra'] = { version: '1.0.0' }
  if (kind === 'required') delete hidden['node_modules/dep']
  if (kind === 'optional') delete hidden['node_modules/opt']
  if (kind === 'link') delete hidden['node_modules/@agent-mesh/kernel']
  return hidden
}
function fake({
  nodes = config().nodes,
  bundle = false,
  dirty = false,
  rescue = false,
  timeout = false,
  lockChanged = true,
  needsBuild = false,
  mismatch = false,
  buildFails = false,
  remoteFails = null,
  hiddenCase = null,
  atTarget = false,
  missingInfo = false,
  checkFails = null,
  data = () => ({}),
} = {}) {
  const calls = []
  let time = 0,
    rescued = false
  const built = new Set(),
    merged = new Set()
  // Remote shell exec returns the CLI JSON envelope (CLI exit 0 even when the remote command fails).
  const run = async (cmd) => {
    const remote = cmd[1] === 'shell' && cmd[2] === 'exec'
    if (!remote) return inner(cmd, false)
    try {
      return JSON.stringify({ exitCode: 0, stdout: `${await inner(cmd, true)}\n`, stderr: '' })
    } catch (error) {
      return JSON.stringify({ exitCode: 1, stdout: '', stderr: error.message })
    }
  }
  const inner = async (cmd, remote) => {
    calls.push(cmd)
    const text = cmd.join(' ')
    if (remoteFails && remote && text.includes(remoteFails)) throw Error('synthetic remote failure')
    if (text.includes('VACUUM INTO')) {
      const backup = text.includes("'3.10.3'")
      return JSON.stringify({
        freeBytes: 2 ** 40,
        databaseBytes: 1,
        running: 0,
        ...(backup ? { backup: 'mesh.sqlite.pre-3.10.3' } : {}),
        ...data(remote, calls),
      })
    }
    if (text.includes('config check'))
      return checkFails && text.includes(`mesh-${checkFails}.json`)
        ? '{"ok":false,"errors":["peers.x.secretEnv: MESH_TO_X is missing from mesh.env"],"warnings":[]}'
        : '{"ok":true,"errors":[],"warnings":[]}'
    if (text.includes('npm run build')) {
      if (buildFails) throw Error('synthetic build failed')
      built.add(remote)
    }
    // One exec per node returns the whole preparation status as JSON.
    if (text.includes('git status --porcelain')) {
      const packages = lockPackages()
      const hidden = installedPackages(lockChanged ? 'version' : hiddenCase)
      const deps = installedDepsMatch(JSON.stringify({ packages }), hiddenCase === 'missing' ? '' : JSON.stringify({ packages: hidden })) ? 'match' : 'mismatch'
      const unbuilt = needsBuild || missingInfo
      return JSON.stringify({
        dirty: dirty ? ' M tracked' : '',
        branch: 'main',
        head: atTarget || merged.has(remote) ? sha : old,
        deps,
        commit: unbuilt && !built.has(remote) ? null : sha,
      })
    }
    if (text.includes('merge --ff-only')) merged.add(remote)
    if (text.includes('rev-parse')) return remote && mismatch && !calls.some((call) => call.includes('push')) ? old : sha
    if (cmd[1] === 'show') return JSON.stringify({ version: '3.10.3' })
    if (remote && bundle && text.includes("git fetch 'origin'")) throw Error('fetch unavailable')
    if (cmd[0] === 'ssh') rescued = true
    if (cmd[1] === 'agents')
      return JSON.stringify(
        nodes.map((node) => ({
          mesh: { alias: node.alias, version: '3.10.3', commit: timeout || (rescue && node.alias === 'laptop' && !rescued) ? old : sha },
          status: 'ready',
        })),
      )
    return ''
  }
  return {
    calls,
    run,
    now: () => time,
    sleep: async (ms) => {
      time += ms
    },
    log: () => {},
  }
}
test('deploy argument/config validation and readiness require all node entries', () => {
  assert.equal(parseArgs(['--verify-timeout', '3m']).verifyTimeout, 180000)
  assert.throws(() => parseArgs(['--oops']))
  assert.throws(() => validateConfig({}))
  assert.equal(verifiedNode([], { alias: 'laptop' }, sha, 'v'), false)
  assert.equal(verifiedNode([{ mesh: { alias: 'laptop', commit: sha, version: 'v' }, status: 'offline' }], { alias: 'laptop' }, sha, 'v'), false)
})
test('deploy fetch fallback uses bundle, lock change installs, and restarts after all preparations', async () => {
  const f = fake({ bundle: true })
  const result = await deploy(config(), { verifyTimeout: 180000 }, f)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.nodes[1].synced, 'bundle')
  assert.ok(result.nodes.every((node) => node.npmCi))
  const firstRestart = f.calls.findIndex((cmd) => cmd.join(' ').includes('restart-remote'))
  assert.ok(firstRestart > f.calls.findLastIndex((cmd) => cmd.join(' ').includes('git status --porcelain')))
  // Each node reports its status through one exec, then re-reads it after the merge.
  assert.equal(f.calls.filter((cmd) => cmd.join(' ').includes('git status --porcelain')).length, 4)
  assert.ok(f.calls.some((cmd) => cmd.includes('push')))
})
test('two nodes falling back to a bundle at once use separate files and log the reason', async () => {
  const target = threeNodes()
  const f = fake({ nodes: target.nodes, bundle: true })
  const lines = []
  f.log = (line) => lines.push(line)
  const result = await deploy(target, { verifyTimeout: 180000 }, f)
  assert.equal(result.ok, true, result.error)
  const created = f.calls.filter((cmd) => cmd[1] === 'bundle').map((cmd) => cmd[3])
  assert.deepEqual(
    created.toSorted(),
    ['laptop', 'mac'].map((alias) => `/tmp/mesh-deploy-${sha.slice(0, 8)}-${alias}.bundle`),
  )
  for (const alias of ['mac', 'laptop']) assert.ok(lines.some((line) => line.startsWith(`[${alias}] bundle fallback: `) && line.includes('fetch unavailable')))
})
test('a failed preparation waits for the other nodes and restarts nothing', async () => {
  const target = threeNodes()
  const f = fake({ nodes: target.nodes })
  const { run } = f
  f.run = async (cmd) =>
    cmd[3] === 'laptop' && cmd.join(' ').includes('npm ci') ? JSON.stringify({ exitCode: 1, stdout: '', stderr: 'synthetic failure' }) : run(cmd)
  const result = await deploy(target, { verifyTimeout: 180000 }, f)
  assert.equal(result.ok, false)
  assert.match(result.error, /\[laptop\] remote command failed/)
  assert.deepEqual(
    result.nodes.map(({ alias, npmCi }) => [alias, npmCi]),
    [
      ['cloud', true],
      ['laptop', false],
      ['mac', true],
    ],
  )
  assert.equal(
    f.calls.some((cmd) => /restart-(?:local|remote)/.test(cmd.join(' '))),
    false,
  )
})
test('deploy waits for the local npm ci to finish before issuing any remote exec', async () => {
  const f = fake()
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const duringInstall = []
  let installing = false
  let remoteAfter = 0
  const run = async (cmd) => {
    if (cmd[0] === 'sh' && cmd[2].startsWith('npm ci')) {
      installing = true
      entered.resolve()
      await resume.promise
      installing = false
      remoteAfter = 0
    }
    if (cmd[1] === 'shell' && cmd[2] === 'exec') {
      remoteAfter++
      if (installing) duringInstall.push(cmd)
    }
    return f.run(cmd)
  }
  const pending = deploy(config(), { verifyTimeout: 10000 }, { ...f, run })
  try {
    await entered.promise
    assert.deepEqual(duringInstall, [])
  } finally {
    resume.resolve()
  }
  const result = await pending
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(duringInstall, [])
  assert.ok(remoteAfter > 0)
  assert.ok(result.nodes.every((node) => node.npmCi))
})

test('deploy rescue occurs once at 90 seconds then verifies', async () => {
  const f = fake({ rescue: true })
  const result = await deploy(config(), { verifyTimeout: 180000 }, f)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.nodes[1].restarted, 'rescue')
  assert.equal(f.calls.filter((cmd) => cmd[0] === 'ssh').length, 1)
  assert.ok(result.durationMs >= 90000)
})
test('deploy verification timeout reports false', async () => {
  const f = fake({ timeout: true })
  assert.equal((await deploy(config(), { verifyTimeout: 10000 }, f)).ok, false)
})
test('deploy dry run performs zero commands', async () => {
  const f = fake()
  assert.equal((await deploy(config(), { dryRun: true }, f)).plans.length, 2)
  assert.equal(f.calls.length, 0)
})

test('deploy unchanged lock skips npm ci and missing target build triggers build', async () => {
  const f = fake({ lockChanged: false, needsBuild: true })
  const result = await deploy(config(), { verifyTimeout: 10000 }, f)
  assert.equal(result.ok, true, result.error)
  assert.ok(result.nodes.every((node) => !node.npmCi && node.built))
})
test('deploy successful fetch with wrong target falls back to bundle', async () => {
  const f = fake({ mismatch: true })
  const result = await deploy(config(), { verifyTimeout: 10000 }, f)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.nodes[1].synced, 'bundle')
})
// Any preparation failure on any node leaves every node unrestarted and unverified.
for (const [name, options, error] of [
  ['tracked working tree changes', { dirty: true }, /Tracked working tree changes/],
  ['build failure', { needsBuild: true, buildFails: true }, /synthetic build failed/],
  ['non-zero remote exit code', { needsBuild: true, remoteFails: 'npm run build' }, /remote command failed/],
])
  test(`deploy preparation failure (${name}) prevents every restart`, async () => {
    const f = fake(options)
    const result = await deploy(config(), { verifyTimeout: 180000 }, f)
    assert.equal(result.ok, false)
    assert.match(result.error, error)
    assert.ok(result.nodes.every((node) => node.restarted === null && !node.verified))
    assert.ok(!f.calls.some((cmd) => cmd.join(' ').includes('restart-')))
    assert.ok(!f.calls.some((cmd) => cmd[1] === 'agents'))
  })

for (const kind of ['missing', 'version', 'extra', 'required', 'link', 'optional']) {
  test(`installed dependencies ${kind}: pure comparison and deploy at target`, async () => {
    const hidden = kind === 'missing' ? '' : JSON.stringify({ packages: installedPackages(kind) })
    assert.equal(installedDepsMatch(JSON.stringify({ packages: lockPackages() }), hidden), kind === 'optional')
    const f = fake({ lockChanged: false, hiddenCase: kind, atTarget: true })
    const result = await deploy(config(), { verifyTimeout: 10000 }, f)
    assert.equal(result.ok, true, result.error)
    assert.ok(result.nodes.every((row) => row.npmCi === (kind !== 'optional') && row.from === sha))
  })
}
test('installed dependencies: malformed hidden lock and changed sources do not match, own package versions are ignored', () => {
  assert.equal(installedDepsMatch(JSON.stringify({ packages: lockPackages() }), JSON.stringify({ packages: installedPackages() })), true)
  assert.equal(installedDepsMatch('{"packages":{}}', 'bad'), false)
  for (const field of ['resolved', 'integrity'])
    assert.equal(
      installedDepsMatch(
        JSON.stringify({ packages: { 'node_modules/dep': { version: '1', [field]: 'a' } } }),
        JSON.stringify({ packages: { 'node_modules/dep': { version: '1', [field]: 'b' } } }),
      ),
      false,
    )
})
test('missing build marker after plugin failure causes rebuild', async () => {
  const result = await deploy(config(), { verifyTimeout: 10000 }, fake({ missingInfo: true }))
  assert.equal(result.ok, true, result.error)
  assert.ok(result.nodes.every((row) => row.built))
})

test('deploy publishes repo skills only when the repo SKILL.md version is newer than the library', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { publishSkills, repoSkills, semverCompare } = await import('../scripts/deploy.mjs')
  const root = mkdtempSync(join(tmpdir(), 'deploy-skills-'))
  try {
    const put = (name, body) => {
      mkdirSync(join(root, 'skills', name), { recursive: true })
      writeFileSync(join(root, 'skills', name, 'SKILL.md'), body)
    }
    put('newer', '---\nname: newer\nversion: 2.19.0\n---\n# x')
    put('same', '---\nname: same\nversion: 1.0.0\n---\n# x')
    put('behind', '---\nname: behind\nversion: 1.0.0\n---\n# x')
    put('fresh', '---\nname: fresh\nversion: 0.1.0\n---\n# x')
    put('unversioned', '---\nname: unversioned\n---\n# x')
    const library = { newer: '2.17.1', same: '1.0.0', behind: '1.2.0' }
    const calls = []
    // Real CLI shapes: `skill read` prints the manifest JSON; a missing skill exits 1 with {"error":"Skill not found"} on stderr.
    const run = async (cmd) => {
      calls.push(cmd)
      const [, group, action] = cmd
      if (group === 'skill' && action === 'read') {
        if (!(cmd[3] in library)) throw Error('Command failed\n{"error":"Skill not found","code":-32001}')
        return JSON.stringify({ name: cmd[3], currentVersion: library[cmd[3]], versions: [] })
      }
      if (group === 'skill' && action === 'update') return JSON.stringify({ name: cmd[4], version: cmd[cmd.indexOf('--version') + 1] })
      throw Error(`unexpected ${cmd.join(' ')}`)
    }
    const rows = await publishSkills({ cli: ['mesh'] }, repoSkills(root), { run, log: () => {} })
    assert.deepEqual(
      rows.map((r) => [r.name, r.action]),
      [
        ['behind', 'skipped'],
        ['fresh', 'published'],
        ['newer', 'published'],
        ['same', 'unchanged'],
        ['unversioned', 'skipped'],
      ],
    )
    const updates = calls.filter((c) => c[2] === 'update').map((c) => [c[4], c[6], c[8]])
    assert.deepEqual(updates, [
      ['fresh', join(root, 'skills', 'fresh'), '0.1.0'],
      ['newer', join(root, 'skills', 'newer'), '2.19.0'],
    ])
    assert.match(rows.find((r) => r.name === 'behind').reason, /library is newer/)
    assert.equal(semverCompare('2.10.0', '2.9.9'), 1)
    assert.equal(semverCompare('x', '1.0.0'), null)
    // Any other read failure aborts rather than silently republishing.
    await assert.rejects(
      publishSkills({ cli: ['mesh'] }, [{ name: 'newer', dir: '/x', version: '9.0.0' }], {
        run: async () => {
          throw Error('IPC request timed out')
        },
        log: () => {},
      }),
      /timed out/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deploy requires an absolute or home mesh.json config on every node', () => {
  const missing = config()
  delete missing.nodes[0].config
  assert.throws(() => validateConfig(missing), /Invalid node config/)
  const relative = config()
  relative.nodes[1].config = 'synthetic/mesh.json'
  assert.throws(() => validateConfig(relative), /Invalid node config/)
})

for (const failed of ['laptop', 'cloud'])
  test(`deploy config check failure on ${failed} skips that node's restart`, async () => {
    const f = fake({ checkFails: failed })
    const c = config()
    if (failed === 'cloud') c.nodes[1].config = '/synthetic/mesh-cloud.json'
    const result = await deploy(c, { verifyTimeout: 10000 }, f)
    assert.equal(result.ok, false)
    const node = result.nodes.find((node) => node.alias === failed)
    assert.equal(node.configCheck.ok, false)
    assert.match(node.configCheck.errors[0], /MESH_TO_X is missing from mesh\.env/)
    assert.equal(node.error, 'config check failed')
    assert.equal(node.restarted, null)
    assert.equal(node.verified, false)
    assert.ok(!f.calls.some((cmd) => cmd.join(' ').includes(failed === 'laptop' ? 'restart-remote' : 'restart-local')))
    const other = result.nodes.find((node) => node.alias !== failed)
    if (failed === 'laptop') {
      // The healthy node still restarts and verifies; the deployment as a whole fails.
      assert.match(result.error, /Config check failed: laptop/)
      assert.equal(other.configCheck.ok, true)
      assert.equal(other.restarted, 'local')
      assert.equal(other.verified, true)
      assert.ok(f.calls.some((cmd) => cmd.join(' ').includes('restart-local')))
    } else {
      // Restart order is remotes first, so the failed aliases are listed in that order.
      assert.match(result.error, /Config check failed: laptop, cloud/)
      assert.ok(!f.calls.some((cmd) => cmd.join(' ').includes('restart-')))
    }
    assert.ok(!f.calls.some((cmd) => cmd[0] === 'ssh'))
  })

test('deploy dry run plan includes the config check gate', async () => {
  const plan = await deploy(config(), { dryRun: true }, fake())
  for (const node of plan.plans) assert.match(node.configCheck, /config check --config .* \|\| true$/)
})

test('技能升级与三节点目标版本验收按当前产品版本判断', async () => {
  const { compareSemver } = await import('../apps/web/src/model/version-skew.js')
  const { PRODUCT_VERSION } = await import('@agent-mesh/kernel/version')
  const previous = '5.22.2'
  assert.equal(semverCompare(PRODUCT_VERSION, previous), 1)
  assert.ok(compareSemver(PRODUCT_VERSION, previous) > 0)
  for (const alias of ['cloud', 'mac', 'laptop']) {
    const rows = [{ mesh: { alias, version: PRODUCT_VERSION, commit: sha }, status: 'ready' }]
    assert.equal(verifiedNode(rows, { alias }, sha, PRODUCT_VERSION), true)
    assert.equal(verifiedNode(rows, { alias }, sha, previous), false)
  }
})
test('deploy parses the rescue delay and validates rescueAfterMs in the config', () => {
  assert.equal(parseArgs([]).rescueAfterMs, null)
  assert.equal(parseArgs(['--rescue-after', '10s']).rescueAfterMs, 10000)
  assert.throws(() => parseArgs(['--rescue-after', '0s']))
  assert.equal(validateConfig({ ...config(), rescueAfterMs: 5000 }).rescueAfterMs, 5000)
  for (const rescueAfterMs of [0, -1, 1.5, '10s']) assert.throws(() => validateConfig({ ...config(), rescueAfterMs }), /Invalid rescueAfterMs/)
})
test('deploy rescues after the configured delay instead of the 90s default', async () => {
  const f = fake({ rescue: true })
  const result = await deploy(config(), { verifyTimeout: 180000, rescueAfterMs: 10000 }, f)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.nodes[1].restarted, 'rescue')
  assert.equal(f.calls.filter((cmd) => cmd[0] === 'ssh').length, 1)
  assert.ok(result.durationMs < 90000)
})

test('部署前任何一台磁盘不足或有未结束的任务时，三台都不重启，不满足的那台不改动', async () => {
  for (const [data, reason] of [
    [{ freeBytes: DISK_MARGIN_BYTES }, /\[laptop\] 磁盘只剩 2\.0 GiB/],
    [{ running: 2 }, /\[laptop\] 有 2 个任务还没结束/],
  ]) {
    const f = fake({ data: (remote) => (remote ? data : {}) })
    const result = await deploy(config(), { verifyTimeout: 10000 }, f)
    assert.equal(result.ok, false)
    assert.match(result.error, reason)
    assert.ok(!f.calls.some((cmd) => cmd.join(' ').includes('restart-')))
    assert.ok(!f.calls.some((cmd) => cmd[1] === 'shell' && /merge --ff-only|npm ci|npm run build/.test(cmd.join(' '))))
  }
  const f = fake({ data: () => ({ running: 1 }) })
  const allowed = await deploy(config(), { verifyTimeout: 10000, ...parseArgs(['--allow-running']) }, f)
  assert.equal(allowed.ok, true, allowed.error)
  assert.match(blockedBy({ freeBytes: 1, databaseBytes: 0, running: 1 }, { allowRunning: true }), /磁盘/)
})

test('准备期间新来的任务会拦住重启；每台重启前先备份数据库', async () => {
  const late = fake({ data: (_, calls) => (calls.some((cmd) => cmd.join(' ').includes('merge --ff-only')) ? { running: 1 } : {}) })
  const stopped = await deploy(config(), { verifyTimeout: 10000 }, late)
  assert.match(stopped.error, /任务还没结束/)
  assert.ok(!late.calls.some((cmd) => cmd.join(' ').includes('restart-')))

  const f = fake()
  const result = await deploy(config(), { verifyTimeout: 10000 }, f)
  assert.equal(result.ok, true, result.error)
  const at = (part) => f.calls.findIndex((cmd) => part.every((value) => cmd.join(' ').includes(value)))
  assert.ok(at(['VACUUM INTO', "'3.10.3'", 'mesh-laptop.json']) < at(['restart-remote']))
  assert.ok(at(['VACUUM INTO', "'3.10.3'", 'mesh-cloud.json']) < at(['restart-local']))
  assert.ok(result.nodes.every((node) => node.backup === 'mesh.sqlite.pre-3.10.3'))

  const failed = fake()
  const run = async (cmd) => {
    if (cmd.join(' ').includes('VACUUM INTO') && cmd.join(' ').includes("'3.10.3'")) throw Error('synthetic backup failure')
    return failed.run(cmd)
  }
  assert.equal((await deploy(config(), { verifyTimeout: 10000 }, { ...failed, run })).ok, false)
  assert.ok(!failed.calls.some((cmd) => cmd.join(' ').includes('restart-')))
})

test('节点数据命令读真实数据库：数出在途任务，备份完整，只留一份', (t) => {
  const stateDir = tmpRoot()
  const path = join(stateDir, 'mesh.json')
  writeFileSync(path, JSON.stringify({ stateDir }))
  const run = (version) => JSON.parse(execFileSync('sh', ['-c', nodeDataCommand({ config: path }, version)], { encoding: 'utf8' }))
  assert.equal(run().databaseBytes, 0)
  const store = new Store(join(stateDir, 'mesh.sqlite'))
  t.after(() => store.close())
  for (const [id, state] of [
    ['one', 'TASK_STATE_WORKING'],
    ['two', 'TASK_STATE_COMPLETED'],
  ])
    store.createTask({ task: { id, contextId: id, status: { state, timestamp: new Date().toISOString() } }, agent: 'a', owner: 'o', binding: 'b' })
  const state = run()
  assert.equal(state.running, 1)
  assert.ok(state.freeBytes > 0 && state.databaseBytes > 0)
  assert.equal(state.backup, undefined)

  writeFileSync(join(stateDir, 'mesh.sqlite.pre-6130'), 'old')
  const backups = () => readdirSync(stateDir).filter((name) => name.startsWith('mesh.sqlite.pre-'))
  const first = run('7.0.0')
  assert.equal(first.created, true)
  assert.deepEqual(first.removed, ['mesh.sqlite.pre-6130'])
  assert.deepEqual(backups(), ['mesh.sqlite.pre-7.0.0'])
  assert.equal(statSync(join(stateDir, 'mesh.sqlite.pre-7.0.0')).mode & 0o777, 0o600)
  // 同一版本再部署一次，备份仍是第一次部署前的数据。
  store.put('system', 'after', true)
  assert.equal(run('7.0.0').created, undefined)
  const copy = new DatabaseSync(join(stateDir, 'mesh.sqlite.pre-7.0.0'), { readOnly: true })
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 202)
    assert.equal(copy.prepare('SELECT count(*) AS n FROM tasks').get().n, 2)
    assert.equal(copy.prepare("SELECT count(*) AS n FROM kv WHERE key='after'").get().n, 0)
  } finally {
    copy.close()
  }
})
