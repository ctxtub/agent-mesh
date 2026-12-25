// 「节点 + Agent → 宿主」查找表（纯函数，不依赖 React，node:test 可直接引入），头像按宿主取图标。
// 数据来自观察面 info 段的 agents 与 callers。
// 索引形状：Map<节点名, Map<agent 短 id, 宿主名>>，节点名含 nodeId、别名及其去掉 -primary 的形态，
// 任务、技能、额度等各处引用节点的写法都能命中。
import { agentIcon } from './agent-icons.js'

const stripPrimary = (s) => s.replace(/-primary$/, '').trim()

function nodeNames(node) {
  const raw = node && typeof node === 'object' ? [node.nodeId, node.alias] : [node]
  return [...new Set(raw.filter((s) => typeof s === 'string' && s.trim()).flatMap((s) => [s.trim(), stripPrimary(s)]))].filter(Boolean)
}

const shortId = (a) =>
  String(a?.agentRef?.agentId ?? a?.agentId ?? a?.ref ?? '')
    .split('/')
    .at(-1)

/** 经 MCP 接入的只是一条渠道，背后没有宿主：有图标和名字，不算 Agent。 */
export const isMcpChannel = (a) => a?.connector === 'agent-mesh-mcp'

// 把一批 info 观察结果并入索引，返回新索引（旧索引不改）；失败节点保留原有条目，成功节点整体替换
export function indexAgentHosts(index, meshes) {
  const next = new Map(index)
  for (const m of meshes ?? []) {
    if (!m?.ok) continue
    const agents = new Map()
    for (const a of [...(m.result?.agents ?? []), ...(m.result?.callers ?? [])]) {
      const id = shortId(a)
      const host = isMcpChannel(a) ? 'mcp' : a?.host
      if (id && typeof host === 'string' && host) agents.set(id, host)
    }
    for (const name of nodeNames(m)) next.set(name, agents)
  }
  return next
}

// 引用的两种写法都拆成 {节点, Agent 短 id}：节点另给，或写在 agent 里的 'node/agent'。
function refParts(node, agent) {
  const a = String((typeof agent === 'object' && agent !== null ? (agent.agentId ?? agent.id) : agent) ?? '').trim()
  if (nodeNames(node).length || !a.includes('/')) return { n: node, a }
  return { n: a.slice(0, a.indexOf('/')), a: a.slice(a.indexOf('/') + 1) }
}

// 查宿主；找不到（未知 Agent、没有宿主的调用方、节点副本、管理员等）返回 null。
// 未给节点时，仅当所有节点上同名 Agent 的宿主一致才返回，避免猜错。
export function hostOf(index, node, agent) {
  const { n, a } = refParts(node, agent)
  if (!a || !index) return null
  const names = nodeNames(n)
  if (names.length) return names.map((name) => index.get(name)?.get(a)).find(Boolean) ?? null
  const found = new Set([...index.values()].map((agents) => agents.get(a)).filter(Boolean))
  return found.size === 1 ? [...found][0] : null
}

// 头像用：「节点 + Agent」→ 图标文件名。现有 Agent 按宿主取，已经退出的按名字认，都认不出返回 null。
export const iconOf = (index, node, agent) => {
  const host = hostOf(index, node, agent)
  return agentIcon(host ?? refParts(node, agent).a)
}
