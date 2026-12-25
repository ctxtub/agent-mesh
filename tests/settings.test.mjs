import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { Store } from '@agent-mesh/store'
import { checkConfigFile } from '../apps/cli/lib/daemon.js'
import { parseSettingsCommand } from '../apps/cli/lib/library.js'
import { SettingsLibrary } from '../packages/collab/library/lib/settings/library.js'
import { BEGIN, END, findSection, removeSection, sectionBody, setSection } from '../packages/collab/library/lib/settings/section.js'
import { validateConfig } from './config.mjs'
import { fixturePlugins, hostPlugins, link, node, operator, pluginResolver, tmpRoot, until } from './helpers.mjs'

// provenance: synthetic Markdown in the native user-level filenames and Mesh marker format.
const markdown = (heading) => `## ${heading}\n\n- 在新会话读取共享记忆。\n`
const marked = (text) => `${BEGIN}\n${text}${END}\n`

test('Mesh 段新建、追加、替换、移除，原样保留外部字节和结尾', () => {
  const add = (file, text) => {
    const section = findSection(file)
    return setSection(file, section, sectionBody(text, section.newline))
  }
  assert.equal(add(Buffer.alloc(0), '说明').toString(), marked('说明\n'))
  for (const [original, separator] of [
    ['原文', '\n\n'],
    ['原文\n', '\n'],
    ['原文\n\n', ''],
    ['原文\r\n', '\r\n'],
  ]) {
    const bytes = Buffer.from(original)
    const inserted = add(bytes, '说明')
    assert.equal(inserted.toString().startsWith(original + separator + BEGIN), true)
    assert.equal(findSection(inserted).kind, 'section')
  }
  const before = Buffer.concat([Buffer.from([0xff]), Buffer.from(' 用户原文\r\n\r\n')])
  const after = Buffer.from('\r\n用户后缀\r\n\r\n')
  const source = Buffer.concat([before, Buffer.from(`${BEGIN}\r\n旧内容\r\n${END}\r\n`), after])
  const replaced = add(source, '新正文\n第二行')
  assert.deepEqual(replaced, Buffer.concat([before, Buffer.from(`${BEGIN}\r\n新正文\r\n第二行\r\n${END}\r\n`), after]))
  assert.deepEqual(removeSection(replaced, findSection(replaced)), Buffer.concat([before, after]))
  const noFinalNewline = Buffer.from(`${BEGIN}\n旧正文\n${END}`)
  assert.equal(add(noFinalNewline, '新正文').toString(), `${BEGIN}\n新正文\n${END}`)
})

test('标记不成对、多对、首尾颠倒和改变格式都识别为漂移', () => {
  for (const input of [BEGIN, END, `${END}\n${BEGIN}\n`, marked('一\n') + marked('二\n'), ` ${BEGIN}\n${END}\n`]) {
    const section = findSection(Buffer.from(input))
    assert.equal(section.kind, 'malformed')
    assert.throws(() => setSection(Buffer.from(input), section, Buffer.from('新正文')), /malformed/)
  }
})

function fixture(t) {
  const root = tmpRoot()
  const paths = { one: join(root, '.codex', 'AGENTS.md'), two: join(root, '.dsh', 'AGENTS.md') }
  const store = new Store(':memory:')
  const c = { nodeId: 'settings-test', alias: 'local', stateDir: root, settings: { targets: Object.keys(paths) } }
  const library = new SettingsLibrary(
    c,
    store,
    null,
    (agent) => paths[agent],
    () => new Map([['local', new Set(Object.keys(paths))]]),
    atomicWrite,
  )
  t.after(async () => {
    await library.distribution.close()
    store.close()
  })
  return { library, paths, store }
}

