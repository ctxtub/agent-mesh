// 技能变更模型（纯函数）：把三节点合并的技能审计行整理成「变更」条目。
// 写入类记录（新建/更新/回滚/删除）各成一条；其后 5 分钟内同名技能的下发/撤下记录
// （任意节点，镜像节点按 60 秒巡检晚到）并入这一条；不跟在写入后面的下发/撤下自成一条。
import { refShortName } from '../../lib/api.js'
import { fmtBytes, timeMs } from '../../lib/format.js'
import { statusOf } from '../../lib/status.js'
import { installTarget } from '../../model/library-model.js'

const MERGE_WINDOW_MS = 5 * 60_000
// 跨节点时钟误差容忍：下发记录比写入早不超过 5 秒仍视为其后续
const SKEW_MS = 5_000

const KIND_OF_OP = { create: 'create', overwrite: 'update', rollback: 'rollback', delete: 'delete' }
const SYNC_OPS = new Set(['distribute', 'undistribute'])

const REASON_TEXT = { deleted: '技能已删除', 'scope-mismatch': '范围不再匹配' }
export const reasonText = (reason) => (reason ? (REASON_TEXT[reason] ?? String(reason)) : '')

export const skillNameOf = (row) => {
  const name = row?.event?.name
  if (typeof name === 'string' && name) return name
  const ref = String(row?.ref ?? '')
  const i = ref.indexOf('skl_')
  return i >= 0 ? ref.slice(i + 4) : ref
}

const filesText = (e) => {
  const parts = []
  if (typeof e?.files === 'number') parts.push(`${e.files} 个文件`)
  const size = fmtBytes(e?.bytes)
  if (size) parts.push(size)
  return parts.join(' ')
}

const verText = (v) => (v ? (String(v).startsWith('v') ? String(v) : `v${v}`) : '')

// 同一目标的多条下发结果只留最新一条
function resultsOf(rows) {
  const byTarget = new Map()
  for (const r of [...rows].sort((a, b) => timeMs(a.at) - timeMs(b.at) || (a.seq ?? 0) - (b.seq ?? 0))) {
    const e = r.event ?? {}
    const key = String(e.targetAgentId ?? '—')
    byTarget.set(key, {
      key,
      ...installTarget(key),
      path: e.targetPath ?? '',
      folder: String(e.targetPath ?? '').replace(/\/[^/]*\/?$/, ''),
      status: r.op === 'undistribute' ? 'removed' : 'synced',
      reason: r.op === 'undistribute' ? (e.reason ?? '') : '',
      version: e.version ?? '',
      at: r.at,
    })
  }
  return [...byTarget.values()]
}

// 和技能页头部同一种数法：节点副本不算 Agent，只算进节点数
const countText = (results) => {
  const agents = results.filter((r) => !r.nodeCopy).length
  const nodes = `${new Set(results.map((r) => r.node)).size} 个节点`
  return agents ? `${agents} 个 Agent、${nodes}` : nodes
}

function writeEntry(row, syncRows) {
  const e = row.event ?? {}
  const kind = KIND_OF_OP[row.op]
  const results = resultsOf(syncRows)
  const synced = results.filter((r) => r.status === 'synced')
  const removed = results.filter((r) => r.status === 'removed')
  const version = row.op === 'rollback' ? (e.version ?? '') : (synced.at(-1)?.version ?? '')
  const files = typeof e.files === 'number' ? e.files : null
  const bytes = typeof e.bytes === 'number' ? e.bytes : null
  // 句子不带动词（标签已表达动作）
  const parts = []
  if (kind === 'create') parts.push(version ? verText(version) : '', filesText(e))
  else if (kind === 'update') parts.push(version ? `到 ${verText(version)}` : '', filesText(e))
  else if (kind === 'rollback') parts.push(version ? `到 ${verText(version)}` : '')
  if (kind === 'delete') {
    if (removed.length) parts.push(`已从 ${countText(removed)}撤下`)
  } else if (synced.length) parts.push(`已下发到 ${countText(synced)}`)
  const agentId = e.origin?.agentId
  return {
    key: `w:${row._key ?? `${row._node ?? ''}:${row.seq}`}`,
    at: row.at,
    skill: skillNameOf(row),
    kind,
    category: kind === 'delete' ? 'delete' : 'write',
    text: parts.filter(Boolean).join(' · '),
    version,
    files,
    bytes,
    operator: agentId ? { agentId } : null,
    mesh: row._mesh ?? row._node ?? null,
    results,
  }
}

