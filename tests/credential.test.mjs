import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CREDENTIAL_REGISTRY } from '@agent-mesh/infra/credential-registry'
import { connect } from '@agent-mesh/infra/ipc'
import { MESH_BIN, REPO_ROOT } from '@agent-mesh/infra/paths'
import { checkConfigFile, MeshNode } from '../apps/cli/lib/daemon.js'
import { manifest as environmentPlugin } from '../packages/adapter/adapter-t3/lib/manifest.js'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { cliMain, FixtureDriver, fixturePlugins, tmpRoot } from './helpers.mjs'

const exec = promisify(execFile)
const tokenMarker = 'isolated-credential-fixture-token-value'
const adminFile = (mesh) => join(mesh.config.stateDir, 'operator.json')
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))

function setup(agents, extra = {}) {
  const root = tmpRoot()
  const stateDir = join(root, 'state')
  const configPath = join(root, 'mesh.json')
  const instanceRoot = join(root, 'run')
  const config = { schemaVersion: 'mesh.config/2', nodeId: 'fixture', alias: 'test', stateDir, listen: { host: '127.0.0.1', port: 0 }, agents, ...extra }
  writeFileSync(configPath, JSON.stringify(config))
  return { root, stateDir, configPath, instanceRoot, config }
}

test('daemon issues and reuses private identities and replaces invalid files', async (t) => {
  const invalid = {
    socket: { socket: '/tmp/elsewhere.sock' },
    connector: { connectorId: 'another' },
    agent: { agentId: 'another' },
    short: { token: 'short' },
    permissions: {},
    link: {},
    json: {},
  }
  const ids = ['missing', 'valid', ...Object.keys(invalid)]
  const agents = Object.fromEntries(ids.map((id) => [id, { plugin: 'caller', connector: id }]))
  const { root, configPath, instanceRoot, config } = setup(agents)
  const socket = join(instanceRoot, 'control.sock')
  const file = (agent) => join(root, agent + '-host.json')
  const identity = (id) => ({ socket, agentId: id, connectorId: id, token: tokenMarker })
  for (const id of ids.slice(1)) {
    if (id === 'link') {
      const target = join(root, 'original.json')
      writeFileSync(target, JSON.stringify(identity(id)), { mode: 0o600 })
      symlinkSync(target, file(id))
    } else {
      writeFileSync(file(id), id === 'json' ? '{' : JSON.stringify({ ...identity(id), ...invalid[id] }), { mode: id === 'permissions' ? 0o640 : 0o600 })
    }
  }
  const inode = statSync(file('valid')).ino
  const mesh = await new MeshNode(config, { instanceRoot, configPath }).start()
  t.after(() => mesh.close())
  assert.equal(statSync(file('valid')).ino, inode)
  for (const id of ids) {
    const { token, ...fields } = read(file(id))
    assert.deepEqual(fields, { socket, agentId: id, connectorId: id })
    assert.equal(statSync(file(id)).mode & 0o777, 0o600)
    if (id === 'valid') assert.equal(token, tokenMarker)
    else {
      assert.match(token, /^[a-f0-9]{64}$/)
      assert.equal(existsSync(file(id)), true)
    }
    assert.ok(!mesh.ctx.meshEngine.safe(token).includes(token))
  }
  assert.equal(read(join(root, 'original.json')).token, tokenMarker)
})

test('executable agent uses the default hostFile when its driver is constructed', async (t) => {
  let options
  class Driver extends FixtureDriver {
    constructor(config) {
      super()
      options = config
    }
  }
  const plugins = { fake: { ...fixturePlugins.fake, Driver } }
  const { root, configPath, instanceRoot, config } = setup({ worker: { plugin: 'fake', connector: 'worker' } })
  const mesh = await new MeshNode(config, { instanceRoot, configPath, plugins }).start()
  t.after(() => mesh.close())
  assert.equal(options.hostFile, join(root, 'worker-host.json'))
  assert.equal(read(options.hostFile).agentId, 'worker')
})