test('版本历史、范围与删除只移除匹配的托管段', async (t) => {
  const { library, paths, store } = fixture(t)
  assert.equal(await library.readShared(), undefined)
  mkdirSync(dirname(paths.one), { recursive: true })
  const user = '# 用户原文\r\n\r\n'
  writeFileSync(paths.one, user)
  chmodSync(paths.one, 0o640)
  const first = await library.update({ text: markdown('第一版') })
  assert.equal(first.version, '1.0.0')
  assert.equal(readFileSync(paths.two, 'utf8'), marked(markdown('第一版')))
  assert.equal(readFileSync(`${paths.one}.agent-mesh.bak`, 'utf8'), user)
  assert.equal(statSync(`${paths.one}.agent-mesh.bak`).mode & 0o777, 0o600)
  assert.equal(statSync(paths.one).mode & 0o777, 0o640)
  assert.deepEqual(
    (await library.observe()).installations.map((entry) => entry.status),
    ['synced', 'synced'],
  )
  assert.equal((await library.update({ text: markdown('第二版'), agentIds: ['one'] })).version, '1.0.1')
  assert.equal(existsSync(paths.two), false)
  assert.equal((await library.readShared('1.0.0')).text, markdown('第一版'))
  assert.deepEqual(
    (await library.observe()).installations.map((entry) => entry.agent),
    ['one'],
  )
  await library.rollback('1.0.0')
  assert.equal(existsSync(paths.two), true)
  assert.equal((await library.update({ text: markdown('第三版') })).version, '1.0.2')
  await library.update({ delete: true })
  assert.equal(readFileSync(paths.one, 'utf8'), user)
  assert.equal(existsSync(paths.two), false)
  assert.equal(await library.readShared(), undefined)
  assert.deepEqual(
    store
      .audits('settings_audit')
      .filter(({ op }) => ['create', 'overwrite', 'rollback', 'delete'].includes(op))
      .map(({ op }) => op),
    ['create', 'overwrite', 'rollback', 'overwrite', 'delete'],
  )
})

test('本地漂移跨中心更新和删除保留，显式重装恢复完整段或清除失去资格的段', async (t) => {
  const { library, paths, store } = fixture(t)
  await library.update({ text: markdown('第一版') })
  const changed = marked(markdown('本机修改'))
  writeFileSync(paths.one, changed)
  assert.deepEqual(
    (await library.distribution.sync()).skipped.map(({ status }) => status),
    ['drifted'],
  )
  assert.equal((await library.observe()).installations.find(({ agent }) => agent === 'one').status, 'drifted')
  assert.equal((await library.update({ text: markdown('第二版'), agentIds: ['two'] })).skipped[0].status, 'drifted')
  assert.equal(readFileSync(paths.one, 'utf8'), changed)
  assert.equal((await library.distribution.sync('settings-test/one', true)).undistributed[0].reason, 'scope-mismatch')
  assert.equal(existsSync(paths.one), false)

  writeFileSync(paths.two, changed)
  await library.update({ text: markdown('第三版') })
  assert.equal((await library.distribution.sync('local/two', true)).distributed[0].version, '1.0.2')
  assert.equal(readFileSync(paths.two, 'utf8'), marked(markdown('第三版')))
  writeFileSync(paths.two, changed)
  await library.update({ delete: true })
  assert.equal(readFileSync(paths.two, 'utf8'), changed)
  assert.equal((await library.distribution.sync('local/two', true)).undistributed[0].reason, 'deleted')
  assert.equal(existsSync(paths.two), false)
  assert.deepEqual(
    store
      .audits('settings_audit')
      .filter(({ op }) => op === 'drift' || op === 'reinstall')
      .map(({ op }) => op),
    ['drift', 'reinstall', 'drift', 'reinstall', 'drift', 'reinstall'],
  )
  await assert.rejects(library.distribution.sync('other/one', true), { code: -32602 })
})

