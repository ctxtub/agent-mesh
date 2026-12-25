// 技能库：CLI 与服务、frontmatter、版本号、校验。

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import {
  bumpPatch,
  injectFrontmatter,
  isValidSemver,
  normalizeTags,
  parseFrontmatter,
  SEMVER,
  SkillLibrary,
} from '../packages/collab/library/lib/skill/index.js'
import { cliMain, link, node, operator, rpc } from './helpers.mjs'

// ===== skill =====
{
  const session = { id: 'session', deliveryMode: 'manual-inbox' }
  const packageDir = (base, files) => {
    for (const [rel, content] of Object.entries(files)) {
      const p = join(base, rel)
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, content)
    }
    return base
  }

  test('text skill roundtrip: manifest, inline SKILL.md, audit', async (t) => {
    const n = await node(t)
    const up = await n.host.command(operator, 'skill.update', { name: 'demo-skill', description: '演示技能', text: '# Demo\n要求：回复包含暗号。' })
    assert.equal(up.ref, `node-test:skl_demo-skill`)
    const dir = join(n.config.stateDir, 'skills', 'demo-skill')
    assert.ok(existsSync(join(dir, '.mesh-skill.json')))
    const manifest = JSON.parse(readFileSync(join(dir, '.mesh-skill.json'), 'utf8'))
    assert.equal(manifest.description, '演示技能')
    assert.equal(manifest.origin.nodeId, 'node-test')
    const read = await n.host.command(operator, 'skill.read', { ref: 'demo-skill' })
    assert.ok(read.skillMd.includes('# Demo\n要求：回复包含暗号。'))
    assert.equal(read.packagePath, join(dir, read.version))
    assert.equal(read.version, '1.0.0')
    assert.deepEqual(
      read.files.map((f) => f.path),
      ['SKILL.md'],
    )
    const list = await n.host.command(operator, 'skill.list')
    assert.equal(list.items[0].name, 'demo-skill')
    assert.equal(list.items[0].files, 1)
    const audits = n.store.audits('skill_audit')
    assert.equal(audits.findLast((a) => a.op === 'create')?.ref, up.ref)
  })

  test('skill package tree imports and reads with native layout', async (t) => {
    const n = await node(t)
    const src = packageDir(join(n.test.directory, 'pkg'), {
      'SKILL.md': '# 打包技能\n环境要求：任意节点。执行 scripts/run.py 前确认 Python。',
      'scripts/run.py': 'print("hi")',
      'references/说明.md': '中文参考内容',
    })
    const up = await n.host.command(operator, 'skill.update', { name: 'tree-skill', sourcePath: src })
    const read = await n.host.command(operator, 'skill.read', { ref: up.ref })
    assert.deepEqual(
      read.files.map((f) => f.path),
      ['SKILL.md', 'references/说明.md', 'scripts/run.py'],
    )
    assert.equal(read.files.find((f) => f.path === 'scripts/run.py').mediaType, 'application/octet-stream')
    assert.equal(readFileSync(join(read.packagePath, 'scripts', 'run.py'), 'utf8'), 'print("hi")')
    assert.equal(readFileSync(join(read.packagePath, 'references', '说明.md'), 'utf8'), '中文参考内容')
    const listed = (await n.host.command(operator, 'skill.list')).items.find((s) => s.name === 'tree-skill')
    assert.equal(listed.files, 3)
    assert.equal(
      listed.bytes,
      read.files.reduce((sum, f) => sum + f.bytes, 0),
      '大小是全部文件之和',
    )
  })

  test('update by name keeps ref stable and preserves description when omitted', async (t) => {
    const n = await node(t)
    const first = await n.host.command(operator, 'skill.update', { name: 'iterate', description: '第一版描述', text: 'v1' })
    const second = await n.host.command(operator, 'skill.update', { name: 'iterate', text: 'v2' })
    assert.equal(second.ref, first.ref)
    const read = await n.host.command(operator, 'skill.read', { ref: 'iterate' })
    assert.ok(read.skillMd.includes('v2'))
    assert.equal(read.description, '第一版描述')
    assert.equal(read.version, '1.0.1')
    assert.equal(n.store.audits('skill_audit').findLast((a) => a.op === 'overwrite')?.op, 'overwrite')
  })

  test('frontmatter description of a new version wins over the stored one unless passed explicitly', async (t) => {
    const n = await node(t)
    const md = (d, v) => `---\nname: fm-desc\ndescription: ${d}\nversion: ${v}\n---\n# 正文\n`
    const src = (dir) => join(n.test.directory, dir)
    await n.host.command(operator, 'skill.update', { name: 'fm-desc', sourcePath: packageDir(src('v1'), { 'SKILL.md': md('描述A', '1.0.0') }) })
    await n.host.command(operator, 'skill.update', { name: 'fm-desc', sourcePath: packageDir(src('v2'), { 'SKILL.md': md('描述B', '1.0.1') }) })
    let read = await n.host.command(operator, 'skill.read', { ref: 'fm-desc' })
    assert.equal(read.version, '1.0.1')
    assert.equal(read.description, '描述B')
    assert.match(read.skillMd, /^description: 描述B$/m)
    await n.host.command(operator, 'skill.update', {
      name: 'fm-desc',
      description: '描述C',
      sourcePath: packageDir(src('v3'), { 'SKILL.md': md('描述B', '1.0.2') }),
    })
    read = await n.host.command(operator, 'skill.read', { ref: 'fm-desc' })
    assert.equal(read.version, '1.0.2')
    assert.equal(read.description, '描述C')
    assert.match(read.skillMd, /^description: 描述C$/m)
  })

  test('validation rejects bad names, payloads, paths and packages', async (t) => {
    const n = await node(t)
    const cmd = (method, args) => n.host.command(operator, method, args)
    await assert.rejects(cmd('skill.update', { name: 'Bad Name', text: 'x' }), /slug/)
    await assert.rejects(cmd('skill.update', { name: '中文技能', text: 'x' }), /slug/)
    await assert.rejects(cmd('skill.update', { name: 'ok' }), /exactly one/i)
    await assert.rejects(cmd('skill.update', { name: 'ok', text: 'x', sourcePath: '/etc/hosts' }), /exactly one/i)
    await assert.rejects(cmd('skill.update', { name: 'ok', sourcePath: 'etc/hosts' }), { code: -32004 })
    await assert.rejects(cmd('skill.update', { name: 'ok', sourcePath: '/etc/hosts' }), /SKILL.md/)
    const broken = packageDir(join(n.test.directory, 'broken'), { 'notes.md': 'no main doc' })
    await assert.rejects(cmd('skill.update', { name: 'ok', sourcePath: broken }), /SKILL.md/)
    const linked = join(n.test.directory, 'linked')
    mkdirSync(linked, { recursive: true })
    writeFileSync(join(linked, 'real.py'), 'x')
    symlinkSync(join(linked, 'real.py'), join(linked, 'SKILL.md'))
    await assert.rejects(cmd('skill.update', { name: 'ok', sourcePath: linked }), { code: -32602 })
    await assert.rejects(cmd('skill.read', { ref: 'missing-skill' }), { code: -32001 })
  })

  test('delete lives inside update, removes the package and audits', async (t) => {
    const n = await node(t)
    await n.host.command(operator, 'skill.update', { name: 'to-remove', text: 'x' })
    const removed = await n.host.command(session, 'skill.update', { name: 'to-remove', delete: true })
    assert.equal(removed.removed, 'to-remove')
    assert.ok(!existsSync(join(n.config.stateDir, 'skills', 'to-remove')))
    assert.equal(n.store.audits('skill_audit').findLast((a) => a.op === 'delete')?.op, 'delete')
    await assert.rejects(n.host.command(operator, 'skill.update', { name: 'to-remove', delete: true }), { code: -32001 })
    await assert.rejects(n.host.command(operator, 'skill.update', { name: 'both', text: 'x', delete: true }), /delete takes no/)
  })

  test('a ref hosted by another node is refused', async (t) => {
    const n = await node(t)
    await assert.rejects(n.host.command(operator, 'skill.read', { ref: 'sk-z:skl_nope' }), { code: -32004 })
    assert.equal((await rpc(n, null, 'mesh.skill.read', { ref: 'nope' })).data.error.code, -32601)
  })

  test('cli skill commands cover update, list, read, reinstall and remove (in-process main over IPC)', async (t) => {
    const n = await node(t)
    n.config.skills = { nodeDir: join(n.test.directory, 'node-skills') }
    const admin = join(n.config.stateDir, 'operator.json')
    const run = async (args) => JSON.parse((await cliMain([...args, '--socket', n.socket, '--admin-file', admin, '--json'])).stdout)
    const created = await run(['skill', 'update', '--name', 'cli-skill', '--description', 'CLI 技能', '--text', 'CLI 正文'])
    assert.equal(created.ref, 'node-test:skl_cli-skill')
    const listed = await run(['skill', 'list'])
    assert.ok(listed.items.some((i) => i.name === 'cli-skill' && i.description === 'CLI 技能'))
    const read = await run(['skill', 'read', 'cli-skill'])
    assert.ok(read.skillMd.includes('CLI 正文'))
    await assert.rejects(run(['skill', 'reinstall']), /--name is required/)
    const reinstall = await run(['skill', 'reinstall', '--name', 'cli-skill', '--target', 'test/*'])
    assert.deepEqual(
      reinstall.reinstalled.map((r) => r.target),
      ['test/*'],
    )
    const removed = await run(['skill', 'update', '--name', 'cli-skill', '--delete'])
    await assert.rejects(run(['skill', 'remove', 'cli-skill']), /Unknown skill command|Unknown option/)
    assert.equal(removed.removed, 'cli-skill')
    const pkgDir = packageDir(join(n.test.directory, 'rel-pkg'), { 'SKILL.md': '# Rel\n正文' })
    const pkgCreated = await run(['skill', 'update', '--name', 'rel-skill', '--package', relative(process.cwd(), pkgDir)])
    assert.equal(pkgCreated.ref, 'node-test:skl_rel-skill')
    const pkgRead = await run(['skill', 'read', 'rel-skill'])
    assert.ok(pkgRead.skillMd.includes('# Rel\n正文'))
  })

  test('multi-version creation, SemVer auto-bump, historical retention, reading specific version, and skill.rollback', async (t) => {
    const n = await node(t)
    const up1 = await n.host.command(operator, 'skill.update', { name: 'ver-skill', text: '# V1.0.0', version: '1.0.0' })
    assert.equal(up1.version, '1.0.0')
    const dir = join(n.config.stateDir, 'skills', 'ver-skill')
    assert.ok(existsSync(join(dir, '1.0.0', 'SKILL.md')))

    // Auto-bump to 1.0.1
    const up2 = await n.host.command(operator, 'skill.update', { name: 'ver-skill', text: '# V1.0.1' })
    assert.equal(up2.version, '1.0.1')
    assert.ok(existsSync(join(dir, '1.0.0', 'SKILL.md')), 'historical version 1.0.0 must be retained')
    assert.ok(existsSync(join(dir, '1.0.1', 'SKILL.md')), 'new version 1.0.1 must exist')

    // Read current version (1.0.1)
    const readCurrent = await n.host.command(operator, 'skill.read', { ref: 'ver-skill' })
    assert.equal(readCurrent.version, '1.0.1')
    assert.ok(readCurrent.skillMd.includes('# V1.0.1'))

    // Read explicit historical version (1.0.0)
    const readV1 = await n.host.command(operator, 'skill.read', { ref: 'ver-skill', version: '1.0.0' })
    assert.equal(readV1.version, '1.0.0')
    assert.ok(readV1.skillMd.includes('# V1.0.0'))
    assert.equal(readV1.packagePath, join(dir, '1.0.0'))

    // Update with explicit version 2.0.0
    const up3 = await n.host.command(operator, 'skill.update', { name: 'ver-skill', text: '# V2.0.0', version: '2.0.0' })
    assert.equal(up3.version, '2.0.0')

    // Rollback to 1.0.0
    const rb = await n.host.command(operator, 'skill.rollback', { name: 'ver-skill', version: '1.0.0' })
    assert.equal(rb.name, 'ver-skill')
    assert.equal(rb.version, '1.0.0')
    assert.equal(rb.previousVersion, '2.0.0')

    const readAfterRollback = await n.host.command(operator, 'skill.read', { ref: 'ver-skill' })
    assert.equal(readAfterRollback.version, '1.0.0')
    assert.ok(readAfterRollback.skillMd.includes('# V1.0.0'))

    // 历史版本和安装情况只在 details 时返回，平时读技能不带
    assert.equal('versions' in readAfterRollback || 'distributions' in readAfterRollback, false)
    const [listed] = (await n.host.command(operator, 'skill.list')).items
    assert.equal(listed.version, '1.0.0')
    assert.equal('distributions' in listed, false)
    const detailed = await n.host.command(operator, 'skill.read', { ref: 'ver-skill', details: true })
    assert.deepEqual(detailed.versions.map((v) => v.version).sort(), ['1.0.0', '1.0.1', '2.0.0'])
    assert.ok(Array.isArray((await n.host.command(operator, 'skill.list', { details: true })).items[0].distributions))

    const audits = n.store.audits('skill_audit')
    assert.ok(audits.some((a) => a.op === 'rollback' && a.ref === up1.ref))
  })

  test('agentMesh-meshId and agentMesh-agentId filtering and automatic native directory distribution and removal', async (t) => {
    const n = await node(t)
    const alphaDir = join(n.test.directory, 'alpha-skills')
    const coderDir = join(n.test.directory, 'coder-skills')
    n.config.skills = { targets: { alpha: alphaDir, coder: coderDir } }

    // 1. Skill targeting only alpha
    await n.host.command(operator, 'skill.update', {
      name: 'alpha-special',
      text: '# Alpha Special',
      meshIds: ['*'],
      agentIds: ['alpha'],
    })
    assert.ok(existsSync(join(alphaDir, 'alpha-special', 'SKILL.md')))
    assert.ok(!existsSync(join(coderDir, 'alpha-special')))

    // 2. Skill targeting all
    await n.host.command(operator, 'skill.update', {
      name: 'shared-skill',
      text: '# Shared for all',
      meshIds: ['*'],
      agentIds: ['*'],
    })
    assert.ok(existsSync(join(alphaDir, 'shared-skill', 'SKILL.md')))
    assert.ok(existsSync(join(coderDir, 'shared-skill', 'SKILL.md')))

    // 3. Narrow scope of shared-skill to only coder -> alpha-skills must undistribute (remove) it
    await n.host.command(operator, 'skill.update', {
      name: 'shared-skill',
      text: '# Now coder only',
      meshIds: ['*'],
      agentIds: ['coder'],
    })
    assert.ok(!existsSync(join(alphaDir, 'shared-skill')), 'alpha copy must be undistributed')
    assert.ok(existsSync(join(coderDir, 'shared-skill', 'SKILL.md')), 'coder copy must remain')

    // 4. Delete shared-skill -> coder-skills must undistribute it
    await n.host.command(operator, 'skill.update', { name: 'shared-skill', delete: true })
    assert.ok(!existsSync(join(coderDir, 'shared-skill')), 'coder copy must be removed on delete')

    const audits = n.store.audits('skill_audit')
    assert.ok(audits.some((a) => a.op === 'distribute'))
    assert.ok(audits.some((a) => a.op === 'undistribute'))
  })

  test('ownership guard protects unmanaged third-party skills in hostSkillsDir from overwrite and deletion', async (t) => {
    const n = await node(t)
    const alphaDir = join(n.test.directory, 'alpha-skills-guard')
    mkdirSync(join(alphaDir, 'third-party-skill'), { recursive: true })
    writeFileSync(join(alphaDir, 'third-party-skill', 'SKILL.md'), '# Third Party Skill\nManual install without mesh tags.')
    n.config.skills = { targets: { alpha: alphaDir } }

    // Attempt to publish a mesh skill with the same name
    await n.host.command(operator, 'skill.update', {
      name: 'third-party-skill',
      text: '# Overwrite Attempt',
      meshIds: ['*'],
      agentIds: ['*'],
    })

    // Verify that the file was NOT overwritten
    const content = readFileSync(join(alphaDir, 'third-party-skill', 'SKILL.md'), 'utf8')
    assert.equal(content, '# Third Party Skill\nManual install without mesh tags.')

    // Delete the mesh skill -> verify unmanaged skill is NOT deleted
    await n.host.command(operator, 'skill.update', { name: 'third-party-skill', delete: true })
    assert.ok(existsSync(join(alphaDir, 'third-party-skill', 'SKILL.md')), 'unmanaged skill must not be deleted')
  })

  test('secondary topology transparently delegates list, read, update, rollback to central store', async (t) => {
    const mac = await node(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const cloudAlphaDir = join(mac.test.directory, 'cloud-alpha-skills')
    const cloud = await node(t, {
      config: {
        nodeId: 'cloud-primary',
        alias: 'cloud',
        peers: { 'mac-primary': { alias: 'mac', baseUrl: mac.http.url, secretEnv: 'TEST_TOKEN' } },
        topology: { primary: 'mac' },
        skills: { targets: { alpha: cloudAlphaDir } },
      },
    })
    link(cloud, 'mac', mac)
    link(mac, 'cloud', cloud)

    // 1. Update from proxy (cloud) -> written to mac
    const up = await cloud.host.command(operator, 'skill.update', {
      name: 'proxy-skill',
      text: '# Created via Proxy',
      version: '1.0.0',
      meshIds: ['*'],
      agentIds: ['*'],
    })
    assert.equal(up.name, 'proxy-skill')
    assert.ok(existsSync(join(mac.config.stateDir, 'skills', 'proxy-skill', '1.0.0', 'SKILL.md')), 'stored on central mac store')
    assert.ok(existsSync(join(cloudAlphaDir, 'proxy-skill', 'SKILL.md')), 'distributed on local cloud node')

    // 2. List from proxy (cloud)
    const list = await cloud.host.command(operator, 'skill.list')
    assert.ok(list.items.some((i) => i.name === 'proxy-skill'))

    // 3. Read from proxy (cloud)
    const read = await cloud.host.command(operator, 'skill.read', { ref: 'proxy-skill' })
    assert.equal(read.name, 'proxy-skill')
    assert.ok(read.skillMd.includes('# Created via Proxy'))
    assert.equal(read.files.find((f) => f.path === 'SKILL.md').content, undefined, '正文只在 skillMd 里返回一份')

    // 4. Update next version from proxy
    await cloud.host.command(operator, 'skill.update', {
      name: 'proxy-skill',
      text: '# Proxy V1.0.1',
    })
    const read2 = await cloud.host.command(operator, 'skill.read', { ref: 'proxy-skill' })
    assert.equal(read2.version, '1.0.1')

    // 5. Rollback from proxy
    const rb = await cloud.host.command(operator, 'skill.rollback', { name: 'proxy-skill', version: '1.0.0' })
    assert.equal(rb.version, '1.0.0')
    const readAfterRb = await cloud.host.command(operator, 'skill.read', { ref: 'proxy-skill' })
    assert.equal(readAfterRb.version, '1.0.0')
    // 读取经代理不写审计（心跳读取不落库），写操作的审计只在中心库记录
    const proxyAudits = cloud.store.audits('skill_audit').filter((x) => x.op === 'remote-bridge')
    assert.equal(proxyAudits.length, 0, 'proxy reads must not write remote-bridge audit')
  })
}

