// Agent 页的数据：每个节点上有哪些 Agent，额度、授权和断线怎么写。页面只渲染。

import { isMcpChannel } from '../lib/agent-hosts.js'
import { agentRefParts, nodeIdentity, offlineBoxes } from '../lib/api.js'
import { fmtCountdown, fmtDay, fmtStamp, fmtTime } from '../lib/format.js'
import { KNOWN_QUOTA_WINDOW, QUOTA_REMAINING_BAD, QUOTA_REMAINING_WARN, windowLabel } from '../lib/status.js'

// agent 短 id：info.agents 项取 agentRef.agentId，兜底拆 'node/agent' 引用
const agentShortId = (a) => a?.agentRef?.agentId ?? agentRefParts(a?.agentId ?? a?.ref).agent

// quotas 键 'node/agent' → 短 id 索引
function quotaAgentMap(quotas) {
  const map = new Map()
  for (const [key, q] of Object.entries(quotas ?? {})) map.set(agentRefParts(key).agent, { key, q })
  return map
}

// 角色来自 info.agents 和 info.callers，额度按短 id 对上。经 MCP 接入的渠道没有额度、技能和 MCP，不列。
export function mergeAgentRows(mesh, info, quotas) {
  const rows = []
  const seen = new Set()
  const qmap = quotaAgentMap(quotas)
  // 断线的节点只有断线前的状态，Agent 跟着写离线
  const offline = mesh?.sync?.online === false
  for (const a of info?.agents ?? []) {
    const id = agentShortId(a)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const infoAgent = offline ? { ...a, status: 'offline' } : a
    rows.push({ mesh, node: nodeIdentity(mesh).alias, key: id, agent: id, infoAgent, quota: qmap.get(id)?.q ?? null, caller: false })
  }
  for (const a of info?.callers ?? []) {
    const id = agentShortId(a)
    if (!id || seen.has(id) || isMcpChannel(a)) continue
    seen.add(id)
    rows.push({ mesh, node: nodeIdentity(mesh).alias, key: id, agent: id, infoAgent: null, quota: qmap.get(id)?.q ?? null, caller: true })
  }
  return rows
}

// 窗口排序：5h 主窗口 → weekly → 其余按重置时间升序
export function sortWindows(windows) {
  return (windows ?? []).slice().sort((a, b) => {
    const rank = (w) => (w?.window === '5h' ? 0 : w?.window === 'weekly' ? 1 : 2)
    return rank(a) - rank(b) || (a?.resetAt ?? 0) - (b?.resetAt ?? 0)
  })
}

const quotaWindowOrder = ['5h', '1d', 'weekly', 'monthly']
const quotaWindowRank = (window) => {
  const index = quotaWindowOrder.indexOf(window)
  return index === -1 ? quotaWindowOrder.length : index
}

const compareQuotaWindows = (a, b) => a.remainingPercent - b.remainingPercent || (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity)
const quotaResetText = (w, now) => (w.resetAt == null ? null : fmtCountdown(w.resetAt, now))
// 行名：只有一行或无分类时写「订阅额度」；多分类按通用规则缩写分类名
const SUBSCRIPTION_NAME = '订阅额度'
const quotaCategoryName = (category, multi) => (category == null || !multi ? SUBSCRIPTION_NAME : category.replace(/ models?$/i, '').replace(/ and /gi, '/'))

function quotaMatrix(windows, now) {
  const groups = new Map()
  const keys = new Set()
  let lowest = windows[0]
  for (const w of windows) {
    if (compareQuotaWindows(w, lowest) < 0) lowest = w
    const category = w.category || null
    if (!groups.has(category)) groups.set(category, new Map())
    const group = groups.get(category)
    if (!group.has(w.window)) group.set(w.window, [])
    group.get(w.window).push(w)
    keys.add(w.window)
  }
  const columns = [...keys]
    .sort((a, b) => quotaWindowRank(a) - quotaWindowRank(b) || (a < b ? -1 : Number(a > b)))
    .map((window) => ({ window, label: windowLabel(window) }))
  const multi = groups.size > 1
  const lowestCategory = lowest.category || null
  const name = quotaCategoryName(lowestCategory, multi)
  const label = windowLabel(lowest.window)
  const bottleneck = {
    percent: lowest.remainingPercent,
    level: quotaLevel(lowest.remainingPercent),
    name,
    window: lowest.window,
    // 结论句主语：多分类带分类名（「Claude/GPT 周额度」），单行只写窗口（「周额度」）
    label: multi && lowestCategory != null ? `${name} ${label}额度` : `${label}额度`,
    resetText: quotaResetText(lowest, now),
  }
  const rows = Array.from(groups, ([category, group]) => {
    const title = category ?? `${SUBSCRIPTION_NAME}（不区分模型）`
    const cells = columns.map(({ window }) => {
      const entries = group.get(window)
      if (!entries) return null
      const w = entries.reduce((min, entry) => (compareQuotaWindows(entry, min) < 0 ? entry : min))
      return {
        percent: w.remainingPercent,
        level: quotaLevel(w.remainingPercent),
        resetAt: w.resetAt ?? null,
        resetText: quotaResetText(w, now),
        title: entries
          .map((entry) => {
            const reset = entry.resetAt == null ? '' : ` · ${fmtTime(entry.resetAt)} 重置（${quotaResetText(entry, now)}）`
            return `${title} · ${windowName(entry)}剩 ${entry.remainingPercent}%${reset}`
          })
          .join('\n'),
        bottleneck: category === lowestCategory && window === lowest.window,
      }
    })
    return { category, name: quotaCategoryName(category, multi), title, cells }
  })
  return { kind: 'matrix', columns, rows, bottleneck }
}

