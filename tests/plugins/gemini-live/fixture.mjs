// provenance: synthetic — 将 DSH 金样的台账事件转换成 IPC 折叠视图。
export function foldLedger(events) {
  const works = new Map()
  for (const e of events) {
    if (e.type === 'work_created') works.set(e.id, { id: e.id, title: e.title, status: 'running', results: [] })
    const w = works.get(e.id)
    if (e.type === 'work_result') {
      w.results.push(e)
      w.status = 'done'
    }
    if (e.type === 'action_requested') {
      w.pendingAction = e
      w.status = 'waiting'
    }
  }
  return { works }
}
