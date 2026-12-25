// 技能分发：漂移修复、节点副本、.env 权限。

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { SkillLibrary } from '../packages/collab/library/lib/skill/index.js'
import { validateConfig } from './config.mjs'
import { link, node, operator, pluginResolver, tmpRoot } from './helpers.mjs'

// ===== skill-drift =====
{
  // provenance: synthetic nodes, exercising the normal skill commands with fixture directories.
  const name = 'drift-skill'
  const manifest = '.mesh-skill.json'
  const readMeta = (path) => JSON.parse(readFileSync(join(path, manifest), 'utf8'))
  const fixture = async (t) => {
    const root = tmpRoot()
    const skills = {
      nodeDir: join(root, 'node-skills'),
      targets: { one: join(root, 'one-skills'), two: join(root, 'two-skills') },
    }
    const n = await node(t, { root, config: { nodeId: 'mac-primary', alias: 'mac', skills } })
    const paths = {
      one: join(skills.targets.one, name),
      two: join(skills.targets.two, name),
      copy: join(skills.nodeDir, name),
    }
    const command = (method, args, scope = operator) => n.host.command(scope, `skill.${method}`, args)
    const install = (version, args = {}) =>
      n.ctx.meshSkills.update(
        {
          name,
          version,
          files: [
            { path: 'scripts/run.py', text: `print("${version}")\n` },
            { path: 'SKILL.md', text: `# Version ${version}` },
            { path: '.env', text: 'KEY=fixture\n' },
          ],
          ...args,
        },
        null,
      )
    const distribution = async (target) => (await command('read', { ref: name, details: true })).distributions.find((d) => d.targetAgentId === target)
    const audits = (op) => n.store.audits('skill_audit').filter((a) => a.op === op)
    return { n, paths, command, install, distribution, audits }
  }

  test('首次分发记录安装指纹和排序清单，运行时新增文件不影响状态', async (t) => {
    const { n, paths, command, install, distribution } = await fixture(t)
    await install('1.0.0')
    const { files, installedHash, contentHash } = readMeta(paths.one)
    assert.deepEqual(files, ['.env', 'SKILL.md', 'scripts/run.py'])
    assert.match(installedHash, /^[0-9a-f]{64}$/)
    assert.equal(contentHash, (await n.ctx.meshSkills.index()).items[0].contentHash)
    assert.equal((await distribution('mac/one')).status, 'synced')

    mkdirSync(join(paths.one, '__pycache__'))
    writeFileSync(join(paths.one, '__pycache__/x.pyc'), 'cache')
    writeFileSync(join(paths.one, 'runtime.log'), 'log')
    const { distributed } = await command('sync')
    assert.equal(distributed.find((d) => d.path === paths.one).status, 'synced')
    assert.equal((await distribution('mac/one')).status, 'synced')
    assert.ok(existsSync(join(paths.one, 'runtime.log')))
  })

  test('修改清单文件后保留旧版本，巡检修复密钥权限且不写审计', async (t) => {
    const { paths, command, install, distribution, audits } = await fixture(t)
    await install('1.0.0')
    const script = join(paths.one, 'scripts/run.py')
    writeFileSync(script, 'print("local")\n')
    const secret = join(paths.one, '.env')
    chmodSync(secret, 0o644)
    assert.equal((await distribution('mac/one')).status, 'drifted')

    const before = audits('distribute').length
    const { distributed } = await command('sync')
    assert.deepEqual(
      distributed.find((d) => d.path === paths.one),
      {
        name,
        version: '1.0.0',
        status: 'drifted',
        target: 'mac/one',
        path: paths.one,
      },
    )
    assert.equal(statSync(secret).mode & 0o777, 0o600)
    assert.equal(audits('distribute').length, before)

    await install('2.0.0')
    assert.equal(readFileSync(script, 'utf8'), 'print("local")\n')
    assert.equal(readMeta(paths.one).version, '1.0.0')
    assert.equal(readMeta(paths.two).version, '2.0.0')
    assert.equal(readMeta(paths.copy).version, '2.0.0')
    assert.equal(audits('distribute').length, before + 2)
  })

  test('内容变了但大小和修改时间没变，也报漂移', async (t) => {
    const { paths, install, distribution } = await fixture(t)
    await install('1.0.0')
    assert.equal((await distribution('mac/one')).status, 'synced')
    const script = join(paths.one, 'scripts/run.py')
    const { size, atime, mtime } = statSync(script)
    writeFileSync(script, readFileSync(script, 'utf8').replace('1.0.0', '9.9.9'))
    utimesSync(script, atime, mtime)
    assert.equal(statSync(script).size, size)
    assert.equal((await distribution('mac/one')).status, 'drifted')
  })

  test('清单内文件删除会导致安装漂移', async (t) => {
    const { paths, command, install, distribution } = await fixture(t)
    await install('1.0.0')
    const file = join(paths.one, 'SKILL.md')
    rmSync(file)
    assert.equal((await distribution('mac/one')).status, 'drifted')
    assert.equal((await command('sync')).distributed.find((d) => d.path === paths.one).status, 'drifted')
    assert.ok(!existsSync(file))
  })

  for (const reason of ['deleted', 'scope-mismatch']) {
    test(`漂移目录在 ${reason} 后保留，重装命令显式卸载并审计`, async (t) => {
      const { paths, command, install, audits, n } = await fixture(t)
      await install('1.0.0')
      const edited = join(paths.one, 'SKILL.md')
      writeFileSync(edited, '# 本地修改')
      if (reason === 'deleted') await command('update', { name, delete: true })
      else await install('2.0.0', { agentIds: ['two'] })

      assert.equal(readFileSync(edited, 'utf8'), '# 本地修改')
      assert.ok(n.ctx.meshSkills.installations().some((x) => x.name === name && x.distribution.path === paths.one && x.distribution.status === 'drifted'))
      const sync = await command('sync')
      assert.equal(sync.distributed.find((d) => d.path === paths.one).status, 'drifted')
      assert.ok(!sync.undistributed.some((d) => d.path === paths.one))
      assert.ok(!audits('undistribute').some((a) => a.event.targetPath === paths.one))
      assert.deepEqual(await command('reinstall', { name, target: 'mac/one' }), {
        reinstalled: [],
        removed: [{ target: 'mac/one', path: paths.one, reason }],
        skipped: [],
      })
      assert.ok(!existsSync(paths.one))
      assert.equal(audits('undistribute').find((a) => a.event.targetPath === paths.one).event.reason, reason)
    })
  }

  test('重装支持指定目标或本节点全部目标，保留非托管目录并返回空结果', async (t) => {
    const { paths, command, install, distribution, audits } = await fixture(t)
    await install('1.0.0')
    for (const path of [paths.one, paths.two]) writeFileSync(join(path, 'SKILL.md'), '# local')
    const scope = { id: 'one', agentId: 'one' }
    assert.deepEqual(await command('reinstall', { name, target: 'mac/one' }, scope), {
      reinstalled: [{ target: 'mac/one', path: paths.one, version: '1.0.0' }],
      removed: [],
      skipped: [],
    })
    assert.equal(
      audits('distribute')
        .filter((a) => a.event.reinstall === true)
        .at(0).event.targetAgentId,
      'mac/one',
    )
    assert.equal((await distribution('mac/one')).status, 'synced')
    assert.equal((await distribution('mac/two')).status, 'drifted')
    await assert.rejects(
      command('reinstall', { name, target: 'cloud/one' }),
      (e) => e.code === -32602 && ['mac/one', 'mac/two', 'mac/*'].every((target) => e.message.includes(target)),
    )

    const all = await command('reinstall', { name })
    assert.deepEqual(
      all.reinstalled.map((r) => r.target),
      ['mac/one', 'mac/two', 'mac/*'],
    )
    assert.equal(audits('distribute').filter((a) => a.event.reinstall === true).length, 4)
    assert.equal((await distribution('mac/two')).status, 'synced')

    rmSync(paths.two, { recursive: true })
    mkdirSync(paths.two)
    writeFileSync(join(paths.two, 'SKILL.md'), '# manual')
    assert.deepEqual(await command('reinstall', { name, target: 'mac/two' }), {
      reinstalled: [],
      removed: [],
      skipped: [{ target: 'mac/two', path: paths.two }],
    })
    assert.equal(readFileSync(join(paths.two, 'SKILL.md'), 'utf8'), '# manual')
    assert.equal(await distribution('mac/two'), undefined)
    assert.deepEqual(await command('reinstall', { name: 'missing' }), { reinstalled: [], removed: [], skipped: [] })
  })
}

