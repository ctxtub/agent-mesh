/** 技能、MCP、全局设定及其安装情况的观察段。 */
import { BUILTIN_MCP, TOOL_NAME } from '@agent-mesh/contracts/mcp-config'
import type { Host, Loose, SectionDef, SectionSource } from '@agent-mesh/host'
import { budgetMark, pageByBytes } from '@agent-mesh/host/paging'
import type { Scope } from '@agent-mesh/host/scopes'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import type { McpLibrary } from './mcp/library.ts'
import { mergeSettingsObservation, type SettingsLibrary, settingsInstallations } from './settings/library.ts'
import { brief } from './shared/brief.ts'
import type { SkillLibrary } from './skill/index.ts'

/** 主节点只定时取各节点的安装情况，再与自己的共享内容合成。间隔与各节点的同步周期一致。 */
const installationReplica = { intervalMs: 60000, params: { installationsOnly: true } }

function mergeInstallations(shared: unknown, installations: unknown, kind: string): { items: Loose[] } {
  if (!Array.isArray(installations)) throw new MeshError(-32602, `Invalid ${kind} installations`)
  const items = (shared as Loose)?.items
  if (!Array.isArray(items)) throw new MeshError(-32602, `Invalid shared ${kind} list`)
  const byName = new Map<string, Loose[]>()
  for (const { name, distribution } of installations) {
    const entries = byName.get(name) ?? []
    entries.push(distribution)
    byName.set(name, entries)
  }
  return { items: items.map((item) => ({ ...item, distributions: byName.get(item.name) ?? [] })) }
}

const mergeSkillInstallations = (shared: unknown, installations: unknown) => mergeInstallations(shared, installations, 'skill')

/** 内置 MCP 随各节点的产品版本走，按版本分组列出。 */
function mergeMcpInstallations(shared: unknown, installations: unknown): { items: Loose[] } {
  const merged = mergeInstallations(shared, installations, 'MCP')
  const groups = new Map<string, Loose[]>()
  for (const { name, distribution, builtinSummary } of installations as Loose[]) {
    if (!distribution.builtin) continue
    const group = groups.get(distribution.version) ?? []
    group.push({ name, distribution, builtinSummary })
    groups.set(distribution.version, group)
  }
  return {
    items: [
      ...merged.items.filter((item) => !item.builtin),
      ...[...groups].map(([version, group]) => ({
        name: group[0].name,
        version,
        transport: 'stdio',
        builtin: true,
        ...(group.find((entry) => entry.builtinSummary)?.builtinSummary ?? merged.items.find((item) => item.builtin && item.version === version)),
        distributions: group.map(({ distribution }) => distribution),
      })),
    ],
  }
}

async function readSkills(skills: SkillLibrary, p: Loose): Promise<unknown> {
  if (p.installationsOnly === true) return skills.installations()
  const ref = p.name ?? p.ref
  if (p.file !== undefined) {
    ensure(ref !== undefined, 'file requires name', -32602)
    return skills.readFileText(ref, p.file, p.version)
  }
  if (ref !== undefined) return skills.read(ref, p.version)
  if (p.contentOnly === true) return skills.listContent()
  if (!skills.isProxy) return skills.listLocal()
  const [shared, installations] = await Promise.all([skills.listShared(), skills.installations()])
  return mergeSkillInstallations(shared, installations)
}