test('CLI requires explicit identity even when a default host file exists', async (t) => {
  const root = tmpRoot('mesh-explicit-identity-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.config/agent-mesh'), { recursive: true })
  writeFileSync(join(root, '.config/agent-mesh/host.json'), JSON.stringify({ token: 'synthetic-default' }), { mode: 0o600 })
  const previous = { HOME: process.env.HOME, FILE: process.env.AGENT_MESH_HOST_FILE }
  Object.assign(process.env, { HOME: root, AGENT_MESH_HOST_FILE: '' })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  await assert.rejects(cliMain(['whoami']), /Agent Mesh identity is not configured; set AGENT_MESH_HOST_FILE or pass --host-file \/ --admin-file/)
})

test('duplicate Agent connectors and caller-only hostFile fail configuration validation', () => {
  const { root, config } = setup({ one: { plugin: 'caller', connector: 'caller' } })
  assert.throws(() => new MeshNode({ ...config, agents: { ...config.agents, two: config.agents.one } }), /Duplicate Agent connector/)
  assert.throws(
    () => new MeshNode({ ...config, agents: { one: { ...config.agents.one, hostFile: join(root, 'host.json') } } }),
    /Caller-only identity does not execute tasks: hostFile/,
  )
})

test('IPC keeps host scope stable and rotate atomically replaces the host token', async (t) => {
  const { root, configPath, instanceRoot, config } = setup({
    one: { plugin: 'caller', connector: 'private-connector' },
    two: { plugin: 'caller', connector: 'two' },
  })
  const mesh = await new MeshNode(config, { instanceRoot, configPath }).start()
  t.after(() => mesh.close())
  const path = join(root, 'one-host.json')
  const before = read(path)
  const inode = statSync(path).ino
  const auth = { role: 'host', id: before.connectorId, token: before.token }
  const host = await connect(mesh.socket, auth)
  t.after(() => host.close())
  assert.deepEqual(host.hello.agents, { one: { shellExec: false } })
  const invoke = (method, args = {}, agentId = 'one') => host.request('host.command', { method, args, agentId })
  assert.equal((await invoke('session.info')).scopeId, 'fef6a46ffb808b9b1096d58df32d9c859341fe2fe642d6a48b0a623929972f14')
  await assert.rejects(connect(mesh.socket, { ...auth, token: tokenMarker }), { code: -32050 })
  await assert.rejects(invoke('agents.list', {}, 'two'), { code: -32004 })
  await assert.rejects(invoke('credential.list'), { code: -32004 })
  await assert.rejects(invoke('credential.rotate', { agent: 'one' }), { code: -32004 })

  const rotated = await exec(process.execPath, [MESH_BIN, 'credential', 'rotate', 'one', '--socket', mesh.socket, '--admin-file', adminFile(mesh)])
  assert.deepEqual(JSON.parse(rotated.stdout), { agentId: 'one', path })
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.notEqual(statSync(path).ino, inode)
  const after = read(path)
  assert.notEqual(after.token, before.token)
  assert.ok(!mesh.ctx.meshEngine.safe(after.token).includes(after.token))
  assert.equal((await invoke('session.info')).scopeId, 'fef6a46ffb808b9b1096d58df32d9c859341fe2fe642d6a48b0a623929972f14')
  await assert.rejects(connect(mesh.socket, auth), { code: -32050 })
  const fresh = await connect(mesh.socket, { ...auth, token: after.token })
  fresh.close()
})