export function validQuotaWindows(quota, now = Date.now()) {
  const windows = quota?.allowance?.windows
  return Array.isArray(windows)
    ? windows.filter((w) => {
        const reset = typeof w?.resetAt === 'number' ? w.resetAt : Date.parse(w?.resetAt)
        return Number.isFinite(w?.remainingPercent) && (!Number.isFinite(reset) || reset > now)
      })
    : []
}

export function quotaView(row, now = new Date()) {
  const quota = row?.quota
  if (!quota) return { kind: 'na', reason: '无额度数据' }
  const st = quota.status
  if (st && st !== 'healthy' && st !== 'unsupported') return { kind: 'status', value: st, reason: quota.reason ?? '' }
  const a = quota.allowance
  const wins = validQuotaWindows(quota, now)
  const stale = quota.stale === true ? { stale: true } : {}
  if (wins.length) return { ...quotaMatrix(wins, now), ...stale }
  if (Array.isArray(a?.windows) && a.windows.some((w) => Number.isFinite(w?.remainingPercent))) return { kind: 'expired' }
  if (a?.type === 'credits') {
    const packs = Array.isArray(a.packages) ? a.packages : []
    const soon = packs.filter((p) => Number.isFinite(Date.parse(p?.expireAt))).sort((x, y) => Date.parse(x.expireAt) - Date.parse(y.expireAt))[0] ?? null
    return {
      kind: 'credits',
      ...stale,
      balance: a.balance ?? null,
      plan: a.plan ?? null,
      packageCount: packs.length,
      nearest: soon ? { date: fmtDay(soon.expireAt), amount: soon.amount } : null,
    }
  }
  return { kind: 'na', reason: quota.reason ?? '无额度数据' }
}

const AUTH_HOUR_MS = 60 * 60 * 1000
const AUTH_DAY_MS = 24 * AUTH_HOUR_MS
export const AUTH_EXPIRING_SOON_MS = 7 * AUTH_DAY_MS

// 和显示的到期日期对得上：按日历相差几天，不按 24 小时取整
const calendarDays = (from, to) => Math.round((new Date(to).setHours(0, 0, 0, 0) - new Date(from).setHours(0, 0, 0, 0)) / AUTH_DAY_MS)

export function nodeAuthorizations(infoResult, now = new Date()) {
  if (!Array.isArray(infoResult?.authorizations)) return []
  return infoResult.authorizations.map(({ id, name, status, expiresAt, message }) => {
    const base = { id, name, status, expiresAt }
    if (status === 'missing') return { ...base, level: 'bad', text: message ?? `${name}未配置`, title: message ?? `${name}未配置` }
    const expMs = Date.parse(expiresAt)
    const valid = Number.isFinite(expMs)
    if (status !== 'expired' && (status !== 'ok' || !valid)) {
      return { ...base, status: 'invalid', level: 'bad', text: message ?? `${name}异常`, title: message ?? `${name}异常` }
    }
    const title = valid ? `${name}到期时间 ${fmtStamp(expMs)}` : `${name}已过期`
    const ms = expMs - now.getTime()
    if (status === 'expired' || ms <= 0) return { ...base, status: 'expired', level: 'bad', text: `${name}已过期`, title }
    const remaining = ms < AUTH_HOUR_MS ? '不足 1 小时' : ms < AUTH_DAY_MS ? `剩 ${Math.floor(ms / AUTH_HOUR_MS)} 小时` : `剩 ${calendarDays(now, expMs)} 天`
    return { ...base, level: ms <= AUTH_EXPIRING_SOON_MS ? 'warn' : 'ok', text: `${name}至 ${fmtDay(expMs, now)}（${remaining}）`, title }
  })
}

/** 一个节点的一段数据：ready 读到了，failed 没读到，pending 还没回来。query 是这一段的查询，m 是其中这个节点的结果。 */
export function sectionState(query, m) {
  if (m) return m.ok ? 'ready' : 'failed'
  return query.settled ? 'failed' : 'pending'
}

/** 节点断线，或者只有额度没读到：在节点名旁边写一句。概况读不到时那一组里直接是报错，这里不重复。 */
export function nodeTrouble({ info, chan }) {
  if (!info?.ok) return null
  const offline = offlineBoxes([info, chan].filter(Boolean), (_, text) => text)[0]
  if (offline) return { label: offline, title: '' }
  return chan && !chan.ok ? { label: '额度读取失败', title: chan.error ?? '' } : null
}

// 剩余百分比 → 色阶：<10 bad / <30 warn / 其余 ok（阈值常量在 status.js）
export function quotaLevel(rem) {
  if (typeof rem !== 'number' || !Number.isFinite(rem)) return 'ok'
  return rem < QUOTA_REMAINING_BAD ? 'bad' : rem < QUOTA_REMAINING_WARN ? 'warn' : 'ok'
}

// 窗口名（不带分类）：已知窗口中文名拼「窗口」（5 小时窗口/周窗口/日窗口/月窗口），
// 未知窗口原值不接后缀。抽屉额度行只用它（分类由分组标题承担）。
export const windowName = (w) => {
  const raw = w?.window
  return KNOWN_QUOTA_WINDOW.has(raw) ? `${windowLabel(raw)}窗口` : windowLabel(raw)
}

// 窗口标签：类别主语 + 中文窗口名（status.js windowLabel 统一映射）。
// 已知窗口拼「类别 · X窗口」，未知窗口原值不接「窗口」后缀，
// 避免「weekly窗口」式中英直接相连；无类别时只写窗口名。
export const windowText = (w) => (w?.category ? `${w.category} · ${windowName(w)}` : windowName(w))