// ===== skill-frontmatter =====
{
  // 表驱动覆盖手写 frontmatter 子集的各种边界：空值、引号、JSON/逗号列表、
  // dash 列表、注释行、CRLF、特殊字符、多行形态。
  test('parseFrontmatter table: document shapes', () => {
    const cases = [
      [null, { frontmatter: {}, body: '' }],
      [undefined, { frontmatter: {}, body: '' }],
      [123, { frontmatter: {}, body: '' }],
      ['', { frontmatter: {}, body: '' }],
      ['# No frontmatter\nplain body', { frontmatter: {}, body: '# No frontmatter\nplain body' }],
      ['---\nkey: value\n---\nbody text', { frontmatter: { key: 'value' }, body: 'body text' }],
      ['---\nkey: value\n---\n\nbody after blank', { frontmatter: { key: 'value' }, body: '\nbody after blank' }],
      ['---\nkey: value\n---', { frontmatter: { key: 'value' }, body: '' }],
      ['---\n---\nbody', { frontmatter: {}, body: '---\n---\nbody' }],
      ['---\n\n---\nbody', { frontmatter: {}, body: 'body' }],
      ['---\r\nkey: value\r\n---\r\nbody', { frontmatter: { key: 'value' }, body: 'body' }],
      [' ---\nkey: v\n---\nbody', { frontmatter: {}, body: ' ---\nkey: v\n---\nbody' }],
      ['---\nkey: v\n---\nbody\n---\ntrailer', { frontmatter: { key: 'v' }, body: 'body\n---\ntrailer' }],
    ]
    for (const [input, expected] of cases) assert.deepEqual(parseFrontmatter(input), expected, `parseFrontmatter(${JSON.stringify(input)})`)
  })

  test('parseFrontmatter table: scalar, quoted, empty and special-character values', () => {
    const cases = [
      ['---\ndescription: 演示技能\n---\nx', { description: '演示技能' }],
      ['---\nd: "quoted value"\n---\nx', { d: 'quoted value' }],
      ["---\nd: 'single quoted'\n---\nx", { d: 'single quoted' }],
      ['---\nkey:\n---\nx', { key: '' }],
      ['---\nkey: a: b: c\n---\nx', { key: 'a: b: c' }],
      ['---\nagentMesh-meshId: mac-primary\n---\nx', { 'agentMesh-meshId': 'mac-primary' }],
      ['---\nkey : spaced key\n---\nx', { key: 'spaced key' }],
      ['---\nversion: 1.2.3\ncount: 42\nflag: true\n---\nx', { version: '1.2.3', count: '42', flag: 'true' }],
      ['---\nkey: 值：全角冒号\n---\nx', { key: '值：全角冒号' }],
      ['---\nkey: "unclosed\n---\nx', { key: '"unclosed' }],
      ['---\nkey: ""\n---\nx', { key: '' }],
    ]
    for (const [input, expected] of cases) assert.deepEqual(parseFrontmatter(input).frontmatter, expected, `frontmatter of ${JSON.stringify(input)}`)
  })

  test('parseFrontmatter table: JSON arrays, fallback lists, dash lists, comments', () => {
    const cases = [
      ['---\ntags: ["a","b"]\n---\nx', { tags: ['a', 'b'] }],
      ['---\ntags: [a, b, c]\n---\nx', { tags: ['a', 'b', 'c'] }],
      ['---\ntags: [\'a\', "b"]\n---\nx', { tags: ['a', 'b'] }],
      ['---\ntags: []\n---\nx', { tags: [] }],
      ['---\ntags: [1, 2, 3]\n---\nx', { tags: [1, 2, 3] }],
      ['---\ntags:\n  - alpha\n  - beta\n---\nx', { tags: ['alpha', 'beta'] }],
      ['---\ntags:\n- "quoted-item"\n- plain\n---\nx', { tags: ['quoted-item', 'plain'] }],
      ['---\n# a comment line\nkey: v\n# another\n---\nx', { key: 'v' }],
      ['---\n\nkey: v\n\n---\nx', { key: 'v' }],
      ['---\nnot-a-key-value\nkey: v\n---\nx', { key: 'v' }],
      ['---\ntags:\n- one\nnext: v\n---\nx', { tags: ['one'], next: 'v' }],
    ]
    for (const [input, expected] of cases) assert.deepEqual(parseFrontmatter(input).frontmatter, expected, `frontmatter of ${JSON.stringify(input)}`)
  })

  test('injectFrontmatter table: inject, merge, skip nullish, preserve body', () => {
    const cases = [
      ['# Doc\nbody', { version: '1.0.0' }, '---\nversion: 1.0.0\n---\n# Doc\nbody'],
      ['---\na: 1\n---\nbody', { b: 'x' }, '---\na: 1\nb: x\n---\nbody'],
      ['---\na: 1\n---\nbody', { a: 2, dropMe: null, skipMe: undefined }, '---\na: 2\n---\nbody'],
      ['body', { list: ['*', 'mac/dsh'] }, '---\nlist: ["*","mac/dsh"]\n---\nbody'],
      ['body', {}, '---\n---\nbody'],
      ['---\na: 1\n---\n\nbody', { b: 2 }, '---\na: 1\nb: 2\n---\nbody'],
    ]
    for (const [md, fields, expected] of cases)
      assert.equal(injectFrontmatter(md, fields), expected, `injectFrontmatter(${JSON.stringify(md)}, ${JSON.stringify(fields)})`)
  })

  test('normalizeTags table: strings, arrays, JSON, edge cases', () => {
    const cases = [
      [undefined, []],
      [null, []],
      [123, []],
      [{}, []],
      [NaN, []],
      [[], []],
      [
        ['a', 'b'],
        ['a', 'b'],
      ],
      [
        [' a ', ' b '],
        ['a', 'b'],
      ],
      [
        [1, 2],
        ['1', '2'],
      ],
      [
        ['a', '', 'b'],
        ['a', 'b'],
      ],
      ['', []],
      ['   ', []],
      ['a,b', ['a', 'b']],
      ['a, b ,', ['a', 'b']],
      ["'a','b'", ['a', 'b']],
      ['"a",b', ['a', 'b']],
      ['["a","b"]', ['a', 'b']],
      ['[1,2]', ['1', '2']],
      [' [ "x" ] ', ['x']],
      ['[broken', ['[broken']],
      ['single', ['single']],
      ['*', ['*']],
    ]
    for (const [input, expected] of cases) assert.deepEqual(normalizeTags(input), expected, `normalizeTags(${JSON.stringify(input)})`)
  })
}