test('credential list reports file and env states without exposing values', async (t) => {
  const root = tmpRoot()
  const channels = join(root, 'channels.env')
  const { configPath, instanceRoot, stateDir, config } = setup(
    { one: { plugin: 'caller', connector: 'one' } },
    {
      scheduler: { decision: { apiKey: 'env:MESH_DECISION_KEY' } },
      automation: {
        enabled: true,
        feishu: { appId: 'cli_fixture', appSecret: `envfile:${channels}#FEISHU_APP_SECRET`, chatId: 'oc_fixture' },
        assistant: {
          enabled: false,
          brain: fakeBrainConfig({ model: { apiKey: `envfile:${channels}#ABSENT_KEY` } }),
          channels: { feishu: { enabled: true, appId: 'cli_fixture', appSecret: `envfile:${channels}#FEISHU_APP_SECRET`, ownerOpenIds: ['ou_fixture'] } },
        },
      },
    },
  )
  const envPath = join(dirname(configPath), 'mesh.env')
  writeFileSync(envPath, 'MESH_DECISION_KEY=' + tokenMarker + '\n', { mode: 0o600 })
  writeFileSync(channels, 'FEISHU_APP_SECRET=' + tokenMarker + '\n', { mode: 0o600 })
  const mcpTokens = join(stateDir, 'credentials', 'mcp')
  mkdirSync(mcpTokens, { recursive: true, mode: 0o700 })
  writeFileSync(join(mcpTokens, 'mail.json'), JSON.stringify({ accessToken: tokenMarker }), { mode: 0o600 })
  const mesh = await new MeshNode(config, { instanceRoot, configPath, env: { MESH_DECISION_KEY: tokenMarker } }).start()
  t.after(() => mesh.close())
  chmodSync(join(dirname(configPath), 'one-host.json'), 0o640)
  unlinkSync(adminFile(mesh))
  const operator = await connect(mesh.socket, { role: 'operator', token: mesh.adminToken })
  t.after(() => operator.close())
  const list = async () => {
    const report = await operator.request('command', { method: 'credential.list' })
    assert.ok(!JSON.stringify(report).includes(tokenMarker))
    assert.ok(!JSON.stringify(report).includes(mesh.adminToken))
    assert.ok(report.items.every((row) => row.category && row.location))
    return (id) => Object.fromEntries(report.items.filter((row) => row.id === id).map((row) => [row.location, row.status]))
  }
  const rows = await list()
  assert.deepEqual(rows('mesh-env'), { [envPath]: 'ok' })
  assert.deepEqual(Object.values(rows('agent-identity')), ['too-open'])
  assert.deepEqual(Object.values(rows('operator')), ['missing'])
  assert.deepEqual(Object.values(rows('tls-key')), ['not-configured'])
  // 各插件配置里引用的密钥都在清单里；两段引用同一处只列一次，文件里没有这个键算缺失。
  assert.deepEqual(rows('config-secret'), {
    [`${envPath}#MESH_DECISION_KEY`]: 'ok',
    [`${channels}#FEISHU_APP_SECRET`]: 'ok',
    [`${channels}#ABSENT_KEY`]: 'missing',
  })
  assert.deepEqual(rows('mcp-auth'), { [join(mcpTokens, 'mail.json')]: 'ok' })
  chmodSync(channels, 0o644)
  assert.deepEqual((await list())('config-secret'), {
    [`${envPath}#MESH_DECISION_KEY`]: 'ok',
    [`${channels}#FEISHU_APP_SECRET`]: 'too-open',
    [`${channels}#ABSENT_KEY`]: 'too-open',
  })
})

test('config check reports secret files that are missing or readable by others', () => {
  const root = tmpRoot()
  const secrets = join(root, 'secrets.env')
  const { configPath } = setup(
    { one: { plugin: 'caller', connector: 'one' } },
    { automation: { enabled: true, feishu: { appId: 'cli_fixture', appSecret: `envfile:${secrets}#FEISHU_APP_SECRET`, chatId: 'oc_fixture' } } },
  )
  const about = () => {
    const report = checkConfigFile(configPath)
    assert.deepEqual(report.errors, [])
    return report.warnings.filter((text) => text.startsWith(secrets))
  }
  const location = `${secrets}#FEISHU_APP_SECRET`
  assert.deepEqual(about(), [`${location}: credential is missing`])
  writeFileSync(secrets, 'OTHER=' + tokenMarker + '\n', { mode: 0o600 })
  assert.deepEqual(about(), [`${location}: credential is missing`])
  writeFileSync(secrets, 'FEISHU_APP_SECRET=' + tokenMarker + '\n')
  assert.deepEqual(about(), [])
  chmodSync(secrets, 0o644)
  assert.deepEqual(about(), [`${location}: credential file must be private`])
})

