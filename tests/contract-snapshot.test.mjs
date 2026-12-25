/** 冻结对外契约：命令与工具、节点间方法、存储物理结构、授权边界、Agent Card、宿主能力。 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { pluginNames, runtimePlugin } from '@agent-mesh/base'
import { CONTROL_TOOL, TOOLS } from '@agent-mesh/contracts/commands'
import { validateDriver } from '@agent-mesh/contracts/driver'
import { TRANSCRIPT_DEFAULTS } from '@agent-mesh/contracts/transcript'
import { commandTable, routeOf, rpcTable, sectionTable } from '@agent-mesh/host/registry'
import { digest } from '@agent-mesh/kernel/crypto'
import { pluginCliHelp, storageRegistry } from '../apps/cli/lib/daemon.js'
import { AGENT_METHODS } from '../packages/collab/tasks/lib/agent-api.js'
import { FixtureDriver, node as fixture, hostPlugins } from './helpers.mjs'

// 有意改变契约时重新生成：UPDATE_SNAPSHOT=1 node --test tests/contract-snapshot.test.mjs
const UPDATE = process.env.UPDATE_SNAPSHOT === '1'
const BASELINE = new URL('./fixtures/contract-baseline.json', import.meta.url)

const sortKeysDeep = (v) =>
  Array.isArray(v)
    ? v.map(sortKeysDeep)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sortKeysDeep(v[k])]),
        )
      : v

/** 只收与运行环境无关的确定值；端口等随机值先归一化。 */
async function collect(mesh) {
  const { host, ctx, config, store } = mesh
  const plugins = host.plugins
  const commands = commandTable(plugins)
  const sections = sectionTable(plugins)
  const storage = storageRegistry(host, hostPlugins)
  const sql = (query) => store.db.prepare(query).all()
  const route = (section, params) => {
    const { ownership, singleMesh, operator, replica } = routeOf(sections, section, params)
    return { ownership, singleMesh, operator, replica }
  }
  const tool = (method) => TOOLS.find((item) => item.method === method)

  // 参数里故意带未登记的键：工具命令先被参数校验挡下，只有走到 operator 门禁的才计入，
  // 因此不会真的执行任何命令。
  const nonOperator = { id: 'snapshot-probe', agentId: 'one', deliveryMode: 'manual-inbox' }
  const operatorOnlyCommands = []
  for (const method of [...commands.keys()].sort())
    try {
      await host.command(nonOperator, method, { __probe__: true })
    } catch (error) {
      if (!/operator/i.test(error?.message ?? '')) continue
      assert.equal(error.code, -32004, method)
      operatorOnlyCommands.push(method)
    }

  // 固定设备类型，使字段形状与执行机无关。
  const info = await host.observation.local('info')
  const directory = await ctx.meshDirectory.list({ operator: true })
  const local = await ctx.meshDirectory.local('one')
  const session = await host.command({ id: 'snapshot-probe', agentId: 'one' }, 'session.info', {})
  const hosts = pluginNames().map((name) => [name, runtimePlugin(name)])
  return {
    database: {
      tables: sql("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(({ name }) => name),
      indexes: sql("SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name"),
      triggers: sql("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name"),
      userVersion: store.db.prepare('PRAGMA user_version').get().user_version,
      buckets: storage
        .filter(({ kind }) => kind === 'KV 桶')
        .map(({ name }) => name)
        .sort(),
    },
    commandMethods: [...commands.keys()].sort(),
    operatorOnlyCommands,
    a2aMethods: [...AGENT_METHODS, ...rpcTable(plugins).keys()].sort(),
    toolMethods: [...TOOLS, CONTROL_TOOL].map(({ method }) => method).sort(),
    taskSendTool: tool('task.send'),
    taskInputTool: tool('task.input'),
    agentsListTool: tool('agents.list'),
    modelsListTool: tool('models.list'),
    mcpReadTool: tool('mcp.read'),
    settingsTools: TOOLS.filter(({ method }) => method.startsWith('settings.')),
    assistantVoiceStorage: storage.filter(({ name }) => name === 'assistant/voice/'),
    assistantChannelStorage: storage.filter(({ name }) => ['assistant/channels/', 'assistant/media/'].includes(name)),
    observeSections: [...sections.keys()].sort(),
    observeInfoFields: Object.keys(info).sort(),
    observeAgentHost: info.agents[0].host,
    directoryAgentHost: directory.agents[0].host,
    observeSettingsInstallations: route('settings', { installationsOnly: true }),
    observeMcpDetail: route('mcps', { name: 'agent_mesh' }),
    observeSnapshotParams: Object.fromEntries([...sections].filter(([, def]) => def.replica?.params).map(([name, def]) => [name, def.replica.params])),
    mcpCalls: {
      route: route('mcpCalls'),
      config: config.mcp.callLog,
      storage: storage.find(({ name }) => name === 'mcp-calls/'),
    },
    channelDefaults: { remoteSyncIntervalMs: config.channel.remoteSyncIntervalMs },
    agentCard: JSON.parse(JSON.stringify(ctx.meshAgentApi.card('one', mesh.http.url)).replaceAll(mesh.http.url, '<BASE_URL>')),
    pluginCliHelp: pluginCliHelp(),
    modelProvider: Object.fromEntries(hosts.map(([name, { modelProvider = null }]) => [name, modelProvider])),
    driverDescribe: Object.fromEntries(hosts.filter(([, { Driver }]) => Driver).map(([name, { Driver }]) => [name, new Driver({ id: 'fixture' }).describe()])),
    nodeBuildFields: { mesh: Object.keys(local.mesh).sort(), daemon: Object.keys(session.daemon).sort() },
  }
}

test('契约快照：对外行为与冻结基线一致', async (t) => {
  // 用生产的宿主表，冻结的才是对外真实的能力。
  const mesh = await fixture(t, {
    agents: { one: { plugin: 't3', host: 'claude-code', connector: 'one', t3ProjectId: 'workspace', t3InstanceId: 'claudeAgent', runtimeMode: 'auto' } },
    plugins: hostPlugins,
    config: { mcp: {}, channel: { modelMeta: { url: 'http://127.0.0.1:1/', timeoutMs: 500 } } },
  })
  // 往返一次 JSON：基线只能表达 JSON 的形状，undefined 落盘即消失。
  const snapshot = JSON.parse(JSON.stringify(sortKeysDeep(await collect(mesh))))
  if (UPDATE) writeFileSync(BASELINE, `${JSON.stringify(snapshot, null, 2)}\n`)
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  assert.deepEqual(Object.keys(snapshot).sort(), Object.keys(baseline).sort(), '契约快照顶层节缺失或新增')
  for (const key of Object.keys(baseline)) assert.deepEqual(snapshot[key], baseline[key], `契约快照不一致: ${key}`)

  const card = mesh.ctx.meshAgentApi.card('one', mesh.http.url)
  const response = await fetch(`${mesh.http.url}/agents/one/agent-card.json`)
  assert.deepEqual(await response.json(), card, 'HTTP Agent Card 与 meshAgentApi.card 不一致')
  assert.equal(response.headers.get('etag'), `"${digest(card)}"`, 'etag 必须是 digest(card) 加引号')
})

test('public contracts: transcript limits and callable bind', () => {
  assert.deepEqual(TRANSCRIPT_DEFAULTS, { textBytes: 16384, eventBytes: 32768, maxEvents: 5000, idleMs: 300, maxMs: 5000 })
  const driver = new FixtureDriver()
  driver.bind = () => {}
  assert.doesNotThrow(() => validateDriver(driver))
  driver.bind = 1
  assert.throws(() => validateDriver(driver), /bind/)
})
