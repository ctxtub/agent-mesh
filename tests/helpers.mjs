import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CAPABILITIES, extensionsWith, overlayPlugins, runtimePlugin, runtimePlugins } from '@agent-mesh/base'
import feishu from '@agent-mesh/channel-feishu'
import wechat from '@agent-mesh/channel-wechat'
import { definePlugin, provide } from '@agent-mesh/host'
import { Host } from '@agent-mesh/host/host'
import { SecretRegistry } from '@agent-mesh/infra/secrets'
import { sleep, uid } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { $driverOverrides, $recoveryQueryMs } from '../packages/collab/tasks/lib/api.js'
import { validateConfig } from './config.mjs'
import { FixtureDriver, manifest as fakeManifest } from './fixtures/plugins/fake/manifest.mjs'
import { modelMetaConfig } from './model-meta.mjs'
// 测试默认使用合成宿主（tests/fixtures/plugins/fake，provenance synthetic），经 MeshNode 的
// plugins 注入，不改写生产清单对象。需要真实宿主插件的测试显式传 plugins: hostPlugins。
export const fixturePlugins = { fake: fakeManifest }
export { FixtureDriver }
export const hostPlugins = runtimePlugins
const channelPlugins = { feishu, wechat }
/** 渠道插件换上假工厂，配合 extra 使用；校验与脱敏仍走真实声明。 */
export const withFactories = (factories) =>
  Object.entries(factories).map(([id, create]) => {
    const { apply, inject, provide, ...def } = channelPlugins[id]
    return definePlugin({ ...def, extensions: { ...def.extensions, channel: { ...def.extensions.channel, create } } })
  })
/** validateConfig 的宿主解析器，缺省解析合成表。 */
export const pluginResolver =
  (plugins = fixturePlugins) =>
  (name) =>
    runtimePlugin(name, plugins)
export const TOKEN = 'fixture-only-network-token-00000000000000'
export const BRIDGE_TOKEN = 'fixture-only-bridge-token-0000000000000000'
// 临时根目录兜底清理：未传 t 的调用点与中断退出的进程走不到 t.after，单目录约 5.7 MB。
// 所有经 node() 使用的根目录登记进 tmpRoots，进程退出与 SIGINT/SIGTERM 时删除；
// 信号处理后重新发信号给自身，进程照常按该信号终止（once 已摘除本监听器，不会递归）。
const tmpRoots = new Set()
const sweepTmpRoots = () => {
  for (const directory of tmpRoots) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {}
  }
}
process.on('exit', sweepTmpRoots)
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    sweepTmpRoots()
    process.kill(process.pid, signal)
  })