test('config check reports overly broad Agent and Operator file permissions', () => {
  const { root, stateDir, configPath } = setup({ one: { plugin: 'caller', connector: 'one' } })
  mkdirSync(stateDir)
  for (const path of [join(root, 'one-host.json'), join(stateDir, 'operator.json')]) writeFileSync(path, '{}', { mode: 0o644 })
  const report = checkConfigFile(configPath)
  assert.equal(report.ok, false)
  assert.deepEqual(report.errors, [
    join(root, 'one-host.json') + ': credential file must be private',
    join(stateDir, 'operator.json') + ': credential file must be private',
  ])
})

/** 产品源码：各包 src、两个应用（不含前端组件与产物）和脚本，路径相对仓库根。 */
function productSources() {
  const packages = readdirSync(join(REPO_ROOT, 'packages')).flatMap((group) =>
    readdirSync(join(REPO_ROOT, 'packages', group)).map((name) => join('packages', group, name, 'src')),
  )
  const apps = readdirSync(join(REPO_ROOT, 'apps')).flatMap((name) => ['src', 'server'].map((dir) => join('apps', name, dir)))
  return [...packages, ...apps, 'scripts']
    .filter((dir) => existsSync(join(REPO_ROOT, dir)))
    .flatMap((dir) =>
      readdirSync(join(REPO_ROOT, dir), { recursive: true })
        .filter((name) => /\.(?:ts|mts|mjs)$/.test(name))
        .map((name) => join(dir, name)),
    )
}
/** 从 index 起截取一次完整调用，跨行也算；参数里没有不成对的括号字符串。 */
function callAt(source, index) {
  let depth = 0
  for (let end = source.indexOf('(', index); end < source.length; end++) {
    if (source[end] === '(') depth++
    else if (source[end] === ')' && --depth === 0) return source.slice(index, end + 1)
  }
  return source.slice(index)
}

