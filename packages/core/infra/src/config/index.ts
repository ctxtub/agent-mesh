/**
 * mesh.config/2 的校验与归一化。只读环境变量解析密钥引用，不读写文件、不访问网络。
 *
 * 顶层、监听、Agent 与 peers 在这里校验，能力段由各插件包声明并校验。
 * 宿主表和配置段都由调用方注入。
 */
import { isIP } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { IdentifierSchema } from '@agent-mesh/contracts/source'
import { ensure, integer, MeshError, object, url } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { type Env, secret } from '../secrets.ts'
import { type ConsolePublicConfig, consolePublic } from './console.ts'
import { type ConfigSection, parseSections } from './sections.ts'
import { boundedString, type Loose, loopback, type MeshTopology, onlyKeys, type PluginConfigShape, type PluginResolver, slug } from './shared.ts'

export type { ConsolePublicConfig } from './console.ts'
export { type McpPublicConfig, mcpPublic } from './mcp-public.ts'
export { parsePublicListen } from './public-entry.ts'
export { type ConfigSection, objectSection, type SecretUse, type SectionContext } from './sections.ts'
export { boundedString, deviceRoot, type Loose, loopback, type MeshTopology, onlyKeys, type PluginConfigShape, type PluginResolver } from './shared.ts'

/** 归一化后的配置。各能力段由所属的包用声明合并补上类型。 */
export interface MeshConfig extends Loose {
  nodeId: string
  stateDir: string
  db: string
  agents: Record<string, Loose>
  warnings: string[]
  peers: Record<string, Loose>
  pushTargets: unknown[]
  topology: MeshTopology
  alias?: string
  /** 给用户看的设备名，例如「Mac mini」；没写就用 alias。 */
  displayName?: string
  automation?: AutomationConfig
  console?: { public: ConsolePublicConfig }
}
/** automation 段：定时任务、通知和助理共用一个总开关，其余键由各包声明。 */
export interface AutomationConfig {
  enabled: boolean
}

function resolveTopology(value: unknown, localNames: unknown[], peers: Record<string, Loose>): MeshTopology {
  if (value === undefined) return { role: 'standalone', primary: null }
  ensure(object(value), 'topology must be an object')
  const { primary } = value as Loose
  ensure(Value.Check(IdentifierSchema, primary), 'topology.primary must be a node name')
  if (localNames.includes(primary)) return { role: 'primary', primary: null }
  const peer = Object.entries(peers).find(([key, p]) => key === primary || p.alias === primary)
  if (!peer?.[1].baseUrl) throw new MeshError(-32602, 'topology.primary must resolve to this node or a peer with baseUrl')
  return { role: 'secondary', primary: peer[0] }
}

const displayName = (value: unknown, label: string) =>
  ensure(
    value === undefined || (typeof value === 'string' && value.trim() === value && Value.Check(boundedString(32), value)),
    `${label} must be a name of 1..32 characters`,
  )

/** 不属于任何配置段的顶层键。 */
const TOP_KEYS = [
  'schemaVersion',
  'nodeId',
  'alias',
  'displayName',
  'stateDir',
  'listen',
  'tls',
  'publicBaseUrl',
  'agents',
  'defaultAgent',
  'peers',
  'pushTargets',
  'topology',
  'pollMs',
  'cancelMs',
  'rateLimit',
  'console',
]
const PEER_KEYS = new Set(['alias', 'displayName', 'baseUrl', 'secretEnv', 'inboundSecretEnv', 'timeoutMs', 'platform'])

/**
 * 校验并归一化 mesh.config/2，返回新的配置，不修改入参；不认识的键直接拒绝。
 * 宿主表 plugins 与配置段 sections 由装配方注入，默认取 @agent-mesh/base。
 * 副作用：读 env 解析 secretEnv 引用。失败方式：throw MeshError(-32602)。
 */
