// 用法：node scripts/inspect/turn-metrics.ts <mesh.sqlite>
// 只读打开数据库，按来源统计助理轮次的排队与耗时；只输出数字和固定的来源名，不含正文、渠道标识或任务标题。
// 覆盖范围：会话历史（assistant-conversations/main 的 turns）不裁剪、不过期，
// 所以能覆盖自带耗时字段的版本部署以来的全部轮次；更早的轮次只计入“无数据”。
// blockedBy 只记入队当时占住队列的那一项，queueMs 是整段等待（含排在前面的其他消息）。
import { realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const ORIGINS = ['user', 'backflow', 'patrol', 'schedule'] as const
const BLOCKERS = [...ORIGINS, 'compact', 'other'] as const
export const SLOW_MS = 10000

interface TurnRecord {
  id?: unknown
  origin?: unknown
  direct?: unknown
  queueMs?: unknown
  elapsedMs?: unknown
  blockedBy?: unknown
}

function spread(values: number[]) {
  if (!values.length) return { median: null, max: null }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return { median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, max: sorted[sorted.length - 1] }
}

const elapsedStats = (turns: TurnRecord[]) => ({ samples: turns.length, elapsedMs: spread(turns.map((t) => t.elapsedMs as number)) })

function userStats(turns: TurnRecord[]) {
  // 被后台阻塞：入队时占住队列的不是另一条用户消息。
  const blocked = turns.filter((t) => t.blockedBy !== 'user' && BLOCKERS.includes(t.blockedBy as never))
  const slow = blocked.filter((t) => (t.queueMs as number) > SLOW_MS).length
  return {
    ...elapsedStats(turns),
    queueMs: spread(turns.map((t) => t.queueMs as number)),
    blockedByBackground: blocked.length,
    blockedBy: Object.fromEntries(
      BLOCKERS.filter((k) => k !== 'user')
        .map((k) => [k, blocked.filter((t) => t.blockedBy === k).length] as const)
        .filter(([, n]) => n),
    ),
    blockedOver10s: slow,
    blockedOver10sPercent: turns.length ? Math.round((slow / turns.length) * 1000) / 10 : 0,
  }
}

export function summarizeTurns(turns: TurnRecord[]) {
  // 决策卡展示记录（decision-*）不是跑过的轮次，单独计数。
  const rounds = turns.filter((t) => !(typeof t.id === 'string' && t.id.startsWith('decision-')))
  const measured = rounds.filter(
    (t) => ORIGINS.includes(t.origin as never) && typeof t.elapsedMs === 'number' && (t.origin !== 'user' || typeof t.queueMs === 'number'),
  )
  const user = measured.filter((t) => t.origin === 'user')
  return {
    turns: turns.length,
    decisionCards: turns.length - rounds.length,
    noData: rounds.length - measured.length,
    // userAll 是模型轮次加直接应答，对应“全部用户轮次”的占比。
    userAll: userStats(user),
    user: userStats(user.filter((t) => !t.direct)),
    userDirect: userStats(user.filter((t) => t.direct)),
    backflow: elapsedStats(measured.filter((t) => t.origin === 'backflow')),
    patrol: elapsedStats(measured.filter((t) => t.origin === 'patrol')),
    schedule: elapsedStats(measured.filter((t) => t.origin === 'schedule')),
  }
}

export function readTurns(path: string): TurnRecord[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare("SELECT value FROM kv WHERE bucket='assistant-conversations' AND key='main'").get()
    if (!row) return []
    let history: { turns?: unknown }
    try {
      history = JSON.parse(String(row.value))
    } catch {
      // 解析错误的原文会带出正文片段，换成固定说法。
      throw new Error('会话记录不是有效的 JSON')
    }
    return Array.isArray(history.turns) ? history.turns : []
  } finally {
    db.close()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.argv[2]
  if (!path) {
    console.error('用法：node scripts/inspect/turn-metrics.ts <mesh.sqlite>')
    process.exit(2)
  }
  console.log(JSON.stringify(summarizeTurns(readTurns(path)), null, 2))
}