test('private credential writers are covered by the credential registry', () => {
  const registry = new Set(CREDENTIAL_REGISTRY.map((row) => row.id))
  assert.equal(registry.size, CREDENTIAL_REGISTRY.length)
  const writers = [
    ['apps/cli/src/daemon.ts', 'writeFileSync(file,', ['operator']],
    ['packages/core/infra/src/host-identities.ts', 'writeFileSync(file,', ['agent-identity']],
    ['packages/collab/library/src/shared/secret-file.ts', 'writeFileSync(to,', ['skill-env', 'mcp-env']],
    ['packages/device/shell/src/io/ca.ts', 'execFileSync(KEYGEN,', ['shell-ca', 'shell-cert']],
    ['packages/device/shell/src/io/ca.ts', 'writeFileSync(pub,', []],
    ['packages/device/shell/src/io/link.ts', "execFileSync('ssh-keygen',", ['shell-key']],
    ['packages/device/shell/src/io/link.ts', "writeFileSync(join(dir, 'id-cert.pub'),", ['shell-cert']],
    ['packages/device/shell/src/io/link.ts', "writeFileSync(join(dir, 'known_hosts'),", []],
    ['apps/cli/src/shell.ts', "execFileSync('ssh-keygen',", ['shell-key']],
    ['apps/cli/src/shell.ts', "writeFileSync(join(dir, 'id-cert.pub'),", ['shell-cert']],
    ['apps/cli/src/shell.ts', "writeFileSync(join(dir, 'known_hosts'),", []],
    // 以下私有文件只存应用状态或引用，不含凭据。
    ['packages/collab/tasks/src/io/transcript-log.ts', 'writeFileSync(file,', []],
    ['packages/device/shell/src/io/gate.ts', 'writeFileSync(tmp,', []],
    ['packages/device/shell/src/io/gate.ts', 'writeFileSync(file,', []],
    ['packages/device/shell/src/io/files.ts', 'writeFileSync(tmp,', []],
    ['packages/device/shell/src/io/files.ts', 'appendFileSync(file,', []],
    ['packages/channel/voice-gemini/src/store.ts', 'fs.writeFileSync(tmp, JSON.stringify(record),', []],
    ['packages/core/infra/src/atomic-file.ts', 'writeFile(tmp,', []],
    ['packages/transport/transport-mcp/src/audit.ts', 'appendFileSync(this.#path,', []],
    ['packages/assistant/assistant/src/io/files.ts', "writeFileSync(path, '',", []],
    ['packages/collab/library/src/settings/library.ts', 'writeFileSync(join(temporary, BODY),', []],
    ['scripts/deploy.mjs', "fs.writeFileSync(partial, '',", []],
  ]
  const seen = new Set()
  for (const path of productSources()) {
    const source = readFileSync(join(REPO_ROOT, path), 'utf8').replace(/^\s*(?:\/\/|\/?\*).*$/gm, '')
    for (const { index } of source.matchAll(/\b(?:fs\.)?(?:writeFile(?:Sync)?|appendFileSync|execFileSync)\(/g)) {
      const call = callAt(source, index)
      const privateWrite = !call.startsWith('execFileSync') && /\b0o600\b/.test(call)
      const keygen = /^execFileSync\((?:'ssh-keygen'|KEYGEN),.*(?:'-t'|argv)/s.test(call)
      if (!privateWrite && !keygen) continue
      const known = writers.find(([file, anchor]) => path === file && call.startsWith(anchor))
      assert.ok(known, `Register credential writer or identify it as application state: ${path}: ${call}`)
      seen.add(known)
      for (const id of known[2]) assert.ok(registry.has(id), `${path}: ${id}`)
    }
  }
  assert.deepEqual(seen, new Set(writers))
  // T3 的凭据经 @agent-mesh/infra/atomic-file 写入，0600 临时文件由它创建。
  const usageRefresh = environmentPlugin.credentials({ host: 'claude-code' }, {}).find(({ id }) => id === 't3-usage-refresh')
  const usagePath = 'credentials/t3/usage-refresh.json'
  const missingState = '/missing-mesh-state-for-test'
  assert.ok(environmentPlugin.statePaths.some(({ name }) => name === usagePath))
  assert.deepEqual(usageRefresh.locate(missingState), { location: join(missingState, usagePath), status: 'missing' })
})

test('node info observes a shared environment grant once and exposes only its status and expiry', async (t) => {
  const authorization = environmentPlugin.credentials({ host: 'claude-code' }, {}).find(({ id }) => id === 't3-oauth')
  const { stateDir, configPath, instanceRoot, config } = setup({
    one: { plugin: 'fake', connector: 'one' },
    two: { plugin: 'fake', connector: 'two' },
  })
  let reads = 0
  const plugins = {
    fake: {
      ...fixturePlugins.fake,
      credentials: () => [
        {
          ...authorization,
          observe(dir) {
            reads++
            return authorization.observe(dir)
          },
        },
      ],
    },
  }
  const mesh = await new MeshNode(config, { instanceRoot, configPath, plugins }).start()
  t.after(() => mesh.close())
  const directory = join(stateDir, 'credentials', 't3')
  const path = join(directory, 'oauth.json')
  const identity = { id: 't3-oauth', name: 'T3 授权' }
  const grant = { token: tokenMarker, generation: 'a'.repeat(32), mode: 'auto', authOrigin: 'https://private.example' }
  const write = (expiresAt) => writeFileSync(path, JSON.stringify({ ...grant, expiresAt }), { mode: 0o600 })
  const expectState = async (status, expiresAt = null) => {
    const expected = { ...identity, status, expiresAt }
    assert.deepEqual(authorization.observe(stateDir), expected)
    const before = reads
    const info = await mesh.host.observation.local('info', {})
    assert.deepEqual(info.authorizations, [expected])
    assert.equal(reads - before, 1)
    const wire = JSON.stringify(info.authorizations)
    for (const privateValue of [tokenMarker, path, grant.generation, grant.authOrigin]) assert.ok(!wire.includes(privateValue))
  }
  await expectState('missing')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const future = Date.now() + 86400e3
  write(future)
  await expectState('ok', new Date(future).toISOString())
  const past = Date.now() - 1000
  write(past)
  await expectState('expired', new Date(past).toISOString())
  write('invalid-date')
  await expectState('invalid')
  write(future)
  chmodSync(path, 0o640)
  await expectState('invalid')
})
