import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { MESH_BIN } from '@agent-mesh/infra/paths'
import { Store } from '@agent-mesh/store'
import { installationOwners } from '../apps/web/src/model/library-model.js'
import { commandResolvable } from '../packages/collab/library/lib/config.js'
import { McpLibrary } from '../packages/collab/library/lib/mcp/library.js'
import { validateConfig } from './config.mjs'
import { hostPlugins, pluginResolver, tmpRoot } from './helpers.mjs'

// provenance: synthetic in-memory host driver standing in for a host CLI that cannot be started.
function fakeDriver() {
  const entries = new Map()
  const state = { broken: true }
  const fail = () => {
    const e = new Error('spawn claude ENOENT')
    e.code = 'ENOENT'
    throw e
  }
  return {
    state,
    entries,
    driver: {
      transports: ['stdio', 'http'],
      async list() {
        if (state.broken) fail()
        return new Map(entries)
      },
      async apply(name, entry) {
        if (state.broken) fail()
        entries.set(name, entry)
      },
      async remove(name) {
        entries.delete(name)
      },
    },
  }
}

function fixture(t) {
  const root = tmpRoot()
  const store = new Store(':memory:')
  const fake = fakeDriver()
  const config = { nodeId: 'mesh-test', alias: 'local', stateDir: root, mcp: { nodeDir: join(root, 'node-mcps'), targets: ['claude'] } }
  const library = new McpLibrary(config, store, null, MESH_BIN, (id) => (id === 'claude' ? fake.driver : undefined))
  t.after(async () => {
    await library.close()
    store.close()
  })
  return { library, fake }
}

const definition = (name) => ({ name, auth: 'none', transport: 'http', url: 'https://example.invalid/mcp' })

test('宿主 CLI 拉不起来时分发失败可见，修好后 reinstall 会装上并清掉失败', async (t) => {
  const { library, fake } = fixture(t)
  await library.update({ name: 'health', text: JSON.stringify(definition('health')) })
  const report = await library.distributeAll()
  const skipped = report.skipped.find((s) => s.target === 'local/claude')
  assert.equal(skipped.name, 'health')
  assert.equal(skipped.status, 'failed')
  assert.match(skipped.error, /spawn claude ENOENT/)

  // 列表与详情带上失败行，而不是只显示节点副本的「已同步」
  const failed = (await library.read('health')).distributions.find((d) => d.targetAgentId === 'local/claude')
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /ENOENT/)
  assert.ok(failed.failedAt)
  assert.equal((await library.list()).items.find((i) => i.name === 'health').distributions.find((d) => d.targetAgentId === 'local/claude').status, 'failed')

  // 修好宿主命令后，reinstall 对从没装上的目标照常安装，不再静默返回空
  fake.state.broken = false
  const again = await library.reinstall('health', 'local/claude')
  assert.deepEqual(
    again.reinstalled.map((r) => r.target),
    ['local/claude'],
  )
  assert.ok(fake.entries.has('health'))
  const ok = (await library.read('health')).distributions.find((d) => d.targetAgentId === 'local/claude')
  assert.equal(ok.status, 'synced')
  assert.equal(ok.error, undefined)
})

test('config check 在宿主 MCP 命令找不到时提醒配 mcpCommand', () => {
  const root = tmpRoot()
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const exe = join(bin, 'claude')
  writeFileSync(exe, '#!/bin/sh\n')
  chmodSync(exe, 0o755)
  assert.equal(commandResolvable('claude', { PATH: bin }), true)
  assert.equal(commandResolvable('claude', { PATH: join(root, 'empty') }), false)
  assert.equal(commandResolvable(exe), true)
  assert.equal(commandResolvable(join(root, 'missing')), false)

  const config = (agent) => ({
    schemaVersion: 'mesh.config/2',
    nodeId: 'fixture',
    alias: 'test',
    stateDir: root,
    agents: {
      claude: { plugin: 't3', host: 'claude-code', connector: 'claude', t3ProjectId: 'workspace', t3InstanceId: 'claudeAgent', runtimeMode: 'auto', ...agent },
    },
    mcp: { targets: ['claude'] },
  })
  const options = { plugins: pluginResolver(hostPlugins) }
  const missing = validateConfig(config({ mcpCommand: join(root, 'nope', 'claude') }), process.env, options)
  assert.ok(
    missing.warnings.some((w) => /MCP 配置命令 .*找不到/.test(w)),
    missing.warnings.join('\n'),
  )
  const present = validateConfig(config({ mcpCommand: exe }), process.env, options)
  assert.ok(!present.warnings.some((w) => /MCP 配置命令/.test(w)))
})

test('控制台：没装上的 Agent 标「安装失败」并带原因', () => {
  const owners = installationOwners({
    version: '1.0.0',
    distributions: [
      { targetAgentId: 'cloud/claude', status: 'failed', error: 'spawn claude ENOENT', failedAt: '2026-12-12T00:00:00Z' },
      { targetAgentId: 'cloud/dsh', status: 'synced', version: '1.0.0' },
    ],
  })
  const claude = owners.find((o) => o.key === 'cloud/claude')
  assert.equal(claude.state, 'failed')
  assert.equal(claude.error, 'spawn claude ENOENT')
  assert.equal(owners.find((o) => o.key === 'cloud/dsh').state, 'ok')
})
