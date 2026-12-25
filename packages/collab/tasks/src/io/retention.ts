/** 任务及其附属记录的过期清理：最后活动超过保留期即删除，不区分状态。 */

import { S } from '@agent-mesh/kernel/a2a'
import type { Store } from '@agent-mesh/store'
import { type Counts, expireRecords, RETENTION_MS } from '@agent-mesh/store/retention'

const TRANSCRIPT_PREFIX = 'retention/transcript/'
/** 孤立事件按条清理：一个任务常有数百条事件，每轮上限按记录上限放大。 */
const EVENTS_PER_RECORD = 20
const TERMINAL = [S.COMPLETED, S.FAILED, S.CANCELED, S.REJECTED].map((state) => `'${state}'`).join(',')

export interface TaskSweepOptions {
  now: number
  limit: number
  /** 删除一份转录；返回是否真的删了文件。 */
  removeTranscript?: (id: string) => boolean
  reportError?: (error: unknown) => void
}

export function sweepTasks(store: Store, options: TaskSweepOptions): Counts {
  const { now, limit } = options
  return {
    ...pruneTasks(store, now - RETENTION_MS, limit, Boolean(options.removeTranscript)),
    ...expireRecords(
      store,
      'outbox',
      "coalesce(json_extract(value,'$.delivered'),json_extract(value,'$.failed'),json_extract(value,'$.created'))",
      now - RETENTION_MS,
      limit,
      `EXISTS (SELECT 1 FROM tasks WHERE id=json_extract(kv.value,'$.taskId') AND state NOT IN (${TERMINAL}))`,
    ),
    ...(options.removeTranscript ? removeTranscripts(store, options.removeTranscript, options) : {}),
  }
}

function pruneTasks(store: Store, cutoff: number, limit: number, transcripts: boolean): Counts {
  const { db } = store
  return store.maintain(() => {
    const rows = db.prepare('SELECT id FROM tasks WHERE updated < ? ORDER BY updated,id LIMIT ?').all(cutoff, limit) as { id: string }[]
    const counts: Counts = {}
    if (rows.length) {
      const ids = JSON.stringify(rows.map(({ id }) => id))
      const attempts = JSON.stringify(
        (
          db.prepare("SELECT key FROM kv WHERE bucket='attempts' AND json_extract(value,'$.taskId') IN (SELECT value FROM json_each(?))").all(ids) as {
            key: string
          }[]
        ).map(({ key }) => key),
      )
      const byKey = db.prepare('DELETE FROM kv WHERE bucket=? AND key IN (SELECT value FROM json_each(?))')
      const byTask = db.prepare("DELETE FROM kv WHERE bucket=? AND json_extract(value,'$.taskId') IN (SELECT value FROM json_each(?))")
      for (const bucket of ['controls', 'attempts']) counts[bucket] = byKey.run(bucket, attempts).changes
      for (const bucket of ['approvals', 'push', 'outbox']) counts[bucket] = byTask.run(bucket, ids).changes
      counts['input-holds'] = byKey.run('input-holds', ids).changes
      counts.messages = db.prepare('DELETE FROM messages WHERE task IN (SELECT value FROM json_each(?))').run(ids).changes
      counts.tasks = db.prepare('DELETE FROM tasks WHERE id IN (SELECT value FROM json_each(?))').run(ids).changes
      if (transcripts) for (const { id } of rows) store.put('system', TRANSCRIPT_PREFIX + id, { taskId: id })
    }
    // 会话绑定与任务在同一事务写入，没有任务引用的都是过期的。
    counts.bindings = db
      .prepare(
        "DELETE FROM kv WHERE bucket='bindings' AND key IN (SELECT key FROM kv WHERE bucket='bindings' AND key NOT IN (SELECT binding FROM tasks) LIMIT ?)",
      )
      .run(limit).changes
    counts.events = db
      .prepare(
        "DELETE FROM events WHERE seq IN (SELECT seq FROM events WHERE task NOT GLOB 'out:*' AND task NOT IN (SELECT id FROM tasks) ORDER BY seq LIMIT ?)",
      )
      .run(limit * EVENTS_PER_RECORD).changes
    return counts
  })
}

/** 转录文件在任务记录提交删除之后再删；删除失败留待下一轮。 */
function removeTranscripts(store: Store, remove: (id: string) => boolean, { now, limit, reportError }: TaskSweepOptions): Counts {
  const counts: Counts = { transcripts: 0, 'transcript-pending': 0 }
  const pending = store.db
    .prepare("SELECT key FROM kv WHERE bucket='system' AND key GLOB ? ORDER BY coalesce(json_extract(value,'$.attemptedAt'),0),key LIMIT ?")
    .all(`${TRANSCRIPT_PREFIX}*`, limit) as { key: string }[]
  for (const { key } of pending) {
    const id = key.slice(TRANSCRIPT_PREFIX.length)
    try {
      if (!store.task(id) && remove(id)) counts.transcripts++
      store.del('system', key)
      // 没有对应文件时，删除待办仍算进展，避免本轮提前结束。
      counts['transcript-pending']++
    } catch (error) {
      store.put('system', key, { taskId: id, attemptedAt: now })
      reportError?.(error)
    }
  }
  return counts
}
