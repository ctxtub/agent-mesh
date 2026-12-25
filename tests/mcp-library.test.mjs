import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { claudeMcpConfig } from '@agent-mesh/adapter-kit/claude-distribution'
import { MESH_BIN } from '@agent-mesh/infra/paths'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import { Store } from '@agent-mesh/store'
import { parse } from '../apps/cli/lib/args.js'
import { checkConfigFile } from '../apps/cli/lib/daemon.js'
import { main as runCli } from '../apps/cli/lib/index.js'
import { parseLibraryCommand } from '../apps/cli/lib/library.js'
import { codexMcpConfig } from '../packages/adapter/adapter-t3/lib/hosts/codex-mcp-config.js'
import { dshAcpMcpConfig } from '../packages/adapter/adapter-t3/lib/hosts/dsh-bundle.js'
import { McpLibrary } from '../packages/collab/library/lib/mcp/library.js'
import { validateConfig } from './config.mjs'
import { hostPlugins, link, node, operator, pluginResolver, tmpRoot, until } from './helpers.mjs'

// provenance: synthetic definitions, host CLI, and isolated node fixtures.
const DSH_INSTANCE = 'acpLocal_dsh'
const stdio = (name, fields = {}) => ({ name, auth: 'none', transport: 'stdio', command: '/bin/cat', ...fields })
const http = (name, fields = {}) => ({ name, auth: 'none', transport: 'http', url: 'https://example.invalid/mcp', ...fields })
const change = (name, definition = stdio(name), options = {}) => ({ name, text: JSON.stringify(definition), ...options })

function fixture(t, targets = {}, extra = {}) {
  const root = tmpRoot()
  const store = new Store(':memory:')
  const nodeDir = join(root, 'node-mcps')
  const config = { nodeId: 'mesh-test', alias: 'local', stateDir: root, mcp: { nodeDir, targets: Object.keys(targets) }, ...extra }
  const library = new McpLibrary(config, store, null, MESH_BIN, (id) => targets[id])
  t.after(async () => {
    await library.close()
    store.close()
  })
  return { library, root, store, nodeDir }
}

function packageDir(root, definition, secret) {
  const path = join(root, 'package')
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'mcp.json'), JSON.stringify(definition))
  if (secret !== undefined) writeFileSync(join(path, '.env'), secret, { mode: 0o600 })
  return path
}

test('MCP 发布、覆盖、回滚、删除和版本来源顺序', async (t) => {
  const { library, store } = fixture(t)
  const name = 'library-test'
  const first = await library.update(change(name, stdio(name, { version: '1.2.0' })))
  assert.equal(first.version, '1.2.0')
  assert.equal((await library.update(change(name, stdio(name, { version: '9.0.0' }), { version: '2.0.0' }))).version, '2.0.0')
  assert.equal((await library.update(change(name, http(name, { version: '2.0.0', url: 'http://127.0.0.1:1/mcp' })))).version, '2.0.1')
  assert.equal((await library.read(first.ref, '1.2.0')).transport, 'stdio')
  assert.equal((await library.rollback({ name, version: '1.2.0' })).previousVersion, '2.0.1')
  assert.equal((await library.list()).items[0].transport, 'stdio')
  assert.equal((await library.update({ name, delete: true })).removed, name)
  await assert.rejects(library.read(name), { code: -32001 })
  const ops = store
    .audits('mcp_audit')
    .map((audit) => audit.op)
    .filter((op) => !['distribute', 'undistribute'].includes(op))
  assert.deepEqual(ops, ['create', 'overwrite', 'overwrite', 'rollback', 'delete'])
})

test('MCP 安装情况过滤已移出分发范围的宿主并保留登记', async (t) => {
  const { library, store } = fixture(t, {}, { mcp: { nodeDir: join(tmpRoot(), 'mcps'), targets: ['coder'] } })
  const bucket = 'mcp-installations'
  for (const agent of ['retired', 'coder']) {
    for (const name of ['hindsight', 'agent_mesh']) {
      const key = `${agent}/${name}`
      store.put(bucket, key, {
        key,
        name,
        agent,
        version: '1.0.0',
        installedHash: 'old',
        distributedAt: '2026-11-28T00:00:00Z',
        ...(name === 'agent_mesh' ? { builtin: true } : {}),
      })
    }
  }
  assert.deepEqual(
    library
      .installations()
      .map((row) => [row.name, row.distribution.targetAgentId])
      .sort(),
    [
      ['agent_mesh', 'local/coder'],
      ['hindsight', 'local/coder'],
    ],
  )
  assert.equal(store.all(bucket).length, 4)
})