// ===== skill-node-copy =====
{
  // provenance: synthetic nodes。节点技能副本（skills.nodeDir，缺省 ~/.config/agent-mesh/skills）：
  // 只看 agentMesh-meshId 命中本节点、不看 agentId；没有 skills.targets 也同步；身份 <alias|nodeId>/*。
  // 隔离硬要求：helpers.mjs 在 import 时把 HOME 指到 tmpRoot，绝不在真实 HOME 落盘；
  // 各用例的 nodeDir 与宿主目标一律显式指到 n.test.directory 之下。
  const TMP = realpathSync(tmpdir())
  const assertTmp = (p) => {
    mkdirSync(p, { recursive: true })
    const real = realpathSync(p)
    assert.ok(real === TMP || real.startsWith(TMP + sep), `${p} must be under os.tmpdir()`)
  }

  test('helpers isolate HOME under os.tmpdir()', () => {
    const home = realpathSync(homedir())
    assert.ok(home === TMP || home.startsWith(TMP + sep), `os.homedir()=${home} must be under ${TMP}`)
  })

  test('node copy syncs without skills.targets, identity <alias>/*', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy')
    n.config.skills = { nodeDir }
    assertTmp(nodeDir)
    await n.host.command(operator, 'skill.update', { name: 'copy-skill', description: '副本技能', text: '# Copy' })
    const dst = join(nodeDir, 'copy-skill')
    assert.ok(existsSync(join(dst, 'SKILL.md')), '无 skills.targets 也同步节点副本')
    const meta = JSON.parse(readFileSync(join(dst, '.mesh-skill.json'), 'utf8'))
    assert.equal(meta.targetAgentId, 'mac/*')
    assert.equal(meta.targetNodeId, 'mac-primary')
    const read = await n.host.command(operator, 'skill.read', { ref: 'copy-skill', details: true })
    assert.ok(read.distributions.some((d) => d.targetAgentId === 'mac/*' && d.status === 'synced'))
    assert.ok(n.ctx.meshSkills.installations().some((x) => x.name === 'copy-skill' && x.distribution.targetAgentId === 'mac/*'))
  })

  test('nodeId-scoped skill enters only the matching node copy; agentId is not consulted for the node copy', async (t) => {
    const cloud = await node(t, { config: { nodeId: 'cloud-primary', alias: 'cloud' } })
    const mac = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    link(cloud, 'mac', mac)
    link(mac, 'cloud', cloud)
    const cloudDir = join(cloud.test.directory, 'node-copy'),
      macDir = join(mac.test.directory, 'node-copy')
    const dshHost = join(cloud.test.directory, 'dsh-skills'),
      codexHost = join(mac.test.directory, 'codex-skills')
    cloud.config.skills = { nodeDir: cloudDir, targets: { dsh: dshHost } }
    mac.config.skills = { nodeDir: macDir, targets: { codex: codexHost } }
    for (const p of [cloudDir, macDir, dshHost, codexHost]) assertTmp(p)
    // 两个节点各自的本地库写入同一内容（现网是同一份共享库经主从分发）。
    for (const n of [mac, cloud]) await n.host.command(operator, 'skill.update', { name: 'cloud-only', text: '# C', meshIds: ['cloud'], agentIds: ['dsh'] })
    assert.ok(existsSync(join(cloudDir, 'cloud-only', 'SKILL.md')), 'nodeId 命中本节点：进 cloud 副本')
    assert.ok(!existsSync(join(macDir, 'cloud-only')), 'nodeId 不命中：不进 mac 副本')
    assert.ok(existsSync(join(dshHost, 'cloud-only', 'SKILL.md')), 'agentId dsh 命中 cloud 宿主目录')
    // agentId 指向的宿主不存在于本节点 targets，nodeId 命中即进节点副本——副本不看 agentId。
    await mac.host.command(operator, 'skill.update', { name: 'all-mesh', text: '# A', meshIds: ['*'], agentIds: ['dsh'] })
    assert.ok(existsSync(join(macDir, 'all-mesh', 'SKILL.md')), 'agentIds 不含本节点宿主仍进节点副本')
    assert.ok(!existsSync(join(codexHost, 'all-mesh')), 'agentIds dsh 不命中 mac 的 codex 宿主目录')
  })

  test('node copy undistributes on delete and on scope-mismatch, audited', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy')
    n.config.skills = { nodeDir }
    assertTmp(nodeDir)
    await n.host.command(operator, 'skill.update', { name: 'gone', text: '# G' })
    assert.ok(existsSync(join(nodeDir, 'gone', 'SKILL.md')))
    await n.host.command(operator, 'skill.update', { name: 'gone', delete: true })
    assert.ok(!existsSync(join(nodeDir, 'gone')), '删除后节点副本卸载')
    const nodeAudits = () => n.store.audits('skill_audit').filter((a) => a.op === 'undistribute' && a.event?.targetAgentId === 'mac/*')
    assert.ok(
      nodeAudits().some((a) => a.event?.reason === 'deleted'),
      '卸载审计 reason=deleted',
    )
    // nodeId 收窄到别的节点：从节点副本卸载，reason=scope-mismatch
    await n.host.command(operator, 'skill.update', { name: 'narrow', text: '# N', meshIds: ['*'], agentIds: ['*'] })
    assert.ok(existsSync(join(nodeDir, 'narrow', 'SKILL.md')))
    await n.host.command(operator, 'skill.update', { name: 'narrow', text: '# N2', meshIds: ['peer-node'], agentIds: ['*'] })
    assert.ok(!existsSync(join(nodeDir, 'narrow')), 'nodeId 收窄后节点副本卸载')
    assert.ok(
      nodeAudits().some((a) => a.event?.reason === 'scope-mismatch'),
      '卸载审计 reason=scope-mismatch',
    )
  })

  test('same-name unmanaged directory in the node copy is skipped-unmanaged and never removed', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy')
    n.config.skills = { nodeDir }
    mkdirSync(join(nodeDir, 'manual-skill'), { recursive: true })
    writeFileSync(join(nodeDir, 'manual-skill', 'SKILL.md'), '# manual')
    assertTmp(nodeDir)
    const up = await n.host.command(operator, 'skill.update', { name: 'manual-skill', text: '# managed attempt' })
    assert.deepEqual(up.skipped, [{ target: 'mac/*', path: join(nodeDir, 'manual-skill') }])
    assert.equal(readFileSync(join(nodeDir, 'manual-skill', 'SKILL.md'), 'utf8'), '# manual', '非托管目录内容不被覆盖')
    await n.host.command(operator, 'skill.update', { name: 'manual-skill', delete: true })
    assert.ok(existsSync(join(nodeDir, 'manual-skill', 'SKILL.md')), '删除技能时非托管目录不被删')
  })

  test('unchanged content is not rewritten: synced status, same inode and distributedAt, no new audit', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy')
    n.config.skills = { nodeDir }
    assertTmp(nodeDir)
    await n.host.command(operator, 'skill.update', { name: 'stable', text: '# S' })
    const dst = join(nodeDir, 'stable')
    const ino1 = statSync(dst).ino
    const at1 = JSON.parse(readFileSync(join(dst, '.mesh-skill.json'), 'utf8')).distributedAt
    const auditsBefore = n.store.audits('skill_audit').filter((a) => a.op === 'distribute').length
    const res = await n.ctx.meshSkills.distributeAll()
    const row = res.distributed.find((d) => d.name === 'stable' && d.target === 'mac/*')
    assert.equal(row?.status, 'synced')
    assert.equal(statSync(dst).ino, ino1, '内容未变不重写目录')
    assert.equal(JSON.parse(readFileSync(join(dst, '.mesh-skill.json'), 'utf8')).distributedAt, at1, '清单 distributedAt 不变')
    assert.equal(n.store.audits('skill_audit').filter((a) => a.op === 'distribute').length, auditsBefore, '不新增 distribute 审计')
  })

  test('schedulerSkillsFor: <alias>/* is the node copy set, distinct from any host directory set', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy')
    const oneDir = join(n.test.directory, 'one-skills'),
      twoDir = join(n.test.directory, 'two-skills')
    n.config.skills = { nodeDir, targets: { one: oneDir, two: twoDir } }
    for (const p of [nodeDir, oneDir, twoDir]) assertTmp(p)
    // two-only 只下发到 two 宿主目录；节点副本不看 agentId，两个技能都有。
    await n.host.command(operator, 'skill.update', { name: 'two-only', text: '# T', meshIds: ['*'], agentIds: ['two'] })
    await n.host.command(operator, 'skill.update', { name: 'everywhere', text: '# E', meshIds: ['*'], agentIds: ['*'] })
    assert.ok(existsSync(join(twoDir, 'two-only', 'SKILL.md')))
    assert.ok(!existsSync(join(oneDir, 'two-only')))
    const names = async (ref) => (await n.ctx.meshDispatch.skillsFor(ref)).map((s) => s.name).sort()
    assert.deepEqual(await names('mac/*'), ['everywhere', 'two-only'], '节点副本集合含全部 nodeId 命中技能')
    assert.deepEqual(await names('mac/one'), ['everywhere'], '宿主目录集合只看自己的分发行')
  })

  test('config: skills.nodeDir must be an absolute path', () => {
    const base = {
      schemaVersion: 'mesh.config/2',
      nodeId: 'node-test',
      alias: 'test',
      stateDir: join(tmpdir(), 'mesh-nodecopy-config-test'),
      listen: { host: '127.0.0.1', port: 9900 },
      agents: { one: { plugin: 'fake', cwd: tmpdir() } },
    }
    const v = (skills) => validateConfig({ ...base, skills }, process.env, { plugins: pluginResolver() })
    assert.throws(() => v({ nodeDir: 'relative/dir' }), /skills\.nodeDir must be an absolute path/)
    assert.throws(() => v({ nodeDir: 42 }), /skills\.nodeDir must be an absolute path/)
    assert.equal(v({ nodeDir: join(tmpdir(), 'nc') }).skills.nodeDir, join(tmpdir(), 'nc'))
    assert.equal(v({}).skills.nodeDir, undefined, '不写 nodeDir 时归一化不置值')
  })
}