test('歧义标记连显式重装也保留，避免覆盖可能属于用户的内容', async (t) => {
  const { library, paths } = fixture(t)
  await library.update({ text: markdown('第一版') })
  const malformed = marked('一\n') + marked('二\n')
  writeFileSync(paths.one, malformed)
  assert.equal((await library.distribution.sync('local/one', true)).skipped[0].status, 'drifted')
  assert.equal(readFileSync(paths.one, 'utf8'), malformed)
  writeFileSync(paths.one, '# 用户移除了托管段\n')
  assert.equal((await library.distribution.sync('local/one', true)).distributed[0].version, '1.0.0')
  assert.match(readFileSync(paths.one, 'utf8'), /^# 用户移除了托管段\n\n<!--/)
})

test('同一说明文件服务多个 Agent 时，缩小范围不卸载仍在使用的段', async (t) => {
  const { library, paths } = fixture(t)
  paths.two = paths.one
  await library.update({ text: markdown('共享') })
  assert.equal((await library.observe()).installations.length, 2)
  await library.update({ text: markdown('保留'), agentIds: ['two'] })
  assert.equal(readFileSync(paths.one, 'utf8'), marked(markdown('保留')))
  assert.deepEqual(
    (await library.observe()).installations.map(({ agent }) => agent),
    ['two'],
  )
  await library.update({ delete: true })
  assert.equal(existsSync(paths.one), false)
})

test('校验正文、版本和范围，拒绝标记与明显字面凭据', async (t) => {
  const { library } = fixture(t)
  for (const args of [
    { text: ' \n' },
    { text: '一'.repeat(24000) },
    { text: BEGIN },
    { text: `正文\r${END}` },
    { text: 'API_KEY=synthetic-literal-1234' },
    { text: 'Authorization: Bearer synthetic-test-1234' },
    { text: '正文', version: 'over' },
    { text: '正文', agentIds: ['unknown'] },
    { delete: true, text: '正文' },
  ])
    await assert.rejects(library.update(args), { code: -32602 })
  assert.equal((await library.update({ text: '用 ${API_KEY} 取配置变量。' })).version, '1.0.0')
  await assert.rejects(library.update({ text: '正文', version: '1.0.0' }), /already exists/)
})

test('真实 peer RPC 与主节点观察快照贯通，CLI 解析公共工具参数', async (t) => {
  const primaryRoot = tmpRoot()
  const followerRoot = tmpRoot()
  const primary = await node(t, {
    root: primaryRoot,
    config: {
      nodeId: 'main',
      alias: 'cloud',
      topology: { primary: 'cloud' },
      peers: { secondary: { alias: 'mac', baseUrl: 'http://127.0.0.1:9', secretEnv: 'TEST_TOKEN' } },
      settings: { targets: ['one'] },
    },
    plugins: { fake: { ...fixturePlugins.fake, settingsFile: () => join(primaryRoot, 'instructions', 'AGENTS.md') } },
  })
  const followerFile = join(followerRoot, 'instructions', 'AGENTS.md')
  const follower = await node(t, {
    root: followerRoot,
    config: {
      nodeId: 'secondary',
      alias: 'mac',
      topology: { primary: 'cloud' },
      peers: { main: { alias: 'cloud', baseUrl: primary.http.url, secretEnv: 'TEST_TOKEN' } },
      settings: { targets: ['one'] },
    },
    plugins: { fake: { ...fixturePlugins.fake, settingsFile: () => followerFile } },
  })
  link(follower, 'cloud', primary)
  const command = (method, args) => follower.host.command(operator, `settings.${method}`, args)
  assert.equal(parseSettingsCommand('read', undefined, { version: '1.0.0' }).method, 'settings.read')
  const update = parseSettingsCommand('update', undefined, { text: markdown('共用设定') })
  assert.equal((await follower.host.command(operator, update.method, update.args)).ref, 'main:settings_global')
  assert.equal(existsSync(join(follower.config.stateDir, 'settings')), false)
  assert.equal(readFileSync(followerFile, 'utf8'), marked(markdown('共用设定')))
  // 从节点装好以后主节点才能连上它，主节点取到的快照因此已含安装结果。
  link(primary, 'mac', follower)
  const observe = async (mesh, name) => (await mesh.host.observation.query(operator, { mesh: name, section: 'settings' })).meshes[0]
  await until(async () => (await observe(primary, 'mac')).sync?.online)
  const plain = await primary.host.command(operator, 'settings.read')
  assert.equal(plain.text, markdown('共用设定'))
  assert.equal('versions' in plain || 'installations' in plain, false, '默认不带历史版本和安装情况')
  const read = await primary.host.command(operator, 'settings.read', { details: true })
  assert.equal(read.versions.length, 1)
  assert.deepEqual(read.installations.map(({ targetAgentId }) => targetAgentId).sort(), ['cloud/one', 'mac/one'])
  for (const [mesh, name] of [
    [primary, 'mac'],
    [follower, 'mac'],
    [follower, 'cloud'],
  ]) {
    const observation = await observe(mesh, name)
    assert.equal(observation.ok, true, observation.error)
    assert.equal(observation.result.current.text, markdown('共用设定'))
    assert.equal(observation.result.installations[0].status, 'synced')
    assert.doesNotMatch(JSON.stringify(observation), /installedHash|user content/)
  }
  await command('update', { text: markdown('共用第二版') })
  await command('rollback', { version: '1.0.0' })
  assert.equal((await command('read')).text, markdown('共用设定'))
})

test('插件路径默认及覆盖与 config check 分发目标校验', () => {
  const home = homedir()
  const override = join(home, 'override')
  const claude = { host: 'claude-code' }
  assert.equal(hostPlugins.caller.settingsFile(claude, {}), join(home, '.claude', 'CLAUDE.md'))
  assert.equal(hostPlugins.caller.settingsFile(claude, { CLAUDE_CONFIG_DIR: override }), join(override, 'CLAUDE.md'))
  assert.equal(hostPlugins.caller.settingsFile({}, {}), undefined)
  assert.equal(hostPlugins.t3.settingsFile({ host: 'codex' }, {}), join(home, '.codex', 'AGENTS.md'))
  assert.equal(hostPlugins.t3.settingsFile({ host: 'codex' }, { CODEX_HOME: override }), join(override, 'AGENTS.md'))
  assert.equal(hostPlugins.t3.settingsFile({ host: 'acp' }, {}), undefined)
  assert.equal(hostPlugins.t3.settingsFile({ host: 'dsh' }, {}), join(home, '.dsh', 'AGENTS.md'))
  assert.equal(hostPlugins.t3.settingsFile({ host: 'dsh' }, { DSH_HOME: '~/override' }), join(override, 'AGENTS.md'))

  const root = tmpRoot()
  const path = join(root, 'mesh.json')
  const config = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'settings-config',
    alias: 'settings-test',
    stateDir: join(root, 'state'),
    listen: { host: '127.0.0.1', port: 0 },
    agents: {
      codex: { plugin: 't3', host: 'codex', connector: 'codex', t3ProjectId: 'workspace', t3InstanceId: 'codex', runtimeMode: 'auto' },
    },
  }
  writeFileSync(join(root, 'mesh.env'), `CODEX_HOME=${override}\n`, { mode: 0o600 })
  const check = (targets) => {
    writeFileSync(path, JSON.stringify({ ...config, settings: { targets } }))
    return checkConfigFile(path)
  }
  assert.equal(check(['codex']).ok, true, JSON.stringify(check(['codex'])))
  assert.equal(
    check(['codex']).warnings.some((warning) => warning.includes('CODEX_HOME')),
    false,
  )
  assert.throws(
    () =>
      validateConfig({ ...config, agents: { one: { plugin: 'fake', cwd: root } }, settings: { targets: ['one'] } }, process.env, { plugins: pluginResolver() }),
    /does not support global settings/,
  )
  assert.match(check(['nobody']).errors.join(' '), /settings.targets contains unknown agent/)
  assert.match(check('codex').errors.join(' '), /settings.targets must be an array/)
  writeFileSync(path, JSON.stringify({ ...config, agents: { one: { ...config.agents.codex, host: 'nohost' } } }))
  assert.match(checkConfigFile(path).errors.join(' '), /Unsupported T3 host: nohost/)
})