test('MCP 输入拒绝非法名称、认证、HTTP 头和字面密钥', async (t) => {
  const { library } = fixture(t)
  const bad = [
    change('Uppercase'),
    change('a'.repeat(33)),
    change('good', stdio('other')),
    change('good', http('good', { auth: 'env' })),
    change('good', http('good', { auth: 'oauth' })),
    change('good', http('good', { headers: {} })),
    change('good', http('good', { url: 'https://example.invalid/${TOKEN}' })),
    change('good', stdio('good', { env: { API_TOKEN: 'sample-literal-123' } })),
    change('good', stdio('good', { args: ['--api-key', 'sample-literal-123'] })),
  ]
  for (const args of bad) await assert.rejects(library.update(args), { code: -32602 })
})

test('从节点经真实 peer RPC 代理 MCP 读写、回滚和包副本', async (t) => {
  const primary = await node(t, { config: { nodeId: 'primary', alias: 'main', mcp: { nodeDir: join(tmpRoot(), 'mcps') } } })
  const nodeDir = join(tmpRoot(), 'mcps')
  const follower = await node(t, {
    config: {
      nodeId: 'follower',
      alias: 'other',
      topology: { primary: 'main' },
      peers: { primary: { alias: 'main', baseUrl: primary.http.url, secretEnv: 'TEST_TOKEN' } },
      mcp: { nodeDir },
    },
  })
  link(follower, 'main', primary)
  link(primary, 'other', follower)
  const name = 'proxy-test'
  const sourcePath = packageDir(follower.test.directory, stdio(name), 'KEY=synthetic\n')
  const command = (method, args) => follower.host.command(operator, `mcp.${method}`, args)
  const first = await command('update', { name, sourcePath })
  assert.equal(first.ref, 'primary:mcp_proxy-test')
  assert.equal((await command('list')).items[0].name, name)
  assert.equal((await command('read', { name })).definition.command, '/bin/cat')
  assert.equal((await command('read', { name })).secret, undefined)
  const [plainRead, fullRead] = [await command('read', { name }), await command('read', { name, details: true })]
  const [plainList, fullList] = [(await command('list')).items, (await command('list', { details: true })).items]
  for (const entry of [plainRead, ...plainList]) assert.equal('versions' in entry || 'distributions' in entry, false, '默认不带历史版本和安装情况')
  assert.ok(fullRead.versions.length && Array.isArray(fullRead.distributions))
  assert.ok(fullList.every((entry) => Array.isArray(entry.distributions)))
  assert.equal(readFileSync(join(nodeDir, name, '.env'), 'utf8'), 'KEY=synthetic\n')
  assert.equal(existsSync(join(follower.config.stateDir, 'mcps')), false)
  await command('update', change(name, stdio(name, { command: '/bin/echo' })))
  await command('rollback', { name, version: '1.0.0' })
  assert.equal((await primary.host.command(operator, 'mcp.read', { name })).command, '/bin/cat')
  const synthetic = 'peer-tools'
  const stdioFixture = fileURLToPath(new URL('./fixtures/mcp-tools-stdio.mjs', import.meta.url))
  const peerSource = packageDir(
    tmpRoot(),
    stdio(synthetic, {
      command: process.execPath,
      args: [stdioFixture, 'ok', '${ARG}'],
      env: { TEST_MCP_SECRET: '${ENV}' },
    }),
    'ARG=synthetic-arg-secret\nENV=synthetic-env-secret\n',
  )
  await command('update', { name: synthetic, sourcePath: peerSource })
  const primaryDetail = await until(async () => {
    const detail = await primary.ctx.meshMcps.read(synthetic)
    return detail.toolsCheckedAt && detail
  })
  assert.deepEqual(
    primaryDetail.tools.map((tool) => tool.name),
    ['first', 'second'],
    primaryDetail.toolsError,
  )
  assert.deepEqual(follower.host.observation.route('mcps', { name: synthetic }), { ownership: 'shared', singleMesh: true })
  const followerDetail = await command('read', { name: synthetic })
  for (const detail of [followerDetail, await follower.host.observation.local('mcps', { name: synthetic })]) {
    assert.deepEqual(detail.tools, primaryDetail.tools)
    assert.equal(detail.toolsCheckedAt, primaryDetail.toolsCheckedAt)
    assert.equal(detail.hasSecret, true)
    assert.deepEqual(detail.secretKeys, ['ARG', 'ENV'])
    assert.equal(detail.secret, undefined)
    assert.doesNotMatch(JSON.stringify(detail), /synthetic-(?:arg|env)-secret/)
    assert.equal(detail.launch.args[1], 'mcp-run')
  }
  assert.deepEqual(follower.store.all('mcp-tools'), [])
  assert.equal((await command('list')).items.find((item) => item.name === synthetic).toolCount, 2)
  const installed = await follower.host.observation.local('mcps', { installationsOnly: true })
  assert.equal(installed.find((item) => item.name === name).distribution.targetAgentId, 'other/*')
  assert.equal((await primary.host.observation.local('mcps', {})).items.find((item) => item.name === name).transport, 'stdio')
})

