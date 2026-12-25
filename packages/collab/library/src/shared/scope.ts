import { MeshError } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>
export type KnownTargets = () => Map<string, Set<string> | null>
type ScopeTags = { mesh: string[]; agent: string[] }

/** Normalizes tag input (string, array or JSON) into a string array. */
export function normalizeTags(val: unknown): string[] {
  if (val === undefined || val === null) return []
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean)
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map((s) => String(s).trim()).filter(Boolean)
      } catch {}
    }
    return trimmed
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  return []
}

export function resolveScope(args: Loose, fields: Loose, existing?: Loose | null): ScopeTags {
  const mesh = normalizeTags(args.meshIds ?? args['agentMesh-meshId'] ?? fields['agentMesh-meshId'] ?? existing?.['agentMesh-meshId'] ?? ['*'])
  const agent = normalizeTags(args.agentIds ?? args['agentMesh-agentId'] ?? fields['agentMesh-agentId'] ?? existing?.['agentMesh-agentId'] ?? ['*'])
  return { mesh: mesh.length ? mesh : ['*'], agent: agent.length ? agent : ['*'] }
}

/** 可用写法：每个已知节点的 alias/agent 列表（alias 与 nodeId 指向同一集合，取后插入的键即 alias；未知节点不列）。 */
function available(known: Map<string, Set<string> | null>): string {
  const bySet = new Map<Set<string>, string>()
  for (const [key, set] of known) if (set) bySet.set(set, key)
  return [...bySet].map(([set, key]) => `${key}/{${[...set].sort().join(',')}}`).join(', ')
}

/** 校验新增标签；有不合格者抛 MeshError(-32602)，消息列出不合格标签与可用写法。 */
export function validateTags(next: ScopeTags, existing: Loose | null | undefined, known: Map<string, Set<string> | null>, kind: string): void {
  const oldMesh = new Set(normalizeTags(existing?.['agentMesh-meshId']))
  const oldAgent = new Set(normalizeTags(existing?.['agentMesh-agentId']))
  const bad: string[] = []
  for (const tag of next.mesh) {
    if (oldMesh.has(tag) || tag === '*' || known.has(tag)) continue
    bad.push(tag)
  }
  const anyUnknownNode = [...known.values()].some((v) => v === null)
  for (const tag of next.agent) {
    if (oldAgent.has(tag) || tag === '*') continue
    const slash = tag.indexOf('/')
    if (slash < 0) {
      if (anyUnknownNode || [...known.values()].some((v) => v?.has(tag))) continue
    } else {
      const node = tag.slice(0, slash),
        agent = tag.slice(slash + 1)
      if (known.has(node)) {
        const set = known.get(node)
        if (agent === '*' || set === null || set?.has(agent)) continue
      }
    }
    bad.push(tag)
  }
  if (!bad.length) return
  throw new MeshError(-32602, `Unknown ${kind} target tags: ${bad.join(', ')}. Available: ${available(known)}`)
}

const meshMatch = (meshIds: string[], localNodeId: string, localAlias: string | undefined): boolean =>
  meshIds.includes('*') || meshIds.includes(localNodeId) || Boolean(localAlias && meshIds.includes(localAlias))

export function matchesTarget(skill: Loose, localNodeId: string, localAlias: string | undefined, localAgentId: string): boolean {
  const meshIds = normalizeTags(skill['agentMesh-meshId'])
  const agentIds = normalizeTags(skill['agentMesh-agentId'])
  if (!meshIds.length || !agentIds.length) return false
  const fullAgentId = `${localAlias || localNodeId}/${localAgentId}`
  const agentMatch =
    agentIds.includes('*') ||
    agentIds.includes(fullAgentId) ||
    agentIds.includes(`${localNodeId}/${localAgentId}`) ||
    agentIds.includes(localAgentId) ||
    (localAlias && agentIds.includes(`${localAlias}/*`)) ||
    agentIds.includes(`${localNodeId}/*`)
  return Boolean(meshMatch(meshIds, localNodeId, localAlias) && agentMatch)
}

/** 节点副本命中：只看 `agentMesh-meshId` 是否覆盖本节点（'*'、nodeId 或 alias），不看 agentId。 */
export function matchesNode(skill: Loose, localNodeId: string, localAlias: string | undefined): boolean {
  const meshIds = normalizeTags(skill['agentMesh-meshId'])
  const agentIds = normalizeTags(skill['agentMesh-agentId'])
  if (!meshIds.length || !agentIds.length) return false
  return meshMatch(meshIds, localNodeId, localAlias)
}
