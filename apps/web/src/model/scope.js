// 顶栏节点范围：选中一个节点 = 看「发生在这台机器上」的东西：
// Agent 与技能是装在它上面的，任务是它的 Agent 接收执行的，远程执行是在它上面跑的命令，
// 技能变更是落到它的 Agent 上的下发/撤下。由它发出、落在别的机器上的，归目标节点。
// 技能库、shell 审计、下发记录是全网格数据（各节点各记一端），这几页读「全部」合并后
// 再用本模块筛选；任务由后端按 targetNode 筛选（taskTargetNode）。
import { meshValue } from '../lib/api.js'

// 选中范围 → 该节点的全部写法（控制台取值 'local'、nodeId、别名，以及去掉 -primary 的短名）；
// 'all' 返回 null 表示不过滤
export function scopeKeys(meshes, mesh) {
  if (!mesh || mesh === 'all') return null
  const m = (meshes ?? []).find((x) => meshValue(x) === mesh)
  const keys = new Set([mesh, m?.nodeId, m?.alias].filter(Boolean).map(String))
  for (const k of [...keys]) keys.add(k.replace(/-primary$/, ''))
  return keys
}

// 'node/agent' 形式取节点部分；其余原样
const refNode = (ref) => {
  const s = typeof ref === 'string' ? ref : ''
  const i = s.indexOf('/')
  return i > 0 ? s.slice(0, i) : s
}

export function inScope(keys, ...nodes) {
  if (!keys) return true
  return nodes.some((n) => n != null && n !== '' && (keys.has(String(n)) || keys.has(String(n).replace(/-primary$/, ''))))
}

// 技能：装在该节点任一 Agent 上的技能
export const skillInScope = (keys, row) => !keys || (row?.distributions ?? []).some((d) => inScope(keys, d?.targetNodeId, refNode(d?.targetAgentId)))

// 远程执行会话：在该节点上执行（目标端是该节点）
export const sessionInScope = (keys, s) => !keys || inScope(keys, s?.node)

// 技能变更：下发/撤下到该节点的 Agent（只写库、未落到任何节点的变更只在「全部」里）
export const changeInScope = (keys, e) => !keys || (e?.results ?? []).some((r) => inScope(keys, refNode(r?.agent)))

// 任务查询的 targetNode：选中节点的 nodeId（后端按 nodeId 或别名匹配委派目标）；
// 'all' 返回 undefined；节点列表还没到返回 null（调用方等列表到了再查）
export function taskTargetNode(meshes, mesh) {
  if (!mesh || mesh === 'all') return undefined
  const m = (meshes ?? []).find((x) => meshValue(x) === mesh)
  return m?.nodeId ?? m?.alias ?? null
}

/** 外壳算角标时每个节点取的条数。任务页不筛选时参数相同，两处共用一份结果。 */
export const RECENT_TASKS = 200

/**
 * 任务列表的一次查询，展开后传给 api()。
 * 选中单个节点时，委派读全部节点里目标是它的：没到达目标就被拒的任务只在发起端有记录。
 */
export const taskQuery = (kind, { mesh, targetNode, ...params }) => [
  'tasks',
  { kind, limit: RECENT_TASKS, ...params, ...(targetNode ? { targetNode } : {}) },
  kind === 'delegated' && targetNode ? 'all' : mesh,
]