// ===== skill-semver =====
{
  // 表驱动覆盖 SEMVER 正则的宽松子集边界：prerelease/build 段只校验字符集，
  // 不拒绝空标识符与前导零。
  test('isValidSemver table: valid inputs', () => {
    const valid = [
      '0.0.0',
      '1.0.0',
      '1.2.3',
      '10.20.30',
      ' 1.2.3 ',
      '\t2.0.0\n',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-x-y-z.-',
      '1.0.0+build.5',
      '1.0.0-rc.1+build.5',
      '1.0.0-alpha..1',
    ]
    for (const v of valid) assert.ok(isValidSemver(v), `expected valid: ${JSON.stringify(v)}`)
  })

  test('isValidSemver table: invalid inputs', () => {
    const invalid = [
      '',
      '   ',
      '1',
      '1.0',
      '1.0.0.0',
      'v1.0.0',
      '01.2.3',
      '1.02.3',
      '1.2.03',
      '-1.0.0',
      '1.2.3-',
      '1.2.3+',
      '1.2.3-alpha/beta',
      '1.2.3 build',
      '1.2.3+build x',
      null,
      undefined,
      123,
      1.5,
      {},
      {},
      [],
      ['1.0.0'],
      NaN,
    ]
    for (const v of invalid) assert.equal(isValidSemver(v), false, `expected invalid: ${JSON.stringify(v)}`)
  })

  test('bumpPatch table', () => {
    const cases = [
      ['1.2.3', '1.2.4'],
      ['0.0.9', '0.0.10'],
      [' 2.3.4 ', '2.3.5'],
      ['1.2.3-alpha', '1.2.4-alpha'],
      ['1.2.3+build', '1.2.4+build'],
      ['1.2.3-rc.1+build.5', '1.2.4-rc.1+build.5'],
      ['x', '1.0.1'],
      ['', '1.0.1'],
      ['1.2', '1.0.1'],
      [null, '1.0.1'],
      [undefined, '1.0.1'],
      [123, '1.0.1'],
      ['01.2.3', '01.2.4'],
    ]
    for (const [input, expected] of cases) assert.equal(bumpPatch(input), expected, `bumpPatch(${JSON.stringify(input)})`)
  })

  test('SEMVER regex is the frozen literal', () => {
    assert.equal(SEMVER.source, '^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$')
  })
}