// 各测试自建的临时根目录一律经本函数创建并登记到 tmpRoots 兜底集合——
// 中断退出与未挂 t.after 的调用点也能被进程退出钩子统一清理。
export function tmpRoot(prefix = 'mesh-test-') {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  tmpRoots.add(directory)
  return directory
}
// 节点技能副本缺省落在 os.homedir()/.config/agent-mesh/skills：import 时把 HOME
// 指到临时目录（POSIX 下 os.homedir() 优先读 $HOME），保证任何测试（含把
// n.config.skills 整个替换成不含 nodeDir 的对象）都不会写进真实 HOME。
process.env.HOME = tmpRoot('mesh-test-home-')
process.env.XDG_CONFIG_HOME = join(process.env.HOME, '.config')
process.env.XDG_DATA_HOME = join(process.env.HOME, '.local', 'share')
export async function node(t, { drivers, agents, config = {}, root, plugins = fixturePlugins, recoveryQueryMs, ports = [], extra = [] } = {}) {
  const directory = root ?? tmpRoot()
  tmpRoots.add(directory)
  agents = agents
    ? Object.fromEntries(Object.entries(agents).map(([id, a]) => [id, typeof a === 'object' && a !== null ? { ...a } : a]))
    : Object.fromEntries(
        [...(drivers?.keys() ?? ['one', 'two'])].map((id) => {
          const cwd = join(directory, id)
          mkdirSync(cwd, { recursive: true })
          return [id, { plugin: 'fake', cwd, connector: id }]
        }),
      )
  for (const a of Object.values(agents)) {
    if (a && typeof a === 'object' && !a.plugin) a.plugin = 'fake'
  }
  const instanceRoot = join(directory, 'instance')
  // 既有 IPC 夹具继续用固定合成令牌。签发与轮换测试直接启动 MeshNode。
  const stateDir = config.stateDir ?? join(directory, 'state')
  for (const [id, a] of Object.entries(agents)) {
    if (!a || typeof a !== 'object') continue
    a.connector ??= id
    const hostFile = a.hostFile ?? join(stateDir, id + '-host.json')
    if (existsSync(hostFile)) continue
    mkdirSync(dirname(hostFile), { recursive: true })
    writeFileSync(hostFile, JSON.stringify({ socket: join(instanceRoot, 'control.sock'), connectorId: a.connector, token: TOKEN, agentId: id }), {
      mode: 0o600,
    })
  }
  const input = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'node-test',
    alias: 'test',
    stateDir: join(directory, 'state'),
    listen: { host: '127.0.0.1', port: 0 },
    agents,
    peers: { peer: { alias: 'peer-node', inboundSecretEnv: 'TEST_TOKEN' } },
    pollMs: 30,
    ...config,
    channel: { ...config.channel, modelMeta: { ...modelMetaConfig, ...config.channel?.modelMeta } },
  }
  drivers ??= new Map(Object.keys(agents).map((id) => [id, new FixtureDriver()]))
  const mesh = await new MeshNode(input, {
    instanceRoot,
    drivers,
    env: { TEST_TOKEN: TOKEN, BRIDGE_TOKEN },
    plugins,
    extra,
    ports: [...(recoveryQueryMs === undefined ? [] : [provide($recoveryQueryMs, recoveryQueryMs)]), ...ports],
  }).start()
  mesh.test = { directory, input, instanceRoot, drivers, plugins }
  // 目录不从 tmpRoots 摘除：mesh.close() 后仍可能有晚到的 stateDir 写入
  // （如通道目录同步补写 state/models-dev.json）把已删目录重建，退出钩子
  // 兜底再扫一遍；重复 rmSync(force) 幂等无害。
  t?.after(async () => {
    await mesh.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return mesh
}
/**
 * 只挂载底座、扩展和能力插件：不监听端口、不建控制 socket、不调用 start。
 * 需要替换外部依赖时用 ports: [provide($x, 值)]，参见各包 api.ts。
 */
export async function hostFixture(t, { config = {}, capabilities = CAPABILITIES, ports = [], extra = [], plugins = fixturePlugins, drivers, env = {} } = {}) {
  const stateDir = config.stateDir ?? tmpRoot()
  mkdirSync(stateDir, { recursive: true })
  const validated = validateConfig(
    {
      schemaVersion: 'mesh.config/2',
      nodeId: 'node-test',
      alias: 'test',
      agents: { one: { plugin: 'fake', connector: 'one' } },
      ...config,
      stateDir,
      channel: { ...config.channel, modelMeta: { ...modelMetaConfig, ...config.channel?.modelMeta } },
    },
    env,
    { plugins: pluginResolver(plugins) },
  )
  const store = new Store(validated.db)
  const host = await Host.create({
    config: validated,
    store,
    plugins: overlayPlugins([...extensionsWith(plugins), ...capabilities], extra),
    env,
    secrets: new SecretRegistry(validated),
    hosts: { get: (name) => runtimePlugin(name, plugins), names: () => Object.keys(plugins) },
    ports: [...(drivers ? [provide($driverOverrides, drivers)] : []), ...ports],
  })
  const close = async () => {
    await host.close()
    store.close()
  }
  t?.after(close)
  return { host, store, config: validated, ctx: host.ctx, stateDir, close }
}

/** 测试内自签证书（SAN 含入口域名与回环 IP），私钥与证书都落在给定目录。 */
export function makeCertificate(dir, name = 'origin') {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(dir, `${name}.key`),
      '-out',
      join(dir, `${name}.crt`),
      '-days',
      '2',
      '-subj',
      '/CN=mesh.example.com',
      '-addext',
      'subjectAltName=DNS:mesh.example.com,IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  chmodSync(join(dir, `${name}.key`), 0o600)
  return { certPath: join(dir, `${name}.crt`), keyPath: join(dir, `${name}.key`), cert: readFileSync(join(dir, `${name}.crt`), 'utf8') }
}

export const request = (text = 'hello', extra = {}) => ({ message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text }], ...extra } })
export async function rpc(mesh, agent, method, params = {}, token = TOKEN, headers = {}) {
  const r = await fetch(`${mesh.http.url}${agent === null ? '/mesh' : `/a2a/${agent}`}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0', authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: uid(), method, params }),
  })
  return { status: r.status, data: await r.json() }
}
// 等到状态为止：上限只在真失败时才会用满，并发跑时机器忙也不误报。
export async function until(fn, timeout = 15000) {
  const end = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= end) throw new Error('Condition timed out')
    await sleep(15)
  }
}
// A PID file may exist before its writer has populated it.
export function waitForPid(file) {
  return until(() => {
    try {
      const pid = Number(readFileSync(file, 'utf8'))
      return Number.isSafeInteger(pid) && pid > 1 && pid
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return false
    }
  })
}

// Wait for the dispatch/continuation to reach an observable outcome instead of
// making the production command's initial wait budget part of the assertion.
export async function taskCommand(mesh, scope, method, args) {
  const command = (name, params) => mesh.host.command(scope, name, params)
  const result = await command(method, { ...args, waitMs: 0 })
  return settleTask(result, command)
}

export async function settleTask(result, command) {
  if (result.disposition !== 'pending') return result
  return until(async () => {
    const current = await command('task.get', { ref: result.delegationRef, refresh: false })
    return current.disposition !== 'pending' && current
  }, 15000)
}

// 进程内调用 CLI：参数解析、--help 与 IPC 透传直接走 transport main，输出收集到返回值；
// 宿主插件 CLI 仍直接 console.log，调用期间一并截获。与子进程相比只少了 bin/agent-mesh.mjs
// 把错误打印成 JSON 的一层（错误在这里以异常抛出）。
export async function cliMain(args, { stdin } = {}) {
  const { main } = await import('../apps/cli/lib/index.js')
  const lines = [],
    written = []
  const log = console.log
  console.log = (line) => {
    lines.push(String(line))
  }
  let code
  try {
    code = await main(args, { out: (line) => lines.push(line), write: (text) => written.push(text), stdin })
  } finally {
    console.log = log
  }
  const stdout = (lines.length ? lines.join('\n') + '\n' : '') + written.join('')
  return { code, stdout }
}

export function link(a, label, b, agent = 'one', mode = 'poll') {
  delete b.config.peers.peer
  b.config.peers[a.config.nodeId] = { ...b.config.peers[a.config.nodeId], alias: a.config.alias, inboundToken: TOKEN }
  a.config.peers[b.config.nodeId] = { ...a.config.peers[b.config.nodeId], alias: label, baseUrl: b.http.url, token: TOKEN, timeoutMs: 3000 }
}
export const operator = { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }

export function observeRequests(driver) {
  const calls = []
  const connect = driver.connect.bind(driver)
  driver.connect = (...connectionArgs) => {
    const rpc = connect(...connectionArgs)
    const request = rpc.request.bind(rpc)
    rpc.request = (method, params, ...options) => {
      calls.push({ method, params })
      return request(method, params, ...options)
    }
    return rpc
  }
  return calls
}