function syncEntry(row) {
  const e = row.event ?? {}
  const results = resultsOf([row])
  const target = refShortName(results[0].node, results[0].agent)
  const undo = row.op === 'undistribute'
  const why = undo ? reasonText(e.reason) : ''
  const text = undo ? `从 ${target}${why ? `：${why}` : ''}` : `到 ${target}${e.version ? ` · ${verText(e.version)}` : ''}`
  return {
    key: `s:${row._key ?? `${row._node ?? ''}:${row.seq}`}`,
    at: row.at,
    skill: skillNameOf(row),
    kind: row.op,
    category: 'distribute',
    text,
    version: e.version ?? '',
    files: null,
    bytes: null,
    operator: null,
    mesh: row._mesh ?? row._node ?? null,
    results,
  }
}

export function buildChanges(rows) {
  const writes = []
  const syncs = []
  for (const r of rows ?? []) {
    if (KIND_OF_OP[r?.op]) writes.push(r)
    else if (SYNC_OPS.has(r?.op)) syncs.push(r)
  }
  const sortAsc = (a, b) => timeMs(a.at) - timeMs(b.at) || (a.seq ?? 0) - (b.seq ?? 0)
  writes.sort(sortAsc)
  const byName = new Map()
  for (const w of writes) {
    const name = skillNameOf(w)
    if (!byName.has(name)) byName.set(name, [])
    byName.get(name).push(w)
  }
  const claimed = new Map() // write → sync rows
  const loose = []
  for (const s of syncs) {
    const t = timeMs(s.at)
    // 归属：时间上最近的在先写入（含误差容忍），且不晚于窗口
    const w = (byName.get(skillNameOf(s)) ?? []).findLast((x) => timeMs(x.at) - SKEW_MS <= t)
    if (w && t - timeMs(w.at) <= MERGE_WINDOW_MS) {
      if (!claimed.has(w)) claimed.set(w, [])
      claimed.get(w).push(s)
    } else loose.push(s)
  }
  const all = [...writes.map((w) => writeEntry(w, claimed.get(w) ?? [])), ...loose.map(syncEntry)].sort((a, b) => timeMs(b.at) - timeMs(a.at))
  return foldUpdates(all)
}

const FOLD_GAP_MS = 30 * 60_000

// 相邻（同技能内）、同操作者、都是更新、间隔 ≤30 分钟的写入折成一行：以最新一次为准，members 为本组全部（新→旧）
function foldUpdates(entries) {
  const lastBySkill = new Map() // skill → 当前可并入的组头（时间更晚的一端）
  const out = []
  for (const e of entries) {
    const head = lastBySkill.get(e.skill)
    const opKey = e.operator?.agentId ?? ''
    if (e.kind === 'update' && head && head.kind === 'update' && (head.operator?.agentId ?? '') === opKey) {
      const oldest = head.members.at(-1)
      if (timeMs(oldest.at) - timeMs(e.at) <= FOLD_GAP_MS) {
        head.members.push(e)
        head.foldCount = head.members.length
        head.text = `${head.baseText} · 连续更新 ${head.foldCount} 次`
        continue
      }
    }
    if (e.kind === 'update') {
      e.members = [e]
      e.baseText = e.text
      lastBySkill.set(e.skill, e)
    } else lastBySkill.set(e.skill, e)
    out.push(e)
  }
  return out
}

export const CATEGORIES = [
  ['all', '全部'],
  ['write', '写入'],
  ['distribute', '下发'],
  ['delete', '删除'],
]

export function filterChanges(entries, { category = 'all' } = {}) {
  return category === 'all' ? entries : entries.filter((e) => e.category === category)
}

// 抽屉标题里的动作短句（不含文件数与下发数）
export const kindLabel = (e) => {
  if (e.kind === 'update') return e.version ? `更新到 ${verText(e.version)}` : '更新'
  if (e.kind === 'rollback') return e.version ? `回滚到 ${verText(e.version)}` : '回滚'
  return statusOf('changeKind', e.kind).label
}