// ===== skill-validate =====
{
  // provenance: synthetic nodes; 技能写入校验与控制台读文件。
  const dirs = (n, ...ids) => Object.fromEntries(ids.map((id) => [id, join(n.test.directory, `${id}-skills`)]))
  const pair = async (t) => {
    const a = await node(t, { config: { nodeId: 'sv-a', alias: 'a' } }),
      b = await node(t, { config: { nodeId: 'sv-b', alias: 'b' } })
    link(a, 'b', b)
    delete a.config.peers.peer
    a.config.skills = { targets: dirs(a, 'codex', 'alpha') }
    b.config.skills = { targets: dirs(b, 'dsh', 'coder') }
    return { a, b }
  }

  test('node() reports sorted skillTargets and skillTargets() distinguishes local, peer and unknown', async (t) => {
    const { a, b } = await pair(t)
    assert.deepEqual((await a.ctx.meshDirectory.node()).mesh.skillTargets, ['alpha', 'codex'])
    const bare = await node(t)
    assert.deepEqual((await bare.ctx.meshDirectory.node()).mesh.skillTargets, [])
    // 本地：nodeId 与 alias 指向同一集合
    let m = a.ctx.meshDirectory.skillTargets()
    assert.deepEqual([...m.get('sv-a')], ['alpha', 'codex'])
    assert.equal(m.get('sv-a'), m.get('a'))
    // 对端尚未探测：未知
    assert.equal(m.get('sv-b'), null)
    assert.equal(m.get('b'), null)
    await a.ctx.meshDirectory.observe('sv-b')
    m = a.ctx.meshDirectory.skillTargets()
    assert.deepEqual([...m.get('sv-b')].sort(), ['coder', 'dsh'])
    assert.equal(m.get('b'), m.get('sv-b'))
    // 对端没有该字段：未知
    const wire = await b.ctx.meshDirectory.node()
    delete wire.mesh.skillTargets
    a.host.peer.rpc = async () => wire
    await a.ctx.meshDirectory.observe('sv-b')
    assert.equal(a.ctx.meshDirectory.skillTargets().get('sv-b'), null)
    // 该字段不外泄到 agents.list 的 mesh
    assert.ok((await a.ctx.meshDirectory.list(operator)).agents.every((x) => !('skillTargets' in x.mesh)))
  })

  test('update rejects newly added unknown scope tags and lists available forms', async (t) => {
    const { a } = await pair(t)
    await a.ctx.meshDirectory.observe('sv-b')
    const up = (args) => a.host.command(operator, 'skill.update', { name: 'scoped', text: '# s', ...args })
    await assert.rejects(up({ agentIds: ['b/claude', 'b/dsh', 'a/*', 'codex'] }), (e) => {
      assert.equal(e.code, -32602)
      assert.match(e.message, /^Unknown skill target tags: b\/claude\. Available: /)
      assert.match(e.message, /a\/\{alpha,codex\}/)
      assert.match(e.message, /b\/\{coder,dsh\}/)
      return true
    })
    await assert.rejects(up({ meshIds: ['nope'] }), /Unknown skill target tags: nope/)
    await assert.rejects(up({ agentIds: ['ghost-node/*'] }), /ghost-node\/\*/)
    await assert.rejects(up({ agentIds: ['claude'] }), /Unknown skill target tags: claude/)
    // 合法写法
    await up({ meshIds: ['*', 'a', 'sv-b'], agentIds: ['*', 'a/codex', 'sv-b/dsh', 'b/*', 'coder'] })
    // frontmatter 里的标签同样校验
    await assert.rejects(a.host.command(operator, 'skill.update', { name: 'fm', text: '---\nagentMesh-agentId: [b/claude]\n---\n# x' }), /b\/claude/)
    // 校验失败不留数据
    await assert.rejects(a.host.command(operator, 'skill.read', { ref: 'fm' }), { code: -32001 })
  })

  test('existing invalid tags do not block unrelated updates; only new tags are checked', async (t) => {
    const n = await node(t)
    n.config.skills = { targets: dirs(n, 'alpha') }
    await n.host.command(operator, 'skill.update', { name: 'legacy', text: 'v1', agentIds: ['alpha'] })
    n.config.skills = { targets: dirs(n, 'codex') } // alpha 不再是已知目标，已有标签变成「无效」
    const r = await n.host.command(operator, 'skill.update', { name: 'legacy', text: 'v2' })
    assert.equal(r.version, '1.0.1')
    await n.host.command(operator, 'skill.update', { name: 'legacy', text: 'v3', agentIds: ['alpha'] }) // 重申已有标签放行
    await assert.rejects(
      n.host.command(operator, 'skill.update', { name: 'legacy', text: 'v4', agentIds: ['alpha', 'test/claude'] }),
      /Unknown skill target tags: test\/claude\./,
    )
  })

  test('unknown (null) peer targets let tags through; delete, rollback and unconfigured library skip validation', async (t) => {
    const { a } = await pair(t) // 未探测 b：集合为 null
    const up = (args) => a.host.command(operator, 'skill.update', { name: 'lenient', text: '# l', ...args })
    await up({ agentIds: ['b/anything', 'sv-b/whatever', 'anything-bare'] })
    await assert.rejects(up({ agentIds: ['a/claude'] }), /a\/claude/) // 本节点集合已知，仍然拒绝
    await assert.rejects(up({ agentIds: ['zzz/claude'] }), /zzz\/claude/) // 节点本身未知
    await up({ agentIds: ['*'] })
    const r = await a.host.command(operator, 'skill.rollback', { name: 'lenient', version: '1.0.0' })
    assert.equal(r.version, '1.0.0')
    assert.equal((await a.host.command(operator, 'skill.update', { name: 'lenient', delete: true })).removed, 'lenient')
    assert.equal(new SkillLibrary(a.c, a.store, a.host.peer).knownTargets, undefined)
  })

  test('update and rollback report targets blocked by same-name unmanaged directories as skipped', async (t) => {
    const n = await node(t)
    const d = dirs(n, 'alpha', 'codex')
    n.config.skills = { targets: d }
    mkdirSync(join(d.alpha, 'taken'), { recursive: true })
    writeFileSync(join(d.alpha, 'taken', 'SKILL.md'), '# manual')
    const up = await n.host.command(operator, 'skill.update', { name: 'taken', text: '# one' })
    assert.deepEqual(up.skipped, [{ target: 'test/alpha', path: join(d.alpha, 'taken') }])
    const up2 = await n.host.command(operator, 'skill.update', { name: 'taken', text: '# two' })
    assert.equal(up2.skipped.length, 1)
    const rb = await n.host.command(operator, 'skill.rollback', { name: 'taken', version: '1.0.0' })
    assert.deepEqual(rb.skipped, [{ target: 'test/alpha', path: join(d.alpha, 'taken') }])
    // 没有被挡住的目标时不带 skipped 键
    const clean = await n.host.command(operator, 'skill.update', { name: 'free', text: '# free' })
    assert.ok(!('skipped' in clean))
  })

  test('proxy node reports its own skipped; tags are validated by the central library', async (t) => {
    const central = await node(t, { config: { nodeId: 'sv-central', alias: 'central' } })
    const edge = await node(t, { config: { nodeId: 'sv-edge', alias: 'edge' } })
    link(edge, 'central', central, 'one')
    link(central, 'edge', edge, 'one')
    central.config.skills = { targets: dirs(central, 'alpha') }
    const d = dirs(edge, 'codex')
    edge.config.skills = { targets: d }
    edge.config.topology = { role: 'secondary', primary: 'sv-central' }
    mkdirSync(join(d.codex, 'proxied'), { recursive: true })
    writeFileSync(join(d.codex, 'proxied', 'SKILL.md'), '# manual')
    await central.ctx.meshDirectory.list({})
    await assert.rejects(
      edge.host.command(operator, 'skill.update', { name: 'proxied', text: '# p', agentIds: ['edge/claude'] }),
      /Unknown skill target tags: edge\/claude/,
    )
    const r = await edge.host.command(operator, 'skill.update', { name: 'proxied', text: '# p', agentIds: ['edge/codex'] })
    assert.deepEqual(r.skipped, [{ target: 'edge/codex', path: join(d.codex, 'proxied') }])
  })

  test('observe skills file reads one text file and rejects non-manifest paths, binaries and oversize', async (t) => {
    const n = await node(t)
    const pkg = join(n.test.directory, 'pkg')
    mkdirSync(join(pkg, 'scripts'), { recursive: true })
    mkdirSync(join(pkg, 'refs'), { recursive: true })
    writeFileSync(join(pkg, 'SKILL.md'), '# P\nbody')
    writeFileSync(join(pkg, 'scripts', 'run.py'), 'print(1)')
    writeFileSync(join(pkg, 'refs', 'n.md'), '参考')
    writeFileSync(join(pkg, 'refs', 'big.md'), 'x'.repeat(256 * 1024 + 1))
    writeFileSync(join(pkg, 'refs', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
    await n.host.command(operator, 'skill.update', { name: 'pkg', sourcePath: pkg })
    const q = (p) => n.host.observation.local('skills', { name: 'pkg', ...p })
    const md = await q({ file: 'SKILL.md' })
    assert.equal(md.name, 'pkg')
    assert.equal(md.version, '1.0.0')
    assert.equal(md.path, 'SKILL.md')
    assert.equal(md.mediaType, 'text/markdown')
    assert.ok(md.text.includes('# P\nbody'))
    assert.equal(md.bytes, Buffer.byteLength(md.text))
    assert.equal((await q({ file: 'refs/n.md' })).text, '参考')
    assert.equal((await q({ file: 'refs/n.md', version: '1.0.0' })).version, '1.0.0')
    for (const bad of ['../../etc/passwd', '/etc/passwd', 'scripts/../SKILL.md', 'nope.md', 'refs', '.mesh-skill.json'])
      await assert.rejects(q({ file: bad }), { code: -32602 }, bad)
    assert.equal((await q({ file: 'scripts/run.py' })).text, 'print(1)') // octet-stream 但内容是文本
    await assert.rejects(q({ file: 'refs/logo.png' }), (e) => e.code === -32602 && /Not a text file/.test(e.message))
    await assert.rejects(q({ file: 'refs/big.md' }), (e) => e.code === -32602 && /256 KiB/.test(e.message))
    await assert.rejects(n.host.observation.local('skills', { file: 'SKILL.md' }), { code: -32602 })
  })

  test('observe skills file refuses .env* files even when they are in the manifest', async (t) => {
    const n = await node(t)
    const pkg = join(n.test.directory, 'envpkg')
    mkdirSync(join(pkg, 'cfg'), { recursive: true })
    writeFileSync(join(pkg, 'SKILL.md'), '# E')
    writeFileSync(join(pkg, '.env'), 'TOKEN=secret')
    writeFileSync(join(pkg, 'cfg', '.env.local'), 'K=v')
    await n.host.command(operator, 'skill.update', { name: 'envpkg', sourcePath: pkg })
    for (const f of ['.env', 'cfg/.env.local'])
      await assert.rejects(
        n.host.observation.local('skills', { name: 'envpkg', file: f }),
        (e) => e.code === -32602 && /may contain secrets/.test(e.message),
        f,
      )
    assert.equal((await n.host.observation.local('skills', { name: 'envpkg', file: 'SKILL.md' })).text.includes('# E'), true)
  })

  test('consoleQuery treats skills file as a single-node detail query', async (t) => {
    const n = await node(t)
    await n.host.command(operator, 'skill.update', { name: 'doc', text: '# d' })
    await assert.rejects(n.host.observation.query(operator, { mesh: 'all', section: 'skills', name: 'doc', file: 'SKILL.md' }), /Select one mesh/)
    const r = await n.host.observation.query(operator, { mesh: n.config.nodeId, section: 'skills', name: 'doc', file: 'SKILL.md' })
    assert.ok(JSON.stringify(r).includes('# d'))
  })
}
