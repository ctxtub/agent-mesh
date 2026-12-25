/**
 * 来源证明（mesh source provenance，A2A 扩展 urn:agent-mesh:source:v1）。
 * 边界：定义来源映射与 wire 来源的形状与校验；身份签发与凭据校验属于 auth/infra，
 *      本文件只做形状判定与来源一致性比较。
 */

import { digest } from '@agent-mesh/kernel/crypto'
import { ensure } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

export const SOURCE_EXTENSION = 'urn:agent-mesh:source:v1'

/** 节点与 agent 标识符形状：小写字母开头，小写字母数字连字符，最长 63 字符。 */
export const IdentifierSchema = Type.String({ pattern: '^[a-z][a-z0-9-]{0,62}$' })

/** wire 来源只允许 nodeId 加 agentId 或助理标记，键集合之外即非法。 */
const WireSourceShape = Type.Object(
  {
    nodeId: Type.Optional(Type.Unknown()),
    agentId: Type.Optional(Type.Unknown()),
    assistant: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
)

type Loose = Record<string, unknown>

/** 调用方注入的节点配置面：只声明本文件读取的键。 */
export interface SourceConfig {
  nodeId?: unknown
  agents: Record<string, unknown>
  alias?: string
  peers?: Record<string, { alias?: string; inboundSecretEnv?: unknown }>
}

// 按对象身份登记进程内助理作用域：命令参数、IPC/HTTP 作用域和 wire 字段都无法取得这一身份。
const assistantScopes = new WeakSet<object>()
/** 只由装配根调用。 */
export function assistantScope<T extends object>(scope: T): T {
  assistantScopes.add(scope)
  return scope
}

/**
 * 构造本节点的来源记录；agentId 必须在本地 agents 表中存在。
 * 失败方式：未知 agent throw MeshError(-32602, 'Unknown local source agent')。
 */
export function localSource(config: SourceConfig, agentId?: string, scope?: object) {
  ensure(!agentId || config.agents[agentId], 'Unknown local source agent')
  const assistant = scope && assistantScopes.has(scope) ? { assurance: 'local-assistant' } : {}
  return { nodeId: config.nodeId, agentId: agentId ?? null, alias: config.alias, ...assistant }
}

// A node credential attests its configured agents; this is not per-agent authentication.
export function resolveSource(
  config: SourceConfig,
  principal: string,
  wire?: unknown,
  local?: { nodeId?: unknown; agentId?: string | null; alias?: string; assurance?: unknown },
) {
  if (local) {
    return {
      principal,
      nodeId: local.nodeId,
      agentId: local.agentId,
      alias: local.alias,
      assurance: local.agentId ? 'local-agent' : local.assurance === 'local-assistant' ? 'local-assistant' : 'unknown',
    }
  }
  const mapping = config.peers?.[principal]
  if (wire !== undefined) {
    ensure(Value.Check(WireSourceShape, wire), 'Invalid mesh source')
    const w = wire as Loose
    // 助理没有 Agent 编号：标记与 agentId 互斥，且同样只认节点凭据的背书。
    ensure(Value.Check(IdentifierSchema, w.nodeId) && (w.assistant ? !('agentId' in w) : Value.Check(IdentifierSchema, w.agentId)), 'Invalid mesh source')
    ensure(mapping && w.nodeId === principal, 'Source is not attested by this principal', -32004)
  }
  return {
    principal,
    nodeId: mapping ? principal : null,
    agentId: (wire as Loose | undefined)?.agentId ?? null,
    ...(mapping?.alias ? { alias: mapping.alias } : {}),
    assurance: wire ? ((wire as Loose).assistant ? 'node-assistant' : 'node-attested') : 'unknown',
  }
}

/** 来源同一性：比较 principal、nodeId、agentId 三项。 */
function sameSource(a: unknown, b: unknown): boolean {
  const identity = (s: unknown) => {
    const r = s as Loose | undefined
    return [r?.principal ?? null, r?.nodeId ?? null, r?.agentId ?? null]
  }
  return digest(identity(a)) === digest(identity(b))
}

// Existing records without provenance cannot be upgraded to an asserted Agent.
export function bindSource(previous: unknown, source: { agentId?: unknown }): void {
  ensure(previous === undefined ? !source.agentId : sameSource(previous, source), 'Source cannot change within a context or task', -32004)
}
