/** 过期数据清理的公共操作。各模块用它清理自己登记的数据，删除条数按资产名累计。 */
import { DELEGATION_RETENTION_MS } from '@agent-mesh/contracts/retention'
import type { Store } from './store.ts'

/** 任务、委派及大多数记录的保留期。 */
export const RETENTION_MS = DELEGATION_RETENTION_MS
const INSTALL_AUDIT_RETENTION_MS = 90 * 86400000

export type Counts = Record<string, number>

/** 取值可以是毫秒数或 ISO 时间；其他形状视为没有时间，不清理。 */
const millis = (expression: string): string => `CASE typeof(${expression}) WHEN 'integer' THEN ${expression} WHEN 'real' THEN ${expression}
  WHEN 'text' THEN CASE WHEN ${expression} LIKE '____-__-__T%' THEN round(unixepoch(${expression},'subsec') * 1000) END END`

/** 删除一个桶里时间早于 before 的记录；time 是作用在 value 列上的 SQL 表达式，keep 为额外的保留条件。 */
export function expireRecords(store: Store, bucket: string, time: string, before: number, limit: number, keep = ''): Counts {
  return store.maintain(() => ({
    [bucket]: store.db
      .prepare(`DELETE FROM kv WHERE bucket=? AND key IN
        (SELECT key FROM kv WHERE bucket=? AND (${millis(time)}) < ? ${keep ? `AND NOT (${keep})` : ''} ORDER BY key LIMIT ?)`)
      .run(bucket, bucket, before, limit).changes,
  }))
}

/** 审计表只清理安装类记录，内容变更长期保留。 */
export function expireInstallAudit(
  store: Store,
  table: 'skill_audit' | 'mcp_audit' | 'settings_audit',
  ops: readonly string[],
  now: number,
  limit: number,
): Counts {
  return store.maintain(() => ({
    [table]: store.db
      .prepare(`DELETE FROM ${table} WHERE seq IN (SELECT seq FROM ${table} WHERE op IN (SELECT value FROM json_each(?)) AND at < ? ORDER BY seq LIMIT ?)`)
      .run(JSON.stringify(ops), now - INSTALL_AUDIT_RETENTION_MS, limit).changes,
  }))
}