test('节点副本密钥为 0600，文件漂移保持到重装', async (t) => {
  const { library, store, root, nodeDir } = fixture(t)
  const name = 'node-copy'
  const sourcePath = packageDir(root, stdio(name, { env: { SECRET: '${KEY}' } }), 'KEY=synthetic\n')
  await library.update({ name, sourcePath })
  const path = join(nodeDir, name)
  for (const secret of [join(path, '.env'), join(root, 'mcps', name, '1.0.0', '.env')]) assert.equal(statSync(secret).mode & 0o777, 0o600)
  const meta = JSON.parse(readFileSync(join(path, '.mesh-mcp.json')))
  assert.deepEqual(meta.files, ['mcp.json', '.env'])
  assert.match(meta.installedHash, /^[0-9a-f]{64}$/)
  writeFileSync(join(path, '.env'), 'KEY=local\n')
  const audits = store.audits('mcp_audit').length
  assert.equal((await library.distributeAll()).skipped.find((item) => item.target === 'local/*').status, 'drifted')
  assert.equal(store.audits('mcp_audit').length, audits)
  assert.equal(readFileSync(join(path, '.env'), 'utf8'), 'KEY=local\n')
  assert.equal((await library.reinstall(name, 'local/*')).reinstalled[0].version, '1.0.0')
  assert.equal(readFileSync(join(path, '.env'), 'utf8'), 'KEY=synthetic\n')
})

