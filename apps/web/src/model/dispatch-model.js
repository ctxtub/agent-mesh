// 调度与冷却展示的纯数据层：页面只渲染，整形全在这里。
// 数据来源：observe dispatch 段（决策记录，按节点分页）、policy 段（策略只读视图）、
// info 段 agents[].cooldowns（冷却状态）、任务 metadata.failureJudgement（失败判定）。
import { meshValue } from '../lib/api.js'
import { fmtLeft, fmtTime, timeMs } from '../lib/format.js'
import { modelIdName } from './model-catalog.js'

export const DIFFICULTY_LABELS = ['简单', '中等', '困难']

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const refSplit = (ref) => {
  const s = String(ref ?? '')
  const i = s.indexOf('/')
  return i > 0 ? { node: s.slice(0, i), agent: s.slice(i + 1) } : { node: '', agent: s }
}

// ── 决策记录列表 ──

// 各节点 dispatch 页合成一张表：带 _mesh（控制台取值，供任务链接与续拉）、_key（跨页去重）；按时间倒序
export function dispatchRows(pages) {
  const seen = new Set()
  const out = []
  for (const { mesh, items } of pages ?? []) {
    for (const r of items ?? []) {
      if (!r || typeof r !== 'object') continue
      const key = `${mesh}:${r.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ ...r, _mesh: mesh, _key: key })
    }
  }
  return out.sort((a, b) => timeMs(b.at) - timeMs(a.at))
}

// 观察结果（useMeshes 的 meshes）→ dispatchRows 的输入页
export const meshPages = (meshes) => (meshes ?? []).filter((m) => m?.ok).map((m) => ({ mesh: meshValue(m), items: m.result?.items ?? [] }))

// 结果四档（外加取消/结果未知两种少见终态）：委派现读的 disposition 归并；没有委派即未派出；
// 预演记录本来就没有委派：选出了目标记为 dryrun（中性），没选出目标才算未派出
const DISPOSITION_RESULT = {
  completed: 'completed',
  failed: 'failed',
  canceled: 'canceled',
  uncertain: 'uncertain',
  pending: 'pending',
  'input-required': 'pending',
  'auth-required': 'pending',
}
export function resultOf(r) {
  if (r?.delegation) return DISPOSITION_RESULT[r.delegation.disposition] ?? 'pending'
  if (r?.dryRun && !r?.error && r?.selected?.agent) return 'dryrun'
  if (r?.error || !r?.delegationId) return 'undispatched'
  return null // 委派记录已不在（被清理），结果未知
}

// 把握：三步里最低的那一步的选中概率（最弱一环）；steps 供悬停逐步显示
export function confidenceOf(r) {
  const steps = [
    ['设备', num(r?.node?.confidence)],
    ['Agent', num(r?.agent?.confidence)],
    ['模型', num(r?.model?.confidence)],
  ].filter(([, p]) => p !== null)
  if (!steps.length) return null
  return { value: Math.min(...steps.map(([, p]) => p)), steps }
}

export const pct = (p) => (num(p) === null ? '—' : `${Math.round(p * 100)}%`)

// 选中项：设备 · Agent · 模型；未选出时为 null
export function selectedOf(r) {
  const s = r?.selected
  if (!s?.agent) return null
  return {
    node: s.node,
    agent: s.agent,
    model: s.model == null ? null : modelIdName(s.model),
    ...(s.effort !== undefined ? { effort: s.effort ?? '默认' } : {}),
  }
}

const FAILED_STEP = { filter: '候选过滤', node: '选设备', agent: '选 Agent', model: '选模型' }
export const failedStepLabel = (step) => FAILED_STEP[step] ?? null

export function dispatchFailureReason(r) {
  if (resultOf(r) !== 'undispatched') return null
  const step = failedStepLabel(r?.failedStep)
  return r?.error || (step ? `${step}时停止` : '未选出可用目标')
}

// 续拉：某节点最后一页还有下一页时给出 offset（字节预算截断时同样给 nextOffset）
export const nextOffsetOf = (page) => (page && Number.isInteger(page.nextOffset) ? page.nextOffset : null)

// ── 抽屉：候选（设备 → Agent）、模型、难度、用量 ──

// 候选按设备分组：设备行带第一步概率；Agent 行带第二步概率（只有选中设备上的有）、
// 被过滤的写原因。设备按概率降序，没进入第一步的设备（候选全被过滤）排最后。
export function candidateGroups(r) {
  const filtered = new Map((r?.filtered ?? []).map((f) => [f.ref, f.reason]))
  const nodeP = r?.node?.probabilities ?? {}
  const agentP = r?.agent?.probabilities ?? {}
  const chosenNode = r?.node?.chosen ?? null
  const chosenAgent = r?.agent?.chosen ?? null
  const refs = [...new Set([...(r?.candidates ?? []), ...filtered.keys()])]
  const groups = new Map()
  for (const ref of refs) {
    const { node, agent } = refSplit(ref)
    if (!groups.has(node)) groups.set(node, { node, p: num(nodeP[node]), chosen: node === chosenNode, agents: [] })
    const reason = filtered.get(ref) ?? null
    groups.get(node).agents.push({ ref, node, agent, p: reason ? null : num(agentP[ref]), chosen: ref === chosenAgent, filtered: reason })
  }
  for (const node of Object.keys(nodeP)) if (!groups.has(node)) groups.set(node, { node, p: num(nodeP[node]), chosen: node === chosenNode, agents: [] })
  const byP = (a, b) => (b.p ?? -1) - (a.p ?? -1)
  const list = [...groups.values()]
  for (const g of list) g.agents.sort((a, b) => Number(Boolean(a.filtered)) - Number(Boolean(b.filtered)) || byP(a, b))
  return list.sort((a, b) => byP(a, b) || String(a.node).localeCompare(String(b.node)))
}

// 模型：记录里只存了前 20 个与选中项；按概率降序。跳过第三步时给出原因
const MODEL_SKIPPED = { caller: '调用方已指定模型', unsupported: '该 Agent 不支持选模型，用默认模型', empty: '模型目录为空，用默认模型' }
export function modelRows(r) {
  const m = r?.model
  if (!m) return { rows: [], skipped: null }
  if (m.skipped) return { rows: [], skipped: MODEL_SKIPPED[m.skipped] ?? '未选模型' }
  const rows = Object.entries(m.probabilities ?? {})
    .map(([model, p]) => ({ model: modelIdName(model), p: num(p), chosen: model === m.chosen }))
    .sort((a, b) => (b.p ?? -1) - (a.p ?? -1))
  if (m.chosen && !rows.some((x) => x.chosen)) rows.unshift({ model: modelIdName(m.chosen), p: num(m.confidence), chosen: true })
  return { rows, skipped: null, truncated: Boolean(m.truncated) }
}

// 难度三档：概率与选中档
export function difficultyBars(r) {
  const d = r?.difficulty
  if (!d) return null
  return DIFFICULTY_LABELS.map((label, i) => ({ level: i, label, p: num(d.probabilities?.[String(i)]) ?? 0, chosen: d.level === i }))
}

// 决策模型用量：各步 usage 累加 token 与费用（OpenRouter usage 口径，字段缺失时不计）
export function usageSummary(r) {
  const list = Array.isArray(r?.decision?.usage) ? r.decision.usage : []
  let tokens = 0
  let cost = 0
  let hasTokens = false
  let hasCost = false
  for (const u of list) {
    if (!u || typeof u !== 'object') continue
    const t = num(u.total_tokens) ?? (num(u.input_tokens) !== null || num(u.output_tokens) !== null ? (u.input_tokens ?? 0) + (u.output_tokens ?? 0) : null)
    if (t !== null) {
      tokens += t
      hasTokens = true
    }
    if (num(u.cost) !== null) {
      cost += u.cost
      hasCost = true
    }
  }
  return { model: r?.decision?.model ?? null, calls: list.length, tokens: hasTokens ? tokens : null, cost: hasCost ? cost : null }
}

// 派出去的任务地址；没有派出时为空
export function taskHref(r) {
  const ref = r?.delegation?.ref
  return ref ? `#/tasks/${encodeURIComponent(ref)}` : null
}

const FILTER_REASONS = { excluded: '策略排除', not_allowed: '不在自动选型名单', credits: '积分余额偏低', cooldown: '冷却中', quota: '额度窗口已耗尽' }

export function dispatchEvidence(r) {
  const version = num(r?.policyVersion)
  const filtering = (r?.modelFiltering ?? [])
    .filter((group) => group.dropped?.length)
    .map((group) => {
      const [node, agent] = group.ref.split('/')
      const reasons = new Map()
      for (const drop of group.dropped) {
        const deadline = drop.reason === 'cooldown' ? drop.until : drop.resetAt
        const reason = FILTER_REASONS[drop.reason] ?? '已排除'
        const note = num(deadline) === null ? reason : `${reason} · ${drop.reason === 'cooldown' ? '至' : '重置于'} ${fmtTime(deadline)}`
        if (!reasons.has(note)) reasons.set(note, new Set())
        reasons.get(note).add(modelIdName(drop.id))
      }
      return {
        ref: group.ref,
        node,
        agent,
        live: group.live === true,
        reasons: Array.from(reasons, ([note, models]) => ({ note, models: [...models] })),
        omitted: Math.max(0, (num(group.total) ?? group.dropped.length) - group.dropped.length),
      }
    })
  return {
    policy: version === null ? '未记录' : `第 ${version} 版`,
    reused: num(r?.reuse?.at) !== null,
    filtering,
    failure: judgementText(r?.delegation?.failureJudgement),
  }
}

// ── 策略 ──

const entries = (obj) =>
  Object.entries(obj && typeof obj === 'object' ? obj : {}).map(([key, v]) => ({
    key,
    info: typeof v?.info === 'string' ? v.info : '',
    preference: typeof v?.preference === 'string' ? v.preference : '',
  }))

// Agent 层：`*/<agentId>` 是所有设备共用条目（排在最前）；精确键行只覆盖了部分字段时，
// 没写的信息/偏好标记为沿用共用条目（inheritsInfo / inheritsPreference），页面显示「同上（所有设备）」。
const agentEntries = (obj) => {
  const rows = entries(obj)
  const shared = new Map(rows.filter((r) => r.key.startsWith('*/')).map((r) => [r.key.slice(2), r]))
  const tagged = rows.map((r) => {
    const isShared = r.key.startsWith('*/')
    const slash = r.key.indexOf('/')
    const base = isShared || slash <= 0 ? undefined : shared.get(r.key.slice(slash + 1))
    return { ...r, shared: isShared, inheritsInfo: !r.info && Boolean(base?.info), inheritsPreference: !r.preference && Boolean(base?.preference) }
  })
  return [...tagged.filter((r) => r.shared), ...tagged.filter((r) => !r.shared)]
}

export function policyView(p) {
  const d = p?.decision ?? {}
  return {
    configured: Boolean(d.configured),
    hasKey: Boolean(d.hasKey),
    model: d.model ?? null,
    endpoint: d.endpoint ?? null,
    timeoutMs: num(d.timeoutMs),
    rules: (Array.isArray(p?.rules) ? p.rules : []).filter((x) => typeof x === 'string' && x.trim()),
    preference: typeof p?.preference === 'string' ? p.preference.trim() : '',
    nodes: entries(p?.nodes),
    agents: agentEntries(p?.agents),
    models: entries(p?.models),
    exclude: (Array.isArray(p?.exclude) ? p.exclude : []).filter((x) => typeof x === 'string' && x),
    cooldownSeconds: num(p?.cooldownSeconds),
    version: num(p?.version),
    updatedAt: typeof p?.updatedAt === 'string' ? p.updatedAt : null,
    source: typeof p?.source === 'string' ? p.source : null,
    syncedAt: typeof p?.syncedAt === 'string' ? p.syncedAt : null,
  }
}

// 主节点在线时以权威版本为准；主节点离线时展示最新可读缓存。
export function sharedPolicy(meshes) {
  const readable = meshes.filter((m) => m.ok && m.result)
  const primary =
    readable.find((m) => m.result.source === 'primary') ??
    readable.reduce((best, m) => {
      if (!best || (num(m.result.version) ?? -1) > (num(best.result.version) ?? -1)) return m
      return best
    }, null)
  const skewed = primary ? readable.filter((m) => m !== primary && num(m.result.version) !== num(primary.result.version)) : []
  return { primary, skewed }
}

// 策略页表格分区：设备策略、Agent 策略、模型说明依次排列，没有内容的不出
export function policyLayers(p) {
  return [
    { key: 'nodes', title: '设备策略', rows: p?.nodes ?? [] },
    { key: 'agents', title: 'Agent 策略', rows: p?.agents ?? [] },
    { key: 'models', title: '模型说明', rows: p?.models ?? [] },
  ].filter((l) => l.rows.length)
}

// 策略更新行：只写更新时间（版本号放 title）；从节点缓存久未与主节点同步时按现有离线口径标过期
export function policyVersionLine(p, now = Date.now()) {
  const t = typeof now === 'number' ? now : now.getTime()
  const version = num(p?.version)
  let text = version === null ? '未同步' : version === 0 ? '未设置' : fmtTime(p?.updatedAt)
  const title = version ? `第 ${version} 版` : ''
  const syncedAt = timeMs(p?.syncedAt)
  const stale = p?.source === 'cache' && syncedAt > 0 && syncedAt < t - 180000
  if (stale) text = `${text} · 离线 · 数据截至 ${fmtTime(p.syncedAt)}`
  return { text, title, stale }
}

// ── 冷却 ──

export const COOLDOWN_KINDS = { rate_limit: '限流', quota: '额度用尽', host_fault: '宿主或机器异常', transient: '临时问题' }

// 未到期的冷却（字段缺失或形状不对时为空）
export function activeCooldowns(list, now = Date.now()) {
  const t = typeof now === 'number' ? now : now.getTime()
  return (Array.isArray(list) ? list : []).filter((c) => c && typeof c === 'object' && num(c.until) !== null && c.until > t)
}

// Agent 状态胶囊的冷却形态：整个 Agent 冷却 →「冷却中 · 剩 12 分」；只冷却部分模型 →「部分模型冷却」。
// tip 为悬停逐条说明（范围 + 原因 + 到期时间）；没有冷却返回 null
export function cooldownView(agent, now = Date.now()) {
  const t = typeof now === 'number' ? now : now.getTime()
  const list = activeCooldowns(agent?.cooldowns, t)
  if (!list.length) return null
  const tip = list
    .slice()
    .sort((a, b) => Number(b.scope === 'agent') - Number(a.scope === 'agent') || a.until - b.until)
    .map((c) => {
      const what = c.scope === 'agent' ? '整个 Agent' : (c.models ?? []).map(modelIdName).join('、') || '部分模型'
      const why = c.reason || COOLDOWN_KINDS[c.kind] || '冷却'
      return `${what} · ${why} · 至 ${fmtTime(c.until)}`
    })
  const whole = list.filter((c) => c.scope === 'agent')
  if (whole.length) {
    const until = Math.max(...whole.map((c) => c.until))
    return { scope: 'agent', label: `冷却中 · 剩 ${fmtLeft(until - t)}`, tip }
  }
  return { scope: 'model', label: '部分模型冷却', tip }
}

// ── 失败判定 ──

export const FAILURE_CAUSES = { quota: '额度用尽', transient: '临时问题', host_fault: '宿主或机器异常', task: '任务本身', false_alarm: '其实已做完' }

// 一行：额度用尽，2 个模型冷却到 11-21 12:32。没有冷却的只写原因
export function judgementText(j) {
  if (!j || typeof j !== 'object' || !j.cause) return null
  const cause = FAILURE_CAUSES[j.cause] ?? String(j.cause)
  const c = j.cooldown
  if (!c || num(c.until) === null) return cause
  const models = Array.isArray(c.models) ? c.models : []
  const what =
    c.scope === 'agent' ? '整个 Agent ' : models.length === 1 ? `${modelIdName(models[0])} ` : models.length > 1 ? `${models.length} 个模型` : '该模型'
  return `${cause}，${what}冷却到 ${fmtTime(c.until)}`
}

// 失败判定所在：任务行 metadata（接收方任务或委派读回的远端任务）
export const failureJudgementOf = (...tasks) => tasks.map((t) => t?.metadata?.failureJudgement).find((j) => j && typeof j === 'object') ?? null

export function dispatchSummary(task) {
  const text = String(task ?? '').trim()
  const marker = '[助手交办]'
  const at = text.indexOf(marker)
  return at < 0 ? text : text.slice(at + marker.length).trim() || text
}

// 任务详情「调度」块：schedulerDecision {id,node,agent,model,difficulty,reason} → 展示字段
export function schedulerView(decision) {
  if (!decision || typeof decision !== 'object' || !decision.node || !decision.agent) return null
  return {
    target: `${decision.node}/${decision.agent}`,
    model: decision.model || '',
    ...(decision.effort !== undefined ? { effort: decision.effort ?? '默认' } : {}),
    label: '智能调度',
    reason: String(decision.reason ?? '').trim(),
  }
}
