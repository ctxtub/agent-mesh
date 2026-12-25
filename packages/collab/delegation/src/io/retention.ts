/** 委派及其附属记录的过期清理：最后活动超过保留期即删除，不区分状态。 */

import type { Store } from '@agent-mesh/store'
import { type Counts, expireRecords, RETENTION_MS } from '@agent-mesh/store/retention'

/** 孤立事件按条清理：一个委派常有数百条事件，每轮上限按记录上限放大。 */
const EVENTS_PER_RECORD = 20
const ACTIVITY = "coalesce(json_extract(value,'$.lastActivityAt'),json_extract(value,'$.created'))"

export function sweepDelegations(store: Store, { now, limit }: { now: number; limit: number }): Counts {
  return {
    ...pruneDelegations(store, now - RETENTION_MS, limit),
    ...expireRecords(store, 'inbox', "json_extract(value,'$.created')", now - RETENTION_MS, limit),
    ...expireRecords(store, 'push-receipts', "json_extract(value,'$.receivedAt')", now - RETENTION_MS, limit),
  }
}

function pruneDelegations(store: Store, cutoff: number, limit: number): Counts {
  const { db } = store
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args).changes
  return store.maintain(() => {
    const rows = db
      .prepare(`SELECT key,coalesce(json_extract(value,'$.id'),key) AS id FROM kv WHERE bucket='delegations'
        AND typeof(${ACTIVITY}) IN ('integer','real') AND ${ACTIVITY} < ? ORDER BY key LIMIT ?`)
      .all(cutoff, limit) as { key: string; id: string }[]
    const ids = JSON.stringify(rows.map(({ id }) => id))
    const counts: Counts = {
      'delegation-operations': run(
        "DELETE FROM kv WHERE bucket='delegation-operations' AND json_extract(value,'$.delegationId') IN (SELECT value FROM json_each(?))",
        ids,
      ),
      callbacks: run("DELETE FROM kv WHERE bucket='callbacks' AND json_extract(value,'$.delegationId') IN (SELECT value FROM json_each(?))", ids),
      delegations: run("DELETE FROM kv WHERE bucket='delegations' AND key IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map(({ key }) => key))),
    }
    // 会话映射没有委派也没有任务再引用时删除；任务深度随任务，事件随委派。
    counts.contexts = run(
      `DELETE FROM kv WHERE bucket='contexts' AND key IN (SELECT key FROM kv WHERE bucket='contexts'
        AND key NOT IN (SELECT json_extract(value,'$.contextKey') FROM kv WHERE bucket='delegations' AND json_extract(value,'$.contextKey') IS NOT NULL)
        AND coalesce(json_extract(value,'$.remoteContextId'),'') NOT IN (SELECT context FROM tasks) ORDER BY key LIMIT ?)`,
      limit,
    )
    counts['task-depth'] = run(
      "DELETE FROM kv WHERE bucket='task-depth' AND key IN (SELECT key FROM kv WHERE bucket='task-depth' AND key NOT IN (SELECT id FROM tasks) ORDER BY key LIMIT ?)",
      limit,
    )
    counts.events = run(
      `DELETE FROM events WHERE seq IN (SELECT seq FROM events WHERE task GLOB 'out:*'
        AND substr(task,5) NOT IN (SELECT coalesce(json_extract(value,'$.id'),key) FROM kv WHERE bucket='delegations' UNION SELECT key FROM kv WHERE bucket='delegations')
        ORDER BY seq LIMIT ?)`,
      limit * EVENTS_PER_RECORD,
    )
    // 委派已缺失的操作索引按同样的保留期清理，避免异常残留无限增长。
    counts['delegation-operations'] += run(
      `DELETE FROM kv WHERE bucket='delegation-operations' AND key IN (SELECT key FROM kv WHERE bucket='delegation-operations'
        AND coalesce(json_extract(value,'$.created'),0) < ? AND json_extract(value,'$.delegationId') NOT IN (SELECT key FROM kv WHERE bucket='delegations') ORDER BY key LIMIT ?)`,
      cutoff,
      limit,
    )
    return counts
  })
}