test('设定同步清理退网 Agent 记录，保留同一文件中当前 Agent 的分发', async (t) => {
  const { library, paths, store } = fixture(t)
  const orphan = paths.two
  paths.two = paths.one
  await library.update({ text: markdown('共享') })
  store.put('settings-installations', orphan, { agents: ['retired'], drifted: true })
  mkdirSync(dirname(orphan), { recursive: true })
  writeFileSync(orphan, '旧宿主文件')
  library.c.agents = { two: {} }
  library.c.settings.targets = ['two']

  const report = await library.distribution.sync()
  assert.deepEqual(report.skipped, [])
  assert.deepEqual(report.undistributed.map(({ target, reason }) => [target, reason]).sort(), [
    ['local/one', 'agent-removed'],
    ['local/retired', 'agent-removed'],
  ])
  assert.deepEqual(store.get('settings-installations', paths.one).agents, ['two'])
  assert.equal(store.get('settings-installations', orphan), undefined)
  assert.equal(readFileSync(orphan, 'utf8'), '旧宿主文件')
  assert.equal(readFileSync(paths.one, 'utf8'), marked(markdown('共享')))
  assert.equal(store.audits('settings_audit').filter(({ event }) => event.reason === 'agent-removed').length, 2)
  assert.deepEqual((await library.distribution.sync()).undistributed, [])
})