test('mcp-run 展开参数和环境变量，并在 stdin EOF 后回收子进程', { timeout: 10000 }, async (t) => {
  const { library, nodeDir, root } = fixture(t)
  const name = 'runner'
  const childScript = 'console.log(JSON.stringify([process.pid,process.argv.at(-1),process.env.AUTH_TOKEN])); process.stdin.resume()'
  const definition = stdio(name, { command: process.execPath, args: ['-e', childScript, '${KEY}'], env: { AUTH_TOKEN: '${KEY}' } })
  await library.update({ name, sourcePath: packageDir(root, definition, 'KEY=fixture-value\n') })
  const child = spawn(process.execPath, [MESH_BIN, 'mcp-run', name, '--node-dir', nodeDir], { stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  const done = once(child, 'close')
  const reader = createInterface({ input: child.stdout })
  const [line] = await once(reader, 'line')
  const [pid, arg, env] = JSON.parse(line)
  assert.equal(arg, 'fixture-value')
  assert.equal(env, 'fixture-value')
  child.stdin.end()
  assert.deepEqual(await done, [0, null])
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('mcp-run 缺少 .env 变量时退出且不回退进程环境', { timeout: 10000 }, async (t) => {
  const { library, nodeDir } = fixture(t)
  const name = 'missing-env'
  await library.update(change(name, stdio(name, { args: ['${MCP_PROBE_SECRET}'] })))
  const child = spawn(process.execPath, [MESH_BIN, 'mcp-run', name, '--node-dir', nodeDir], { env: { ...process.env, MCP_PROBE_SECRET: 'from-process' } })
  let stderr = ''
  child.stderr.on('data', (data) => {
    stderr += data
  })
  assert.notEqual((await once(child, 'close'))[0], 0)
  assert.match(stderr, /Missing \.env variable: MCP_PROBE_SECRET/)
})

function nativeFixtures(t) {
  const home = tmpRoot()
  // 不把替身放进 PATH：守护的 PATH 里不一定有宿主 CLI，插件必须用配置给的路径。
  const variables = { HOME: home, CLAUDE_CONFIG_DIR: home }
  const prev = new Map(Object.keys(variables).map((key) => [key, process.env[key]]))
  Object.assign(process.env, variables)
  t.after(() => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    delete process.env.MCP_FIXTURE_FAIL
  })
  const bin = (host) => {
    const path = join(home, host)
    const fixture = fileURLToPath(new URL('./fixtures/mcp-native-cli.js', import.meta.url))
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${host} "$@"\n`, { mode: 0o700 })
    return path
  }
  const commands = Object.fromEntries(['claude', 'codex'].map((host) => [host, bin(host)]))
  return {
    home,
    commands,
    adapters: {
      claude: claudeMcpConfig({ mcpCommand: commands.claude }),
      codex: codexMcpConfig({ mcpCommand: commands.codex }),
      dsh: dshAcpMcpConfig({ t3InstanceId: DSH_INSTANCE }),
    },
  }
}

test('T3 通过配置的宿主命令分发 Claude 与 Codex 的 MCP', { timeout: 30000 }, async (t) => {
  const { home, adapters, commands } = nativeFixtures(t)
  const plugin = pluginResolver(hostPlugins)('t3')
  const entry = { transport: 'stdio', command: '/bin/cat', args: [] }
  for (const [host, name, t3InstanceId] of [
    ['claude-code', 'claude', 'claudeAgent'],
    ['codex', 'codex', 'codex'],
  ]) {
    const agent = {
      plugin: 't3',
      host,
      connector: host,
      t3ProjectId: 'workspace',
      t3InstanceId,
      runtimeMode: 'auto',
      mcpCommand: commands[name],
    }
    const config = { schemaVersion: 'mesh.config/2', nodeId: 'fixture', alias: 'test', stateDir: home, agents: { [host]: agent } }
    const options = { plugins: pluginResolver(hostPlugins) }
    const validated = validateConfig(config, process.env, options)
    assert.throws(
      () => validateConfig({ ...config, agents: { [host]: { ...agent, mcpCommand: './relative/cli' } } }, process.env, options),
      /mcpCommand requires an absolute path or command name/,
    )
    const mcp = plugin.mcpConfig(validated.agents[host])
    await mcp.apply('mesh_fixture', entry)
    assert.deepEqual((await adapters[name].list()).get('mesh_fixture'), entry)
    const httpEntry = { transport: 'http', url: 'https://example.invalid/mcp' }
    await mcp.apply('mesh_fixture', httpEntry)
    assert.deepEqual((await adapters[name].list()).get('mesh_fixture'), httpEntry)
    await mcp.remove('mesh_fixture')
    assert.equal((await mcp.list()).has('mesh_fixture'), false)
  }
})

test('timeoutSeconds 按各宿主的写法分发，不支持的宿主照常装，改值会重写', async (t) => {
  const { home, adapters } = nativeFixtures(t)
  const { library } = fixture(t, adapters)
  const name = 'slow'
  const publish = (fields) => library.update(change(name, http(name, fields)))
  const claude = () => JSON.parse(readFileSync(join(home, '.claude.json'))).mcpServers[name]
  const dsh = () =>
    JSON.parse(readFileSync(join(home, '.local/share/agent-mesh/dsh-acp', DSH_INSTANCE, 'cordis.patch.yml')))[0].insert.find(
      (row) => row.config.serverName === name,
    ).config
  const { url } = http(name)
  await publish({ timeoutSeconds: 90 })
  assert.equal((await library.read(name)).definition.timeoutSeconds, 90)
  assert.deepEqual(claude(), { type: 'http', url, timeout: 90000 })
  assert.deepEqual(dsh(), { url, serverName: name, transport: 'streamable-http', toolCallTimeoutMs: 90000 })
  assert.deepEqual((await adapters.codex.list()).get(name), { transport: 'http', url })
  const again = await library.distributeAll()
  assert.deepEqual(again.skipped, [])
  assert.equal((await publish({ timeoutSeconds: 30 })).skipped?.length ?? 0, 0)
  assert.equal(claude().timeout, 30000)
  assert.equal(dsh().toolCallTimeoutMs, 30000)
  await publish({})
  assert.deepEqual(claude(), { type: 'http', url })
  assert.deepEqual(dsh(), { url, serverName: name, transport: 'streamable-http' })
  await library.update(change('local', stdio('local', { timeoutSeconds: 5 })))
  assert.equal((await adapters.claude.list()).get('local').timeout, 5000)
  for (const timeoutSeconds of [0, -1, 1.5, 3601, '90', null])
    await assert.rejects(publish({ timeoutSeconds }), /timeoutSeconds must be an integer from 1 to 3600/)
})

test('Codex 写 HTTP 条目：对方报错、没有确认、提前退出、命令不存在都算失败', { timeout: 30000 }, async () => {
  const root = tmpRoot()
  const codex = (name, body) => {
    const path = join(root, name)
    writeFileSync(path, `#!${process.execPath}\nconst { createInterface } = require('node:readline')\n${body}\n`, { mode: 0o700 })
    return codexMcpConfig({ mcpCommand: path })
  }
  const reply = (result) => `createInterface({ input: process.stdin }).on('line', (line) => {
    const { id } = JSON.parse(line)
    if (id) console.log(JSON.stringify(id === 1 ? { id, result: {} } : { id, ...${JSON.stringify(result)} }))
  })`
  const entry = { transport: 'http', url: 'https://example.invalid/mcp' }
  await codex('ok', reply({ result: { status: 'ok' } })).apply('sample', entry)
  await assert.rejects(codex('refused', reply({ error: { message: 'config is read-only' } })).apply('sample', entry), /config is read-only/)
  await assert.rejects(codex('unsure', reply({ result: { status: 'pending' } })).apply('sample', entry), /was not confirmed/)
  await assert.rejects(codex('gone', 'process.exit(0)').apply('sample', entry), /exited before confirming/)
  await assert.rejects(codexMcpConfig({ mcpCommand: join(root, 'missing') }).apply('sample', entry), /ENOENT/)
  await assert.rejects(codex('named', reply({})).apply('bad name', entry), /Invalid Codex MCP server name/)
})

test('原生条目读写、同名非托管跳过、漂移保持、范围卸载和密钥隔离', async (t) => {
  const { home, adapters } = nativeFixtures(t)
  const { library, root, store } = fixture(t, adapters)
  for (const adapter of Object.values(adapters)) await adapter.apply('unmanaged', { transport: 'stdio', command: '/bin/cat', args: [] })
  const { skipped } = await library.update(change('unmanaged'))
  assert.equal(skipped.length, Object.keys(adapters).length)
  assert.ok(!(await library.read('unmanaged')).distributions.some((d) => !d.targetAgentId.endsWith('/*')))
  const name = 'managed'
  await library.update({
    name,
    sourcePath: packageDir(root, stdio(name, { args: ['${TOKEN}'] }), 'TOKEN=fixture-value\n'),
  })
  for (const adapter of Object.values(adapters)) {
    const row = (await adapter.list()).get(name)
    assert.deepEqual(row.args.slice(1, 3), ['mcp-run', name])
    assert.doesNotMatch(JSON.stringify(row), /fixture-value/)
  }
  const audits = store.audits('mcp_audit').length
  await adapters.claude.apply(name, { transport: 'http', url: 'https://example.invalid/local' })
  const result = await library.distributeAll()
  assert.equal(result.skipped.find((item) => item.name === name).status, 'drifted')
  assert.equal(store.audits('mcp_audit').length, audits)
  await library.update(change(name, http(name), { agentIds: ['codex'] }))
  assert.equal((await adapters.claude.list()).get(name).url, 'https://example.invalid/local')
  assert.equal((await adapters.dsh.list()).has(name), false)
  assert.equal((await adapters.codex.list()).get(name).url, 'https://example.invalid/mcp')
  await library.update({ name, delete: true })
  assert.equal((await adapters.codex.list()).has(name), false)
  assert.equal((await adapters.claude.list()).has(name), true)
  assert.equal((await library.reinstall(name, 'local/claude')).removed[0].reason, 'deleted')
  for (const adapter of Object.values(adapters)) assert.equal((await adapter.list()).has('unmanaged'), true)
  assert.doesNotMatch(readFileSync(join(home, '.claude.json'), 'utf8'), /fixture-value/)
})

test('宿主读回时补了字段，不判漂移也不反复重写', async (t) => {
  const previous = process.env.MCP_FIXTURE_EXTRA
  process.env.MCP_FIXTURE_EXTRA = 'claude'
  t.after(() => {
    if (previous === undefined) delete process.env.MCP_FIXTURE_EXTRA
    else process.env.MCP_FIXTURE_EXTRA = previous
  })
  const { adapters } = nativeFixtures(t)
  const { library, store } = fixture(t, { claude: adapters.claude })
  await library.update(change('extra'))
  assert.equal((await adapters.claude.list()).get('extra').startup_timeout_sec, 30)
  const audits = store.audits('mcp_audit').length
  for (let i = 0; i < 2; i++) {
    const { distributed, skipped } = await library.distributeAll()
    assert.ok(distributed.some((d) => d.name === 'extra' && !d.target.endsWith('/*')))
    assert.ok(!skipped.some((s) => s.name === 'extra'))
  }
  assert.equal(store.audits('mcp_audit').length, audits)
  assert.ok((await library.read('extra')).distributions.every((d) => d.status === 'synced'))
})

test('T3 的 DSH ACP 宿主：每个 T3 实例独立生成 bundle', async (t) => {
  const { home } = nativeFixtures(t)
  const plugin = pluginResolver(hostPlugins)('t3')
  const agent = {
    plugin: 't3',
    host: 'dsh',
    connector: 'dsh',
    t3ProjectId: 'workspace',
    t3InstanceId: DSH_INSTANCE,
    runtimeMode: 'full-access',
  }
  const config = { schemaVersion: 'mesh.config/2', nodeId: 'fixture', alias: 'test', stateDir: home, agents: { dsh: agent } }
  const options = { plugins: pluginResolver(hostPlugins) }
  const validated = validateConfig(config, process.env, options)
  assert.throws(
    () => validateConfig({ ...config, agents: { dsh: { ...agent, mcpCommand: '/bin/true' } } }, process.env, options),
    /mcpCommand is not used by the dsh host/,
  )
  const mcp = plugin.mcpConfig(validated.agents.dsh)
  const entry = { transport: 'stdio', command: '/bin/cat', args: [] }
  await mcp.apply('mesh_fixture', entry)
  await mcp.apply('mesh_http', { transport: 'http', url: 'https://example.invalid/mcp' })
  const dir = join(home, '.local/share/agent-mesh/dsh-acp/acpLocal_dsh')
  const rows = () => JSON.parse(readFileSync(join(dir, 'cordis.patch.yml')))[0].insert
  assert.deepEqual(
    rows().map((item) => item.id),
    ['mesh-mcp-mesh_fixture', 'mesh-mcp-mesh_http'],
  )
  assert.equal(rows()[1].config.transport, 'streamable-http')
  assert.equal(rows()[0].name, '@deepseek-ai/dsh-mcp-client')
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).name, 'dsh-acp-mcp-acplocal-dsh')
  assert.match(readFileSync(join(dir, 'README.md'), 'utf8'), /t3InstanceId：acpLocal_dsh/)
  assert.deepEqual((await mcp.list()).get('mesh_fixture'), entry)
  await mcp.remove('mesh_fixture')
  assert.equal((await mcp.list()).has('mesh_fixture'), false)
  const other = plugin.mcpConfig({ ...validated.agents.dsh, t3InstanceId: 'acpLocal_dsh_other' })
  await other.apply('second_instance', entry)
  assert.deepEqual([...(await other.list()).keys()], ['second_instance'])
  assert.deepEqual(
    rows().map((item) => item.id),
    ['mesh-mcp-mesh_http'],
  )
})