function readMcpCalls(mcps: McpLibrary, p: Loose): Loose {
  const name = str(p.name, 'name', 32)
  const agent = p.agent === undefined ? undefined : str(p.agent, 'agent', 128)
  const tool = p.tool === undefined ? undefined : str(p.tool, 'tool', 128)
  ensure(!agent || /^[^/\s]+\/[a-z][a-z0-9_-]{0,62}$/.test(agent), 'Invalid MCP caller')
  ensure(!tool || TOOL_NAME.test(tool), 'Invalid MCP tool')
  ensure(p.outcome === undefined || p.outcome === 'failed-only', 'Invalid MCP outcome')
  ensure(p.method === undefined || p.method === 'tools/call' || p.method === 'all', 'Invalid MCP method')
  ensure(p.days === undefined || [1, 7, 30].includes(p.days), 'Invalid MCP days')
  const offset = integer(p.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = integer(p.limit, 50, 1, 200)
  const result = mcps.calls({ name, agent, tool, outcome: p.outcome, method: p.method, days: p.days, offset, limit })
  const { items, truncated } = pageByBytes(result.items)
  return { ...result, items, ...(truncated ? { truncated: budgetMark(items.length), nextCursor: offset + items.length } : {}) }
}

/** settings.read：指定版本的内容；details 为 true 时加上版本记录和各节点相对当前版本的安装情况。 */
export async function readSettings(settings: SettingsLibrary, { observation }: Host, scope: Scope, { version, details }: Loose): Promise<Loose> {
  const entry = await settings.readShared(version)
  if (details !== true) return brief(entry ?? { name: 'global' }, details)
  const current = entry && entry.version !== entry.currentVersion ? await settings.readShared() : entry
  const { meshes } = await observation.query(scope, { mesh: 'all', section: 'settings', installationsOnly: true })
  const failed = meshes.filter((row) => !row.ok)
  return {
    ...(entry ?? { name: 'global', versions: [] }),
    installations: meshes.flatMap((row) => (row.ok ? settingsInstallations(current, row.result) : [])),
    ...(failed.length ? { unavailable: failed.map(({ nodeId, alias, error }) => ({ nodeId, alias, error })) } : {}),
  }
}

/** 技能审计，从新到旧；before 从更早的 seq 继续。 */
function readAudit({ store }: SectionSource, p: Loose): Loose {
  ensure(str(p.domain, 'domain', 16) === 'skill', 'Unknown audit domain')
  const before = p.before !== undefined ? p.before : Number.MAX_SAFE_INTEGER
  const { items, truncated } = pageByBytes(
    store.audits('skill_audit', { ...(p.ref !== undefined ? { ref: str(p.ref, 'ref', 256) } : {}), before, limit: integer(p.limit, 200, 1, 1000) }),
  )
  return { domain: p.domain, items, ...(truncated ? { nextCursor: items.at(-1)?.seq, truncated: budgetMark(items.length) } : {}) }
}

export const LIBRARY_SECTIONS: Record<string, SectionDef> = {
  skills: {
    ownership: 'merged',
    // 本机的安装情况要扫描全部安装目录，合成其他节点时用不上。
    replica: { ...installationReplica, shared: { contentOnly: true }, merge: mergeSkillInstallations },
    variant: (p) => {
      if (p.installationsOnly === true) return { ownership: 'owned', singleMesh: true }
      if (['name', 'file', 'ref'].some((key) => p[key] !== undefined)) return { ownership: 'shared', singleMesh: true }
      return undefined
    },
    read: ({ meshSkills }, p) => readSkills(meshSkills, p),
  },
  mcpCalls: { ownership: 'shared', singleMesh: true, operator: true, read: ({ meshMcps }, p) => readMcpCalls(meshMcps, p) },
  mcps: {
    ownership: 'merged',
    replica: { ...installationReplica, merge: mergeMcpInstallations },
    variant: (p) => {
      if (p.installationsOnly === true) return { ownership: 'owned', singleMesh: true }
      // 内置 MCP 不在共享库里，每个节点各有自己的版本。
      if (p.name === BUILTIN_MCP) return { ownership: 'owned', singleMesh: true }
      if (p.name !== undefined) return { ownership: 'shared', singleMesh: true }
      return undefined
    },
    read: ({ meshMcps: mcps }, p) => {
      if (p.installationsOnly === true) return mcps.installations()
      if (p.name !== undefined) return mcps.read(p.name)
      return mcps.list()
    },
  },
  settings: {
    ownership: 'merged',
    replica: { ...installationReplica, merge: mergeSettingsObservation },
    variant: (p) => (p.installationsOnly === true ? { ownership: 'owned', replica: installationReplica } : undefined),
    read: ({ meshSettings: settings }, p) => (p.installationsOnly === true ? settings.distribution.installations() : settings.observe()),
  },
  audit: { ownership: 'owned', replica: 'store', readStore: (_ctx, p, source) => readAudit(source, p) },
}
