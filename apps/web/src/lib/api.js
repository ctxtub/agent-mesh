import { registerAgentHosts } from './agent-host-store.js'
import { fmtTime } from './format.js'
import { keepResult, loadResults, savedResult } from './local-results.js'
import { requestStarted } from './perf.js'
import { mergeNodeResult, meshValue, orderedNodes } from './progressive-meshes.js'
import { pollJson, postJson } from './request.js'
import { requestCache, requestKey } from './request-cache.js'

// 控制台数据访问：POST /api/query，body {mesh, section, ...params}，响应 {meshes:[{ok, result|error, nodeId, alias, local}]}
export async function fetchApi(section, params = {}, mesh = 'all') {
  const finish = requestStarted(section, mesh)
  try {
    // 过程按游标往后取，每次都不同，不必留着比对
    const { meshes } = await (section === 'transcript' ? postJson : pollJson)('api/query', { mesh, section, ...params })
    if (section === 'info') registerAgentHosts(meshes)
    return meshes
  } finally {
    finish()
  }
}

/** 冷启动时先显示的列表；按条件筛选、翻页和查单个条目的结果只留在内存里。 */
const LASTING_SECTIONS = new Set(['info', 'channels', 'models', 'skills', 'mcps', 'tasks', 'automation', 'dispatch', 'shell', 'audit'])
const LASTING_PARAMS = new Set(['kind', 'limit', 'targetNode', 'domain'])
const lasting = (section, params) => LASTING_SECTIONS.has(section) && Object.keys(params).every((name) => LASTING_PARAMS.has(name))

// 全网的结果拆给各节点一份，切到单个节点时直接有内容
const seedNodes = (section, params, meshes) => {
  for (const m of meshes) requestCache.seed(requestKey(section, params, meshValue(m)), [m])
}

const queryNode = (section, params, mesh) => requestCache.request(requestKey(section, params, mesh), () => fetchApi(section, params, mesh))

/** 已知有哪些节点时，全网的查询拆成每个节点一个请求，先回来的先显示。 */
async function queryNodes(nodes, key, section, params) {
  let merged = []
  await Promise.all(
    nodes.map(async (node) => {
      let result
      try {
        const results = await queryNode(section, params, meshValue(node))
        result = results.find((m) => meshValue(m) === meshValue(node)) ?? { ok: false, error: '节点未返回观察结果' }
      } catch (e) {
        result = { ok: false, error: e?.message ?? String(e) }
      }
      merged = mergeNodeResult(nodes, merged, node, result)
      requestCache.progress(key, merged)
    }),
  )
  return merged
}

// 各节点的内容都没变：沿用上一份，页面不必重算，也不必重新存
const unchanged = (before, after) =>
  before?.length === after.length &&
  after.every(({ ok, error, result, sync }, i) => {
    const old = before[i]
    return old.ok === ok && old.error === error && old.result === result && old.sync?.online === sync?.online && old.sync?.at === sync?.at
  })

export const api = (section, params = {}, mesh = 'all') => {
  const key = requestKey(section, params, mesh)
  return requestCache.request(key, async () => {
    const known = mesh === 'all' && section !== 'info' ? cachedApi('info', {}, 'all') : null
    const fetched = await (known?.length ? queryNodes(orderedNodes(known), key, section, params) : fetchApi(section, params, mesh))
    if (mesh === 'all' && !known?.length) seedNodes(section, params, fetched)
    const before = requestCache.peek(key)
    const meshes = unchanged(before, fetched) ? before : fetched
    if (lasting(section, params) && meshes.length && meshes !== savedResult(key) && meshes.every((m) => m.ok)) keepResult(key, meshes)
    return meshes
  })
}
export const cachedApi = (section, params = {}, mesh = 'all') => requestCache.peek(requestKey(section, params, mesh))
/** 缓存里的内容是不是这次打开页面、或上次回到前台之后取的。 */
export const isCurrent = (section, params = {}, mesh = 'all') => requestCache.status(requestKey(section, params, mesh))?.at > 0

/** 冷启动：把这台浏览器上次存下的列表放回缓存，页面先显示它们。 */
export async function restoreQueries() {
  for (const [key, meshes] of await loadResults()) {
    const [section, mesh, params] = key.startsWith('[') ? JSON.parse(key) : []
    if (!section) continue
    requestCache.seed(key, meshes)
    if (mesh === 'all') seedNodes(section, Object.fromEntries(params), meshes)
    if (section === 'info') {
      registerAgentHosts(meshes)
      registerNodeAliases(meshes, section)
    }
  }
}