test('DSH ACP 分发写共享 MCP 与内置 agent_mesh，身份是该 Agent 自己', async (t) => {
  const { home } = nativeFixtures(t)
  const root = tmpRoot()
  const store = new Store(':memory:')
  const agent = { plugin: 't3', host: 'dsh', t3InstanceId: 'acpLocal_dsh' }
  const hostFile = join(root, 'dsh-host.json')
  const config = { nodeId: 'mesh-test', alias: 'local', stateDir: root, mcp: { nodeDir: join(root, 'node-mcps'), targets: ['dsh'] } }
  const library = new McpLibrary(
    config,
    store,
    null,
    MESH_BIN,
    (id) => (id === 'dsh' ? dshAcpMcpConfig(agent) : undefined),
    undefined,
    '6.3.1',
    (id) => (id === 'dsh' ? hostFile : undefined),
  )
  t.after(async () => {
    await library.close()
    store.close()
  })
  await library.update(change('acp-one'))
  const result = await library.distributeAll()
  assert.ok(result.distributed.some((d) => d.name === 'agent_mesh' && d.target === 'local/dsh'))
  const rows = JSON.parse(readFileSync(join(home, '.local/share/agent-mesh/dsh-acp/acpLocal_dsh', 'cordis.patch.yml')))[0].insert
  assert.deepEqual(
    rows.map((item) => item.id),
    ['mesh-mcp-acp-one', 'mesh-mcp-agent_mesh'],
  )
  const bridge = rows.find((item) => item.id === 'mesh-mcp-agent_mesh')
  assert.equal(bridge.name, '@deepseek-ai/dsh-mcp-client')
  assert.equal(bridge.config.serverName, 'agent_mesh')
  assert.equal(bridge.config.transport, 'stdio')
  assert.equal(bridge.config.command, process.execPath)
  assert.deepEqual(bridge.config.args, [MESH_BIN, 'mcp', '--host-file', hostFile])
  assert.equal((await library.read('acp-one')).distributions.find((row) => row.targetAgentId === 'local/dsh').status, 'synced')
  const patchPath = join(home, '.local/share/agent-mesh/dsh-acp/acpLocal_dsh', 'cordis.patch.yml')
  const patch = JSON.parse(readFileSync(patchPath))
  patch[0].insert[0].config.args = ['local change']
  writeFileSync(patchPath, JSON.stringify(patch))
  assert.equal((await library.distributeAll()).skipped.find((item) => item.name === 'acp-one').status, 'drifted')
})

