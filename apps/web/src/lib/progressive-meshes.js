export const meshValue = (m) => (m.local ? 'local' : (m.nodeId ?? m.alias))

// Discovery order is stable within a request; put the local node first.
export const orderedNodes = (nodes) => [...nodes].sort((a, b) => Number(!!b.local) - Number(!!a.local))
export const mergeNodeResult = (nodes, meshes, node, result) => {
  const byNode = new Map(meshes.map((m) => [meshValue(m), m]))
  const next = { ...node, ...result }
  if (!result.ok) delete next.result
  byNode.set(meshValue(node), next)
  return nodes.map((n) => byNode.get(meshValue(n))).filter(Boolean)
}

// 是否订阅逐节点 partial：仅 all 视图且 progressive!==false。
// 几个节点的记录按时间排在一起的页面（任务调度、技能变更、远程执行）要完整数据一次性出现，传 progressive:false：
// 先到的节点可能只有旧记录，先排出来会被后到的顶走。
export const shouldSubscribePartial = (mesh, progressive = true) => mesh === 'all' && progressive !== false
