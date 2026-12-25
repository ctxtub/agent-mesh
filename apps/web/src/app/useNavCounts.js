// 侧栏的计数：任务、技能和 MCP，顺带给顶栏带上额度。
import { useEffect, useMemo, useState } from 'react'
import { useMeshes } from '../hooks/useMeshes.js'
import { api, cachedApi, meshValue } from '../lib/api.js'
import { taskQuery, taskTargetNode } from '../model/scope.js'
import { mcpBadge, scopedSkillCount, shouldContinue, taskBadge } from './nav-counts.js'

const summary = (mesh, [delegated, received, channels, skills]) => ({
  mesh,
  tasks: taskBadge(delegated, received),
  quotaMeshes: channels ?? null,
  skillMeshes: skills ?? null,
})
const nothing = (mesh) => ({ mesh, tasks: null, quotaMeshes: null, skillMeshes: null })

/** 上次的结果先用着，新的回来再换；没有时留空。 */
function lastCounts(mesh, scope) {
  const [delegated, received] = ['delegated', 'received'].map((kind) => cachedApi(...taskQuery(kind, scope)))
  if (!delegated || !received) return nothing(mesh)
  return summary(mesh, [delegated, received, cachedApi('channels', {}, mesh), cachedApi('skills', {}, 'all')])
}

// 外壳唯一的计数请求；跟随 App 的自动刷新 tick，切页不重新挂载。
// channels 一并拉取，顶栏用它判断节点的数据是不是过期。
export function useNavCounts(mesh, tick, list) {
  // 全网格的 MCP 列表由外壳加载，MCP 页直接复用快照。
  const mcpList = useMeshes('mcps', {}, 'all', tick)
  const [fetched, setFetched] = useState(null)
  // 单节点只计发生在该节点上的任务；技能是全网格数据，读全部后按装在该节点筛（与技能页同口径）
  const targetNode = taskTargetNode(list, mesh)
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick 触发外壳刷新
  useEffect(() => {
    if (targetNode === null) return
    let alive = true
    Promise.all([
      navTasks('delegated', { mesh, targetNode }),
      navTasks('received', { mesh, targetNode }),
      api('channels', {}, mesh).catch(() => []),
      api('skills', {}, 'all').catch(() => null),
    ]).then(
      (results) => alive && setFetched({ ...summary(mesh, results), refreshedAt: Date.now() }),
      () => alive && setFetched((s) => ({ ...nothing(mesh), refreshedAt: s?.refreshedAt })),
    )
    return () => {
      alive = false
    }
  }, [mesh, tick, targetNode])
  const last = useMemo(() => lastCounts(mesh, { mesh, targetNode }), [mesh, targetNode])
  const counts = fetched?.mesh === mesh ? fetched : last
  return {
    ...counts,
    skills: counts.skillMeshes ? scopedSkillCount(counts.skillMeshes, mesh) : null,
    mcps: mcpBadge(mcpList.meshes, mesh),
    mcpList,
  }
}

// 每个节点取最近的一批，当前页最旧任务仍在近 24 小时内时按节点续页。
// received 按 updated 倒序；delegated 按 delegationTime 倒序，取舍是可能漏计
// 极少数 24 小时前派发、近 24 小时内才失败且落在停止位置之后的委派，避免每 30 秒扫描全部历史。
async function navTasks(kind, scope) {
  const first = await api(...taskQuery(kind, scope))
  return Promise.all(
    first.map(async (m) => {
      if (!m.ok) return m
      const items = [...(m.result?.items ?? [])]
      let offset = items.length
      let result = m.result
      while ((offset < (result?.total ?? 0) || result?.truncated) && shouldContinue(result)) {
        const [section, params] = taskQuery(kind, { ...scope, offset })
        const page = await api(section, params, meshValue(m))
        const next = page.find((n) => meshValue(n) === meshValue(m))
        if (!next?.ok) throw new Error(next?.error ?? '任务计数续读失败')
        const batch = next.result?.items ?? []
        if (!batch.length) break
        items.push(...batch)
        offset += batch.length
        result = next.result
      }
      return { ...m, result: { ...result, items } }
    }),
  )
}
