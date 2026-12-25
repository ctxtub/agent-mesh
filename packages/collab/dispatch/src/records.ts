/** 自动选择的决策记录查询。只读存储，主节点也用它回答其他节点副本的查询。 */

import type { NodeIdentity } from '@agent-mesh/host'
import { budgetMark, pageByBytes } from '@agent-mesh/host/paging'
import { containsAny, dispatchTaskSummary, taskSummary } from '@agent-mesh/kernel/a2a'
import { integer, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'

type Loose = Record<string, any>

/** 按时间倒序分页，可按时间和关键字筛选；委派结果与失败判定从委派记录现读，未派出的为 null。 */
export function dispatchRecords(
  { store, node }: { store: Store; node: NodeIdentity },
  params: Loose,
  { delegation, disposition }: { delegation(id: string): Loose | undefined; disposition(record: Loose): unknown },
): Loose {
  const limit = integer(params.limit, 50, 1, 200)
  const offset = integer(params.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const since = params.since !== undefined ? integer(params.since, 0, 0, Number.MAX_SAFE_INTEGER) : undefined
  const needle = params.q !== undefined ? str(params.q, 'q', 256).trim().toLowerCase() : ''
  // 无关键字时分页交给 SQLite，只解析本页；带关键字要看全文，扫描量不超过记录的保留条数。
  let total: number
  let rows: Loose[]
  if (needle) {
    const records = (store.all('dispatch') as Loose[])
      .filter(
        (r) =>
          (since === undefined || r.at >= since) &&
          containsAny(needle, [r.task, r.reason, r.error, r.selected?.node, r.selected?.agent, r.selected?.model, r.origin?.node, r.origin?.agent, r.id]),
      )
      .sort((a, b) => b.at - a.at)
    total = records.length
    rows = records.slice(offset, offset + limit)
  } else {
    const page = store.kvPage('dispatch', 'at', { since, limit, offset })
    total = page.total
    rows = page.items as Loose[]
  }
  const all = rows.map(({ key: _key, ...r }) => {
    const d = r.delegationId ? delegation(r.delegationId) : undefined
    return {
      ...r,
      ...(typeof r.task === 'string' && r.task.includes('[助手交办]') ? { task: taskSummary(dispatchTaskSummary(r.task, d?.task?.history)) } : {}),
      nodeId: node.nodeId,
      delegation: d
        ? {
            ref: `delegation:${d.id}`,
            disposition: disposition(d),
            taskId: d.task?.id ?? null,
            ...(d.task?.metadata?.failureJudgement ? { failureJudgement: d.task.metadata.failureJudgement } : {}),
          }
        : null,
    }
  })
  const page = pageByBytes(all)
  const next = offset + page.items.length
  return {
    total,
    items: page.items,
    ...(next < total ? { nextOffset: next } : {}),
    ...(page.truncated ? { nextCursor: next, truncated: budgetMark(page.items.length) } : {}),
  }
}