// ===== skill-secret-perm =====
{
  // provenance: synthetic nodes。技能包内文件名为 .env 的文件（任意子目录）落盘一律 0600：
  // files/sourcePath 载荷进库、宿主目录与节点副本分发、种子导出、synced 存量修复、
  // 守护启动修复、主从 RPC 路径。修复只改权限不改内容、不重写目录、不写审计。
  // 全部路径经 n.test.directory 或 tmpRoot 落在 os.tmpdir() 下；.env 内容为合成假值。
  const TMP = realpathSync(tmpdir())
  const assertTmp = (p) => {
    mkdirSync(p, { recursive: true })
    const real = realpathSync(p)
    assert.ok(real === TMP || real.startsWith(TMP + sep), `${p} must be under os.tmpdir()`)
  }
  const mode = (p) => statSync(p).mode & 0o777
  const packageDir = (base, files) => {
    for (const [rel, content] of Object.entries(files)) {
      const p = join(base, rel)
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, content)
    }
    return base
  }

  test('package with .env lands 0600 in library, host dir and node copy; other files are not 0600', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy'),
      hostDir = join(n.test.directory, 'one-skills')
    n.config.skills = { nodeDir, targets: { one: hostDir } }
    for (const p of [nodeDir, hostDir]) assertTmp(p)
    const up = await n.ctx.meshSkills.update(
      {
        name: 'sec-skill',
        files: [
          { path: 'SKILL.md', text: '# S' },
          { path: '.env', text: 'K=v\n' },
          { path: 'sub/.env', text: 'X=1\n' },
          { path: 'sub/notes.md', text: 'n' },
          { path: 'run.sh', text: 'echo' },
        ],
      },
      null,
    )
    const libDir = join(n.config.stateDir, 'skills', 'sec-skill', up.version)
    for (const root of [libDir, join(hostDir, 'sec-skill'), join(nodeDir, 'sec-skill')]) {
      assert.equal(mode(join(root, '.env')), 0o600, `${root}/.env must be 0600`)
      assert.equal(mode(join(root, 'sub', '.env')), 0o600, `${root}/sub/.env must be 0600`)
      assert.notEqual(mode(join(root, 'SKILL.md')), 0o600)
      assert.notEqual(mode(join(root, 'run.sh')), 0o600)
      assert.notEqual(mode(join(root, 'sub', 'notes.md')), 0o600)
    }

    // sourcePath 载荷：源目录里 644 的 .env 进库也是 0600
    const srcDir = packageDir(join(n.test.directory, 'src-pkg'), { 'SKILL.md': '# Src', '.env': 'TOKEN=abc\n', 'sub/.env': 'X=1\n' })
    chmodSync(join(srcDir, '.env'), 0o644)
    chmodSync(join(srcDir, 'sub', '.env'), 0o644)
    const up2 = await n.host.command(operator, 'skill.update', { name: 'sec-src', sourcePath: srcDir })
    const libDir2 = join(n.config.stateDir, 'skills', 'sec-src', up2.version)
    for (const root of [libDir2, join(hostDir, 'sec-src'), join(nodeDir, 'sec-src')]) {
      assert.equal(mode(join(root, '.env')), 0o600)
      assert.equal(mode(join(root, 'sub', '.env')), 0o600)
    }
    assert.equal(mode(join(srcDir, '.env')), 0o644, '源目录权限不被改动')
  })

  test('distribution sync repairs a 644 .env without rewriting the directory', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const nodeDir = join(n.test.directory, 'node-copy'),
      hostDir = join(n.test.directory, 'one-skills')
    n.config.skills = { nodeDir, targets: { one: hostDir } }
    for (const p of [nodeDir, hostDir]) assertTmp(p)
    await n.ctx.meshSkills.update(
      {
        name: 'repair-skill',
        files: [
          { path: 'SKILL.md', text: '# R' },
          { path: '.env', text: 'K=v\n' },
        ],
      },
      null,
    )
    const before = []
    for (const dst of [join(hostDir, 'repair-skill'), join(nodeDir, 'repair-skill')]) {
      chmodSync(join(dst, '.env'), 0o644)
      before.push({
        dst,
        dirIno: statSync(dst).ino,
        envIno: statSync(join(dst, '.env')).ino,
        distributedAt: JSON.parse(readFileSync(join(dst, '.mesh-skill.json'), 'utf8')).distributedAt,
        content: readFileSync(join(dst, '.env'), 'utf8'),
      })
    }
    const auditsBefore = n.store.audits('skill_audit').length
    const res = await n.ctx.meshSkills.distributeAll()
    for (const { dst, dirIno, envIno, distributedAt, content } of before) {
      const row = res.distributed.find((d) => d.name === 'repair-skill' && d.path === dst)
      assert.equal(row?.status, 'synced')
      assert.equal(mode(join(dst, '.env')), 0o600, `${dst}/.env repaired to 0600`)
      assert.equal(statSync(dst).ino, dirIno, '目录未重写（ino 不变）')
      assert.equal(statSync(join(dst, '.env')).ino, envIno, '.env 未重写（ino 不变）')
      assert.equal(JSON.parse(readFileSync(join(dst, '.mesh-skill.json'), 'utf8')).distributedAt, distributedAt, 'distributedAt 不变')
      assert.equal(readFileSync(join(dst, '.env'), 'utf8'), content, '.env 内容不变')
    }
    assert.equal(n.store.audits('skill_audit').length, auditsBefore, '不新增审计')
  })

  test('startup repair fixes a 644 .env in every library version', async (t) => {
    const n = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    await n.ctx.meshSkills.update(
      {
        name: 'multi-ver',
        version: '1.0.0',
        files: [
          { path: 'SKILL.md', text: '# V1' },
          { path: '.env', text: 'K=v1\n' },
        ],
      },
      null,
    )
    await n.ctx.meshSkills.update(
      {
        name: 'multi-ver',
        files: [
          { path: 'SKILL.md', text: '# V2' },
          { path: '.env', text: 'K=v2\n' },
        ],
      },
      null,
    )
    const env1 = join(n.config.stateDir, 'skills', 'multi-ver', '1.0.0', '.env')
    const env2 = join(n.config.stateDir, 'skills', 'multi-ver', '1.0.1', '.env')
    chmodSync(env1, 0o644)
    chmodSync(env2, 0o644)
    const fixed = n.ctx.meshSkills.repairSecretFiles()
    assert.ok(fixed >= 2, `fixed=${fixed} >= 2`)
    assert.equal(mode(env1), 0o600)
    assert.equal(mode(env2), 0o600)
    assert.equal(n.ctx.meshSkills.repairSecretFiles(), 0, '幂等：再修返回 0')

    // 真实经过 service.start() 的断言：在 node() 启动前预置 644 的 .env，启动即被修复
    const root = tmpRoot('mesh-test-')
    const preEnv = join(root, 'state', 'skills', 'pre-skill', '9.9.9', '.env')
    mkdirSync(join(preEnv, '..'), { recursive: true })
    writeFileSync(preEnv, 'K=v\n', { mode: 0o644 })
    await node(t, { root })
    assert.equal(mode(preEnv), 0o600, 'service.start() 修复预置的 644 .env')
  })

  test('secondary node receiving a package over RPC writes .env as 0600', async (t) => {
    const mac = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const cloud = await node(t, {
      config: {
        nodeId: 'cloud-primary',
        alias: 'cloud',
        peers: { 'mac-primary': { alias: 'mac', baseUrl: mac.http.url, secretEnv: 'TEST_TOKEN' } },
        topology: { primary: 'mac' },
      },
    })
    const cloudHost = join(cloud.test.directory, 'one-skills'),
      cloudNodeDir = join(cloud.test.directory, 'node-copy')
    cloud.config.skills = { nodeDir: cloudNodeDir, targets: { one: cloudHost } }
    for (const p of [cloudHost, cloudNodeDir]) assertTmp(p)
    link(cloud, 'mac', mac)
    link(mac, 'cloud', cloud)

    const up = await cloud.ctx.meshSkills.update(
      {
        name: 'rpc-skill',
        files: [
          { path: 'SKILL.md', text: '# R' },
          { path: '.env', text: 'TOKEN=abc\n' },
          { path: 'sub/.env', text: 'X=1\n' },
        ],
      },
      null,
    )
    assert.ok(existsSync(join(mac.config.stateDir, 'skills', 'rpc-skill', up.version, '.env')), '写入主节点库')
    assert.equal(mode(join(mac.config.stateDir, 'skills', 'rpc-skill', up.version, '.env')), 0o600, '主节点库 .env 0600')
    // 从节点分发走 proxy 读取的 content/text/data 分支
    assert.equal(mode(join(cloudHost, 'rpc-skill', '.env')), 0o600, '从节点宿主目录 .env 0600')
    assert.equal(mode(join(cloudHost, 'rpc-skill', 'sub', '.env')), 0o600)
    assert.equal(mode(join(cloudNodeDir, 'rpc-skill', '.env')), 0o600, '从节点副本 .env 0600')
    assert.equal(mode(join(cloudNodeDir, 'rpc-skill', 'sub', '.env')), 0o600)
    assert.notEqual(mode(join(cloudNodeDir, 'rpc-skill', 'SKILL.md')), 0o600)
  })
}