test('config check 校验 MCP 目标存在且具备宿主配置能力', () => {
  const root = tmpRoot()
  const config = join(root, 'mesh.json')
  const base = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'test-node',
    alias: 'test',
    stateDir: root,
    agents: { claude: { plugin: 't3', host: 'claude-code', connector: 'claude', t3ProjectId: 'workspace', t3InstanceId: 'claudeAgent', runtimeMode: 'auto' } },
  }
  writeFileSync(join(root, 'mesh.env'), '', { mode: 0o600 })
  writeFileSync(config, JSON.stringify({ ...base, mcp: { targets: ['missing'] } }))
  const result = checkConfigFile(config)
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /unknown agent/)
  assert.throws(
    () => validateConfig({ ...base, agents: { one: { plugin: 'fake', cwd: root } }, mcp: { targets: ['one'] } }, process.env, { plugins: pluginResolver() }),
    /does not support MCP configuration/,
  )
})

test('宿主命令失败保留原话且独立重试', async (t) => {
  const { adapters } = nativeFixtures(t)
  const { library } = fixture(t, adapters)
  process.env.MCP_FIXTURE_FAIL = 'codex'
  await library.update(change('native-failure'))
  const report = await library.distributeAll()
  assert.ok(report.distributed.some((item) => item.target === 'local/claude'))
  assert.equal(report.skipped.find((item) => item.target === 'local/codex').error, 'synthetic native command failure')
  delete process.env.MCP_FIXTURE_FAIL
  assert.ok((await library.distributeAll()).distributed.some((item) => item.target === 'local/codex'))
})