export function validateConfig(
  input: unknown,
  env: Env = process.env,
  { plugins, sections = [] }: { plugins: PluginResolver; sections?: readonly ConfigSection[] },
): MeshConfig {
  ensure(object(input) && input.schemaVersion === 'mesh.config/2', 'Expected mesh.config/2')
  const c = structuredClone(input) as Loose
  onlyKeys(c, new Set([...TOP_KEYS, ...sections.map(({ key }) => key.split('.')[0])]), '')
  c.warnings = []
  slug(c.nodeId)
  slug(c.alias)
  displayName(c.displayName, 'displayName')
  ensure(isAbsolute((c.stateDir ?? '') as string), 'stateDir must be absolute')
  c.listen ??= { host: '127.0.0.1', port: 9900 }
  const listen = c.listen as Loose
  // 监听面只接受显式 IP 或回环名，不接受通配；非回环必须配 TLS。
  ensure(loopback(listen.host) || isIP(listen.host as string), 'Listen host must be an explicit IP')
  ensure(!['0.0.0.0', '::'].includes(listen.host as string), 'Wildcard listeners are not allowed')
  listen.port = integer(listen.port as number | undefined, 9900, 0, 65535)
  if (!loopback(listen.host)) ensure((c.tls as Loose | undefined)?.certFile && (c.tls as Loose | undefined)?.keyFile, 'Non-loopback requires TLS')
  if (c.publicBaseUrl) {
    // 只接受裸 origin（无路径和查询），非回环必须是 https。
    const u = url(c.publicBaseUrl)
    ensure(u.pathname === '/' && !u.search, 'publicBaseUrl must be an origin')
    ensure(u.protocol === 'https:' || loopback(u.hostname), 'Public HTTP is loopback-only')
    c.publicBaseUrl = u.origin
  }
  ensure(object(c.agents) && Object.keys(c.agents).length > 0, 'At least one agent is required')
  const agents = c.agents as Record<string, unknown>
  const shape = (name: unknown): PluginConfigShape => ensure(plugins(name) ?? null, 'Unknown runtime plugin') as PluginConfigShape
  const connectors = new Set<string>()
  const environmentChecks = new Map<NonNullable<PluginConfigShape['configureEnvironment']>, Loose[]>()
  for (const [id, raw] of Object.entries(agents)) {
    slug(id)
    ensure(object(raw), 'Invalid agent')
    const a = raw as Loose
    const plugin = shape(a.plugin)
    plugin.configure?.(a, { secret, loopback, env })
    if (plugin.configureEnvironment) {
      const check = plugin.configureEnvironment
      if (!environmentChecks.has(check)) environmentChecks.set(check, [])
      environmentChecks.get(check)!.push(a)
    }
    if (a.connector !== undefined) {
      slug(a.connector)
      ensure(!connectors.has(a.connector as string), 'Duplicate Agent connector')
      connectors.add(a.connector as string)
    } else ensure(!plugin.connectorRequired, 'Connector not configured')
    if (a.hostFile !== undefined) ensure(typeof a.hostFile === 'string' && isAbsolute(a.hostFile), 'Runtime requires an absolute hostFile')
    a.skills ??= ['general']
    ensure(Value.Check(Type.Array(Type.String(), { minItems: 1 }), a.skills), 'Invalid skills')
  }
  for (const [check, members] of environmentChecks) check(members)
  const receiver = (id: unknown): unknown => agents[id as string] && shape((agents[id as string] as Loose).plugin).inbound !== false
  if (c.defaultAgent) ensure(receiver(c.defaultAgent), 'Unknown or caller-only defaultAgent')
  c.peers ??= {}
  c.pushTargets ??= []
  ensure(object(c.peers) && Array.isArray(c.pushTargets), 'Invalid configuration')
  const names = new Set([c.nodeId, c.alias])
  const inboundTokens = new Set<string>()
  for (const [target, p] of Object.entries(c.peers as Record<string, Loose>)) {
    slug(target)
    ensure(object(p), 'Invalid peer')
    onlyKeys(p, PEER_KEYS, `peers.${target}`)
    slug(p.alias)
    displayName(p.displayName, `peers.${target}.displayName`)
    ensure(!names.has(target) && !names.has(p.alias), 'Duplicate peer nodeId or alias')
    names.add(target)
    names.add(p.alias)
    ensure((p.baseUrl !== undefined) === (p.secretEnv !== undefined), 'baseUrl and secretEnv must be configured together')
    ensure(p.baseUrl !== undefined || p.inboundSecretEnv !== undefined, 'Peer requires baseUrl or inboundSecretEnv')
    if (p.baseUrl !== undefined) {
      const u = url(p.baseUrl)
      ensure(u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password, 'Peer baseUrl must be an origin')
      ensure(u.protocol === 'https:' || (u.protocol === 'http:' && loopback(u.hostname)), 'Peer HTTP is loopback-only')
      p.baseUrl = u.origin
      p.token = secret(p, env)
    }
    if (p.inboundSecretEnv !== undefined) {
      p.inboundToken = secret({ secretEnv: p.inboundSecretEnv }, env)
      ensure(!inboundTokens.has(p.inboundToken as string), 'Duplicate inbound credential')
      inboundTokens.add(p.inboundToken as string)
    }
    p.timeoutMs = integer(p.timeoutMs as number | undefined, 30000, 100, 300000)
    if (p.platform !== undefined) ensure(Value.Check(boundedString(16), p.platform), 'Peer platform must be a string of 1..16 characters')
  }
  c.topology = resolveTopology(c.topology, [c.nodeId, c.alias], c.peers as Record<string, Loose>)
  for (const p of c.pushTargets as unknown[]) {
    const u = url(p)
    ensure(!u.search && (u.protocol === 'https:' || loopback(u.hostname)), 'Unsafe push target')
  }
  c.pollMs = integer(c.pollMs as number | undefined, 500, 20, 60000)
  c.cancelMs = integer(c.cancelMs as number | undefined, 10000, 100, 120000)
  c.rateLimit = integer(c.rateLimit as number | undefined, 6000, 1, 100000)
  parseSections(c as MeshConfig, sections, shape)
  if (c.console !== undefined) {
    if (!object(c.console)) throw new MeshError(-32602, 'console must be an object')
    onlyKeys(c.console, new Set(['public']), 'console')
    c.console = { public: consolePublic(c.console.public) }
  }
  c.db = join(c.stateDir as string, 'mesh.sqlite')
  return c as MeshConfig
}