// ===== 从节点巡检 =====
{
  test('没变的技能只比对清单不读包，变了的一轮只读一次', async (t) => {
    const root = tmpRoot()
    const library = (nodeId, extra, peer) => {
      const store = new Store(':memory:')
      t.after(() => store.close())
      return new SkillLibrary({ nodeId, alias: nodeId, stateDir: join(root, nodeId), ...extra }, store, peer)
    }
    const primary = library('primary', { skills: { nodeDir: join(root, 'primary-copy') } })
    const calls = []
    const peer = {
      rpc: async (_key, _method, { op, args }) => {
        calls.push(args.ref ? `${op} ${args.ref}` : op)
        return JSON.parse(JSON.stringify(await primary.serve({ op, args })))
      },
    }
    const targets = { one: join(root, 'one'), two: join(root, 'two') }
    const secondary = library('secondary', { topology: { primary: 'primary' }, peers: { primary: {} }, skills: { nodeDir: join(root, 'copy'), targets } }, peer)
    const round = async () => {
      calls.length = 0
      const { distributed } = await secondary.distributeAll()
      assert.ok(distributed.length === 6 && distributed.every((row) => row.status === 'synced'))
      return calls.toSorted()
    }
    const publish = (name, version, script) =>
      primary.update({
        name,
        version,
        files: [
          { path: 'SKILL.md', text: `# ${name}` },
          { path: 'bin/run', text: script },
        ],
      })
    await publish('alpha', '1.0.0', 'one')
    await publish('beta', '1.0.0', 'one')

    assert.deepEqual(await round(), ['index', 'read alpha', 'read beta'])
    assert.deepEqual(await round(), ['index'])
    await publish('beta', '1.1.0', 'two')
    assert.deepEqual(await round(), ['index', 'read beta'])
    // 同一个版本号重新发布了别的内容，也要换掉。
    await publish('beta', '1.1.0', 'three')
    assert.deepEqual(await round(), ['index', 'read beta'])
    for (const dir of [join(root, 'copy'), targets.one, targets.two]) assert.equal(readFileSync(join(dir, 'beta/bin/run'), 'utf8'), 'three')
    assert.deepEqual(await round(), ['index'])
  })
}
