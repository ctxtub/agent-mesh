// 技能库和 MCP 库共用的数据处理：合并各节点的清单、排序、版本、写入者和安装情况。
import { agentRefParts, meshValue } from '../lib/api.js'
import { timeMs } from '../lib/format.js'

const rowKey = (item) => `${item.name}@${item.version ?? item.currentVersion ?? ''}`

/**
 * 合并各节点返回的同一份库清单：按名称和版本去重，安装记录按目标合并。
 * 几个节点都有的条目，优先取写入它的节点，其次取不是转发来的。
 */
export function libraryRows(meshes) {
  const rows = new Map()
  for (const mesh of meshes) {
    if (!mesh.ok) continue
    const node = meshValue(mesh) ?? ''
    for (const item of mesh.result.items ?? []) {
      if (!item.name) continue
      const key = rowKey(item)
      const incoming = Array.isArray(item.distributions) ? item.distributions : []
      const rank = (item.origin?.nodeId === node ? 2 : 0) + (item.remote ? 0 : 1)
      const found = rows.get(key)
      const distributions = [...(found?.row.distributions ?? [])]
      for (const d of incoming)
        if (d && typeof d === 'object' && !distributions.some((x) => x.targetNodeId === d.targetNodeId && x.targetAgentId === d.targetAgentId))
          distributions.push(d)
      if (!found || rank > found.rank) rows.set(key, { rank, row: { ...item, _key: key, _mesh: node, distributions } })
      else found.row.distributions = distributions
    }
  }
  return [...rows.values()].map(({ row }) => row)
}

/** 最近更新的在前，同时间按名称。 */
export const sortLibraryRows = (rows) =>
  [...(rows ?? [])].sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt) || String(a.name).localeCompare(String(b.name)))

/** 版本表：最新的在前，标出当前版本。 */
export const versionRows = (versions, current) =>
  [...(versions ?? [])].sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt)).map((v) => ({ ...v, current: current != null && v.version === current }))

/** 写入者：agentId 写成 node/agent 时拆开；管理员写入的没有 agentId，只有节点。 */
export const parseOrigin = (origin) => agentRefParts(typeof origin?.agentId === 'string' ? origin.agentId : '', String(origin?.nodeId ?? ''))

/** 安装目标 node/agent；Agent 写成 * 的是节点副本，不算 Agent。 */
export function installTarget(ref) {
  const { node, agent } = agentRefParts(ref)
  return agent === '*' ? { node, agent: '节点副本', nodeCopy: true } : { node, agent, nodeCopy: false }
}

const isFailed = (d) => (d?.status === 'failed' || d?.status === 'unsupported') && typeof d.targetAgentId === 'string' && d.targetAgentId.includes('/')

const isInstalled = (d) => (d?.status === 'synced' || d?.status === 'drifted') && typeof d.targetAgentId === 'string' && d.targetAgentId.includes('/')

// 安装记录按 targetAgentId 去重，详情记录可补充列表记录并更新状态。
export function installationOwners(row, ...distLists) {
  const currentVersion = row.version ?? row.currentVersion
  const map = new Map()
  for (const list of [row.distributions, ...distLists]) {
    for (const d of Array.isArray(list) ? list : []) {
      if (!isInstalled(d) && !isFailed(d)) continue
      const key = d.targetAgentId
      const prev = map.get(key)
      const version = d.version ?? prev?.version ?? null
      let state = 'ok'
      if (isFailed(d)) state = 'failed'
      else if (d.status === 'drifted') state = 'drifted'
      else if (currentVersion != null && version != null && version !== currentVersion) state = 'outdated'
      map.set(key, {
        key,
        ...installTarget(key),
        version,
        state,
        distributedAt: d.distributedAt ?? prev?.distributedAt ?? null,
        ...(isFailed(d) ? { error: d.error ?? null, failedAt: d.failedAt ?? null } : {}),
      })
    }
  }
  return [...map.values()]
}

// 按节点分组，节点内节点副本在前、其余按 agent 名排序，节点按首次出现顺序
export function groupOwnersByNode(owners) {
  const groups = new Map()
  for (const o of owners ?? []) {
    if (!groups.has(o.node)) groups.set(o.node, [])
    groups.get(o.node).push(o)
  }
  return [...groups.entries()].map(([node, agents]) => ({
    node,
    agents: agents.slice().sort((a, b) => Number(b.nodeCopy) - Number(a.nodeCopy) || a.agent.localeCompare(b.agent)),
  }))
}

/** 装在 Agent 上的，不含节点副本。 */
export const agentOwners = (owners) => owners.filter((owner) => !owner.nodeCopy)

/** 实际装着的个数；没装上的不算。 */
export const installedCount = (items) => items.filter(({ state }) => state !== 'failed').length

/** 每个节点上能装东西的 Agent：清单里任意一项装到过它就算。 */
export function installHosts(rows) {
  const hosts = new Map()
  for (const row of rows ?? [])
    for (const { node, key } of agentOwners(installationOwners(row))) {
      if (!hosts.has(node)) hosts.set(node, new Set())
      hosts.get(node).add(key)
    }
  return hosts
}

/** 列表里的安装图标：节点上的 Agent 全装了只显示节点（agents 为空），否则逐个显示装了的；没装上的另给个数。 */
export function installationTags(row, hosts) {
  const agents = agentOwners(installationOwners(row))
  const installed = agents.filter(({ state }) => state !== 'failed')
  return {
    groups: groupOwnersByNode(installed).map((group) => (group.agents.length === hosts.get(group.node)?.size ? { ...group, agents: [] } : group)),
    failed: agents.length - installed.length,
  }
}

/** 每个 Agent 装了哪些技能或 MCP，键是 <节点别名>/<Agent>。版本是它装着的那一版，不是库里的当前版本。 */
export function agentInstalls(rows) {
  const map = new Map()
  for (const row of rows ?? [])
    for (const { key, version, state, error } of agentOwners(installationOwners(row))) {
      if (!map.has(key)) map.set(key, [])
      map.get(key).push({ name: row.name, description: row.description ?? '', version, state, ...(error ? { error } : {}) })
    }
  for (const items of map.values()) items.sort((a, b) => a.name.localeCompare(b.name))
  return map
}