test('mcp-lib 解析六个子命令，缺参在连接前返回', async () => {
  const invocations = [
    ['list'],
    ['read', 'sample', '--version', '1.0.0'],
    ['update', '--name', 'sample', '--text', '{}'],
    ['rollback', '--name', 'sample', '--version', '1.0.0'],
    ['sync'],
    ['reinstall', '--name', 'sample', '--target', 'test/dsh'],
  ]
  for (const invocation of invocations) {
    const { flags, positionals } = parse(invocation)
    assert.equal(parseLibraryCommand('mcp-lib', positionals[0], positionals[1], flags).method, `mcp.${invocation[0]}`)
  }
  for (const action of ['read', 'update', 'rollback', 'reinstall']) await assert.rejects(runCli(['mcp-lib', action]), /requires|required/)
  await assert.rejects(runCli(['mcp-lib', 'update', '--name', 'sample', '--text', '{}', '--delete']), /Provide only one/)
})

test('内置 agent_mesh 写进 Claude、Codex、DSH 各自的配置，并复用漂移与重装', async (t) => {
  const { home, adapters, commands } = nativeFixtures(t)
  const name = 'agent_mesh'
  const existing = { transport: 'stdio', command: '/bin/cat', args: [] }
  await adapters.claude.apply(name, existing)
  const agents = {
    claude: { plugin: 'caller', host: 'claude-code', mcpCommand: commands.claude, connector: 'claude' },
    dsh: {
      plugin: 't3',
      host: 'dsh',
      connector: 'dsh',
      t3ProjectId: 'workspace',
      t3InstanceId: DSH_INSTANCE,
      runtimeMode: 'full-access',
    },
    codex: {
      plugin: 't3',
      host: 'codex',
      mcpCommand: commands.codex,
      connector: 'codex',
      t3ProjectId: 'workspace',
      t3InstanceId: 'codex',
      runtimeMode: 'auto',
    },
  }
  const mesh = await node(t, { plugins: hostPlugins, agents, config: { mcp: { nodeDir: join(home, 'mcps'), targets: Object.keys(agents) } } })
  const library = mesh.ctx.meshMcps
  const args = (agent) => [MESH_BIN, 'mcp', '--host-file', mesh.config.agents[agent].hostFile]
  const result = await library.distributeAll()
  assert.equal(result.skipped.find((r) => r.target === 'test/claude')?.status, 'skipped-unmanaged')
  assert.equal((await adapters.claude.list()).get(name).command, existing.command)
  assert.deepEqual((await library.reinstall(name, 'test/claude')).reinstalled, [])
  assert.equal(existsSync(join(home, 'mcps', name)), false)

  await adapters.claude.remove(name)
  await library.distributeAll()
  for (const agent of ['claude', 'codex', 'dsh']) {
    const entry = (await adapters[agent].list()).get(name)
    assert.equal(entry.transport, 'stdio')
    assert.equal(entry.command, process.execPath)
    assert.deepEqual(entry.args, args(agent))
  }
  assert.ok(!(await library.listShared()).items.some((item) => item.name === name))
  const [builtin] = (await library.list()).items
  assert.equal(builtin.builtin, true)
  assert.equal(builtin.version, PRODUCT_VERSION)
  assert.equal(builtin.distributions.length, 3)
  assert.ok(builtin.distributions.every((row) => row.builtin && row.version === PRODUCT_VERSION))
  const detail = await library.read(name)
  assert.equal(detail.builtin, true)
  assert.equal(detail.tools.length, builtin.toolCount)
  assert.ok(detail.tools.some((tool) => tool.name === 'agent_mesh_mcp_read' && tool.inputSchema))
  assert.deepEqual(
    detail.versions.map((entry) => entry.version),
    [PRODUCT_VERSION],
  )
  assert.deepEqual(detail.launch.args, [MESH_BIN, 'mcp', '--host-file', '<Agent 身份文件>'])
  assert.ok(!JSON.stringify(detail).includes(mesh.config.agents.claude.hostFile))
  assert.ok(Number.isFinite(Date.parse(detail.updatedAt)))
  assert.equal(mesh.store.audits('mcp_audit').filter((row) => row.op === 'distribute').length, 3)

  await adapters.dsh.apply(name, existing)
  assert.equal((await library.distributeAll()).skipped.find((r) => r.target === 'test/dsh').status, 'drifted')
  assert.equal((await adapters.dsh.list()).get(name).command, existing.command)
  assert.equal((await library.read(name)).distributions.find((r) => r.targetAgentId === 'test/dsh').status, 'drifted')
  await runCli(['mcp-lib', 'reinstall', '--name', name, '--target', 'test/dsh', '--host-file', mesh.config.agents.claude.hostFile])
  assert.deepEqual((await adapters.dsh.list()).get(name).args, args('dsh'))
  await assert.rejects(mesh.host.command(operator, 'mcp.update', change(name)), { code: -32602 })
  await assert.rejects(runCli(['mcp-lib', 'update', '--name', name, '--delete', '--host-file', mesh.config.agents.claude.hostFile]), { code: -32602 })
})