// mesh 下拉项展示名：alias 与 nodeId 不同时二者并列，缺省回退「未知节点」
export const meshLabel = (m) => {
  const { nodeId, alias } = m
  return nodeId && alias && alias !== nodeId ? `${alias}（${nodeId}）` : alias || nodeId || '未知节点'
}
// mesh 下拉项取值：本地节点固定 'local'，与 localStorage 'console-mesh' 持久化键对齐
export { meshValue }
// 观察失败的 mesh 归纳为错误提示数据（由 MeshError 组件渲染成 .notice.error）
export const errorBoxes = (meshes, format = (m, text) => ({ label: meshLabel(m), text })) =>
  (meshes ?? []).filter((m) => !m.ok).map((m) => format(m, m.error || '观察失败'))

// 副本离线状态只提取展示字段，不透传同步错误原文；同节点多来源合并为一条。
export const offlineBoxes = (meshes, format = (m, text) => ({ label: meshLabel(m), text: `${meshLabel(m)} ${text}` })) => {
  const boxes = new Map()
  for (const m of meshes ?? []) {
    if (m.sync?.online !== false) continue
    boxes.set(m.nodeId ?? m.mesh ?? meshLabel(m), format(m, `离线 · 数据截至 ${fmtTime(m.sync.at)}`))
  }
  return [...boxes.values()]
}

// 'node/agent' 引用拆成 AgentRef 的 node/agent 两段；无斜线时 node 取 fallback（通常是行所属 mesh）
export const agentRefParts = (ref, fallback = '') => {
  const s = String(ref ?? '')
  const i = s.indexOf('/')
  return i >= 0 ? { node: s.slice(0, i), agent: s.slice(i + 1) || s } : { node: fallback, agent: s }
}

// 节点别名注册表（全站唯一解析入口）：任何 observe 响应条目的 {nodeId,alias}
// 由 useMeshes/useMeshList 统一登记；NodeRef/AgentRef 拿到裸 id（如 'cloud-primary'）
// 时经此表显示别名，完整 id 仍保留在 title。选模块级注册表而非 React context：
// DataTable 列定义是模块常量、组件嵌套深，context 需逐层穿透，注册表保持单一数据源。
const nodeAliasMap = new Map()
const nodeIdMap = new Map()
const nodeDeviceMap = new Map()
const isNodeDevice = (device) => device === 'server' || device === 'desktop' || device === 'laptop'
export const registerNodeAliases = (meshes, section) => {
  for (const m of meshes ?? []) {
    if (!m || typeof m !== 'object') continue
    const alias = typeof m.alias === 'string' && m.alias ? m.alias : null
    if (!alias) continue
    const keys = [m.nodeId, alias].filter(Boolean)
    if (section === 'info' && m.ok) {
      const device = m.result?.device
      for (const key of keys) {
        if (isNodeDevice(device)) nodeDeviceMap.set(key, device)
        else nodeDeviceMap.delete(key)
      }
    }
    if (typeof m.nodeId === 'string' && m.nodeId) {
      nodeAliasMap.set(m.nodeId, alias)
      nodeIdMap.set(alias, m.nodeId)
    }
  }
}
// 裸 id → 注册别名；未登记返回 null（调用方回显原值，不做 '-primary' 类后缀剥除）
export const nodeAlias = (id) => (typeof id === 'string' && id ? (nodeAliasMap.get(id) ?? null) : null)
// 节点引用统一解析：对象取 alias、否则经注册表解析 nodeId；
// 字符串经注册表解析、未命中原样显示（返回 {alias,id}，id 供 title 使用）
export const nodeIdentity = (node) => {
  if (node && typeof node === 'object') {
    const id = node.nodeId ?? nodeIdMap.get(node.alias) ?? ''
    return { alias: node.alias ?? nodeAlias(node.nodeId) ?? '—', id }
  }
  const s = String(node ?? '—')
  return { alias: nodeAlias(s) ?? s, id: nodeIdMap.get(s) ?? s }
}

// 简称：节点写别名，Agent 和其他发起方写「节点别名/名字」；不知道节点时只写名字。
export function refShortName(node, agent) {
  const { alias } = nodeIdentity(node)
  if (agent === undefined) return alias
  return !node || alias === '—' ? agent : `${alias}/${agent}`
}

export const nodeDevice = (node) => {
  const { alias, id } = nodeIdentity(node)
  const device = node?.result?.device ?? node?.device
  return isNodeDevice(device) ? device : (nodeDeviceMap.get(id) ?? nodeDeviceMap.get(alias))
}

// 文档里用的几个节点名固定色槽，互不相同；其他身份只在余下的色槽中散列。
const reservedColors = new Map([
  ['mac', 0],
  ['laptop', 0],
  ['cloud', 1],
  ['server', 1],
  ['desktop', 2],
])
export const nodeColor = (node) => {
  const { alias, id } = nodeIdentity(node)
  const key = (alias === '—' ? id : alias).toLowerCase().replace(/-primary$/, '')
  const reserved = reservedColors.get(key)
  if (reserved !== undefined) return reserved
  let hash = 0
  for (const char of key) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0
  return 3 + ((hash >>> 0) % 3)
}