test('主节点串行获取工具，按版本缓存、巡检补拉并清除历史结果', async (t) => {
  // provenance: synthetic MCP fixtures, all requests are loopback.
  const { library, store } = fixture(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const requests = []
  let failing = true
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const frame = JSON.parse(body)
    if (frame.id === undefined) return res.writeHead(202).end()
    if (frame.method === 'initialize') {
      requests.push(req.url)
      if (req.url === '/first' && requests.length === 1) {
        started.resolve()
        await release.promise
      }
      if (req.url === '/second' && failing) return res.writeHead(503).end('synthetic upstream reason')
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: frame.id,
        result: frame.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [{ name: req.url.slice(1) }] },
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    release.resolve()
    return new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections()
    })
  })
  const name = 'cached-tools'
  const update = (path) => library.update(change(name, http(name, { url: `http://127.0.0.1:${server.address().port}/${path}` })))
  const cached = (version) => store.get('mcp-tools', `${name}@${version}`)
  assert.equal((await update('first')).version, '1.0.0')
  await started.promise
  assert.deepEqual((await library.read(name)).tools, [])
  assert.equal((await library.list()).items[0].toolCount, undefined)
  assert.equal((await update('second')).version, '1.0.1')
  assert.deepEqual(requests, ['/first'])
  release.resolve()
  const failed = await until(() => cached('1.0.1'))
  assert.deepEqual(cached('1.0.0').tools, [{ name: 'first' }])
  assert.equal(failed.error, 'HTTP 503 Service Unavailable: synthetic upstream reason')
  assert.equal((await library.read(name)).toolsError, failed.error)
  assert.deepEqual(requests, ['/first', '/second'])

  await library.tick()
  assert.deepEqual(requests, ['/first', '/second'])
  failing = false
  const retryAt = Date.parse(failed.checkedAt) + 60 * 60 * 1000
  t.mock.method(Date, 'now', () => retryAt)
  await library.tick()
  await until(() => cached('1.0.1')?.tools)
  assert.deepEqual((await library.read(name)).tools, [{ name: 'second' }])

  const initialCheck = cached('1.0.0').checkedAt
  await library.rollback({ name, version: '1.0.0' })
  await until(() => cached('1.0.0')?.checkedAt !== initialCheck)
  assert.deepEqual(requests, ['/first', '/second', '/second', '/first'])
  assert.equal((await library.read(name)).version, '1.0.0')
  await library.update({ name, delete: true })
  assert.deepEqual(store.all('mcp-tools'), [])

  assert.equal((await update('first')).version, '1.0.0')
  await until(() => cached('1.0.0')?.tools)
  store.del('mcp-tools', `${name}@1.0.0`)
  Date.now.mock.mockImplementation(() => retryAt + 60000)
  await library.tick()
  assert.deepEqual(await until(() => cached('1.0.0')?.tools), [{ name: 'first' }])
})

test('MCP sync 清理退网 Agent 的安装和失败登记，并保留现役目标', async (t) => {
  const { library, store } = fixture(t, {}, { agents: { dsh: {} } })
  const bucket = 'mcp-installations'
  const failures = 'mcp-distribution-failures'
  const removedAgent = 'dsh-acp'
  const retained = { name: 'hindsight', agent: 'dsh', installedHash: 'fixture' }
  store.put(bucket, 'dsh/hindsight', retained)
  store.put(bucket, removedAgent + '/hindsight', { ...retained, agent: removedAgent })
  for (const name of ['hindsight', 'agent_mesh']) {
    const target = 'local/' + removedAgent
    store.put(failures, target + '/' + name, { name, target, status: 'failed', error: 'unavailable' })
  }
  assert.equal(library.installations().filter((row) => row.distribution.targetAgentId === 'local/dsh-acp').length, 2)
  const report = await library.distributeAll()
  assert.deepEqual(
    report.undistributed.map(({ name, target, reason }) => ({ name, target, reason })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: 'agent_mesh', target: 'local/dsh-acp', reason: 'agent-removed' },
      { name: 'hindsight', target: 'local/dsh-acp', reason: 'agent-removed' },
    ],
  )
  assert.ok(report.skipped.every((row) => row.target !== 'local/dsh-acp'))
  assert.deepEqual(
    store.all(bucket).map(({ key }) => key),
    ['dsh/hindsight'],
  )
  assert.deepEqual(store.all(failures), [])
  assert.equal(store.audits('mcp_audit').filter(({ event }) => event.reason === 'agent-removed').length, 2)
  assert.deepEqual((await library.distributeAll()).undistributed, [])
})
