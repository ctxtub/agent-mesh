// model-catalog.js：跨节点模型目录合并。
// 「按模型」视图与抽屉模型标签共用的纯函数：同一 modelKey 的宿主条目合并为一行
//（推理档位、网关前缀、写法差异归一；服务档按 model-key 规则仍是独立行），
// 官方目录元数据决定展示 ID/上下文/价格，via 记录每个「节点别名/agent」下的
// 宿主模型 id 与该 Agent 的额度范围（quotaScope）。
import { nodeIdentity } from '../lib/api.js'
import { validQuotaWindows } from './overview-model.js'

// 推理档位的展示顺序；表外的值排在后面，保持首次出现的顺序
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const effortRank = (e) => {
  const i = EFFORT_ORDER.indexOf(e)
  return i < 0 ? EFFORT_ORDER.length : i
}

// 厂商自营 provider（models.dev 目录 priceSource 值）→ 厂商名，全仓只此一份
const PROVIDER_GROUPS = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  zai: '智谱 GLM',
  zhipuai: '智谱 GLM',
  moonshotai: 'Moonshot Kimi',
  minimax: 'MiniMax',
  xai: 'xAI',
  mistral: 'Mistral',
  alibaba: '阿里 Qwen',
  meta: 'Meta',
  xiaomi: '小米',
}

// key 前缀推断 → 厂商名（厂商自营未命中时的兜底，按表序首个命中生效）
const KEY_PREFIX_GROUPS = [
  [/^claude/, 'Anthropic'],
  [/^(gpt|o\d)/, 'OpenAI'],
  [/^(gemini|gemma)/, 'Google'],
  [/^deepseek/, 'DeepSeek'],
  [/^glm/, '智谱 GLM'],
  [/^kimi/, 'Moonshot Kimi'],
  [/^(hy\d|hunyuan)/, '腾讯混元'],
  [/^minimax/, 'MiniMax'],
  [/^qwen/, '阿里 Qwen'],
  [/^grok/, 'xAI'],
  [/^(swe-|adaptive)/, 'Cognition'],
]

// 自建网关的宿主 id 前缀：无官方元数据且全部 id 走这类网关前缀时归「自建网关」
const GATEWAY_ID_PREFIXES = ['custom:', 'openai-api:']

// 服务档后缀（词表与 packages/core/kernel/src/model-id.ts 的 SERVICE_TIERS 一致，由测试核对）：合并键末尾带这些词时，
// 若官方名里没体现，就在名字后标出来，避免「Claude Opus 5」与其 fast 档同名两行。
export const SERVICE_TIERS = ['fast', 'priority', 'lightning', 'thinking', '1m']
const canonName = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')

/**
 * 宿主模型 id → 展示用模型名，前端只此一份（后端同名规则在 packages/core/kernel/src/model-id.ts 的 modelName，由测试核对）。
 * id 是 JSON 数组 `["<提供方>","<模型>"]` 时只取模型，其余写法原样返回。调度记录里的键会在后面带「 · 档位」，照样保留。
 * 只用于展示，派活用的原始 id 不动。
 */
export function modelIdName(id) {
  const [, raw, suffix] = (typeof id === 'string' && id.match(/^(\[.*\])( · .+)?$/)) || []
  if (!raw) return id
  try {
    const parts = JSON.parse(raw)
    if (Array.isArray(parts) && parts.length === 2 && parts.every((x) => typeof x === 'string' && x)) return parts[1] + (suffix ?? '')
  } catch {}
  return id
}

/**
 * 显示名：fusion 组合写成「主模型 ＋ 副模型」；有官方名用官方名，并补上官方名里没有的服务档后缀；
 * 都没有时用合并键。纯函数。
 */
export function displayName(key, officialName) {
  if (key.startsWith('fusion-')) {
    const [main, side] = key.slice('fusion-'.length).split('-sidekick-')
    return side ? `${main} ＋ ${side}` : key
  }
  if (!officialName) return key
  const words = key.split('-')
  const tiers = []
  while (words.length > 1 && SERVICE_TIERS.includes(words[words.length - 1])) tiers.unshift(words.pop())
  const missing = tiers.filter((t) => !canonName(officialName).split('-').includes(t))
  return missing.length ? `${officialName} · ${missing.join(' ')}` : officialName
}

// 分组判定优先级（与任务单一致）：fusion → 自建网关 → 厂商自营 priceSource → key 前缀 → 其他
function groupOf(row, hasMeta, ids) {
  if (row.key.startsWith('fusion-')) return '组合模型'
  if (!hasMeta && ids.every((id) => GATEWAY_ID_PREFIXES.some((p) => id.startsWith(p)))) return '自建网关'
  if (row.priceSource && PROVIDER_GROUPS[row.priceSource]) return PROVIDER_GROUPS[row.priceSource]
  for (const [re, g] of KEY_PREFIX_GROUPS) if (re.test(row.key)) return g
  return '其他'
}

/**
 * 合并三节点 models 观察结果为模型目录行（useMeshes('models') 的 meshes 数组，
 * 只处理 m.ok 的节点；行序为 modelKey 首次出现顺序）。每项：
 * { key, name, id, contextWindow, pricing, priceSource, efforts, via, group }
 * - key：modelKey；name：officialName 优先，否则 key（宿主 name 有网关自定义名称，不使用）；
 *   id：展示 ID，有元数据取 metaId，否则 key；
 * - contextWindow/pricing/priceSource：取首个有元数据（metaId 非 null）的条目，
 *   同 metaId 条目共享官方数据；全部无元数据则为 null（页面显示「未公开」）；
 * - efforts：合并条目 efforts 里的 id，去重后按 EFFORT_ORDER 排序；
 * - via：{ '<节点别名>/<channelAgent>': { ids: [宿主模型 id…去重], quotaScope: 首个非 null } }；
 * - group：fusion- 前缀→'组合模型'；无元数据且全部宿主 id 为 custom:/openai-api:
 *   前缀→'自建网关'；priceSource 命中厂商自营表→厂商名；否则 key 前缀推断；再否则 '其他'。
 */
export function mergeModelCatalog(modelMeshes) {
  const rows = new Map()
  for (const m of modelMeshes ?? []) {
    if (!m?.ok) continue
    const alias = nodeIdentity(m).alias
    const callerModels = Object.values(m.result?.callerModels ?? {})
      .flat()
      .map((x) => ({ ...x, caller: true }))
    for (const x of [...(m.result?.models ?? []), ...callerModels]) {
      const key = x?.modelKey
      if (!key || !x.channelAgent) continue
      let row = rows.get(key)
      if (!row) {
        row = { key, name: null, meta: null, ids: [], effortSet: new Set(), via: {} }
        rows.set(key, row)
      }
      const vk = `${alias}/${x.channelAgent}`
      let via = row.via[vk]
      if (!via) {
        via = { ids: [], quotaScope: null }
        row.via[vk] = via
      }
      if (x.id && !via.ids.includes(x.id)) via.ids.push(x.id)
      via.models ??= []
      if (!via.models.some((model) => model.id === x.id))
        via.models.push({ id: x.id, name: x.name, default: x.default, efforts: x.efforts ?? [], defaultEffort: x.defaultEffort })
      if (x.caller) {
        via.caller = true
        row.callerName ??= x.name
      }
      if (x.id && !row.ids.includes(x.id)) row.ids.push(x.id)
      if (via.quotaScope == null && x.quotaScope != null) via.quotaScope = x.quotaScope
      if (x.metaId != null && !row.meta) row.meta = x
      if (row.name == null && x.officialName) row.name = x.officialName
      for (const effort of x.efforts ?? []) row.effortSet.add(effort.id)
    }
  }
  return [...rows.values()].map((row) => {
    const meta = row.meta
    return {
      key: row.key,
      name: displayName(row.key, row.name || row.callerName),
      id: meta?.metaId ?? row.key,
      contextWindow: meta?.contextWindow ?? null,
      pricing: meta?.pricing ?? null,
      priceSource: meta?.priceSource ?? null,
      efforts: [...row.effortSet].sort((a, b) => effortRank(a) - effortRank(b)),
      via: row.via,
      group: groupOf({ key: row.key, priceSource: meta?.priceSource ?? null }, meta != null, row.ids),
    }
  })
}

export function modelCatalogStatus(mesh, agent, now = Date.now()) {
  const catalogs = mesh?.ok && mesh.result?.agentCatalogs
  if (!catalogs || !Object.hasOwn(catalogs, agent)) return []
  const catalog = catalogs[agent]
  const labels = []
  if (catalog.complete === false) labels.push('目录不完整')
  if (catalog.stale) labels.push('上次目录')
  if (Date.parse(catalog.expiresAt) <= now) labels.push('目录已过期')
  return labels
}

export function hasCallerModelCatalog(mesh, agent) {
  return Boolean(mesh?.ok && Object.hasOwn(mesh.result?.callerModels ?? {}, agent))
}

/**
 * 按模型维度评估某个 Agent 的额度状况，给「可用 Agent」胶囊排序与徽标用：
 * 返回 {text, percent, rank} 或 null（无额度/不适用时不显示徽标、排最后）。
 * - quotaScope.free → 免费档（即使该 Agent 没有额度数据也成立，rank 100 置顶）；
 * - quota 缺失、status 'unsupported'、无 allowance → null；
 * - 积分制 → 余额文本（>=1000 写 '3.2k cr'，否则整数 'N cr'），percent 分档
 *   >200→100 / 50–200→40 / <50→10，rank 固定 80；
 * - 订阅制 → 取 category ∈ quotaScope.categories 的窗口（无 categories 或一个都
 *   匹配不上时用全部窗口，保守口径），忽略 remainingPercent 非数字的窗口，
 *   取剩余百分比最小值作 percent，text 'N%'，rank=percent；全部窗口被忽略 → null。
 * quota 为 channels 段 quotas 里单个 agent 的对象（mergeAgentRows 行里的 row.quota）。
 */
export function agentQuotaForModel(quota, quotaScope, now = Date.now()) {
  if (quotaScope?.free) return { text: '免费档', percent: 100, rank: 100 }
  if (!quota || quota.stale || quota.status === 'unsupported' || !quota.allowance) return null
  const a = quota.allowance
  if (a.type === 'credits') {
    const n = typeof a.balance === 'number' && Number.isFinite(a.balance) ? a.balance : 0
    const text = n >= 1000 ? `${(n / 1000).toFixed(1)}k cr` : `${Math.round(n)} cr`
    const percent = n > 200 ? 100 : n >= 50 ? 40 : 10
    return { text, percent, rank: 80 }
  }
  if (Array.isArray(a.windows) && a.windows.length) {
    const cats = Array.isArray(quotaScope?.categories) ? quotaScope.categories : null
    const scoped = cats ? a.windows.filter((w) => cats.includes(w?.category)) : []
    const windows = validQuotaWindows(quota, now)
    const wins = scoped.length ? windows.filter((w) => cats.includes(w.category)) : windows
    if (!wins.length) return null
    const percent = Math.min(...wins.map((w) => w.remainingPercent))
    return { text: `${percent}%`, percent, rank: percent }
  }
  return null
}

/** 目录中经由某 Agent（'<node>/<agent>'）可用的模型数（卡片底部 / 抽屉标签计数） */
export function agentModelCount(catalog, agentId) {
  return (catalog ?? []).filter((m) => m?.via && Object.hasOwn(m.via, agentId)).length
}

// 固定排末位的分组（按此顺序）
const TAIL_GROUPS = ['其他', '自建网关', '组合模型']

/**
 * 目录行 → 分组视图：返回 [{group, rows, collapsedByDefault}]。
 * 组顺序：组内行数降序（同数按组名 localeCompare），'其他' / '自建网关' / '组合模型'
 * 按此顺序固定排最后；组内按 via 的 Agent 数降序、再按 name localeCompare；
 * '自建网关' 与 '组合模型' 默认收起。
 */
export function groupModelCatalog(rows) {
  const byGroup = new Map()
  for (const m of rows ?? []) {
    if (!byGroup.has(m.group)) byGroup.set(m.group, [])
    byGroup.get(m.group).push(m)
  }
  const sortRows = (list) => list.slice().sort((a, b) => Object.keys(b.via).length - Object.keys(a.via).length || String(a.name).localeCompare(String(b.name)))
  const tail = TAIL_GROUPS.filter((g) => byGroup.has(g)).map((g) => ({
    group: g,
    rows: sortRows(byGroup.get(g)),
    collapsedByDefault: g !== '其他',
  }))
  return [
    ...[...byGroup.keys()]
      .filter((g) => !TAIL_GROUPS.includes(g))
      .sort((a, b) => byGroup.get(b).length - byGroup.get(a).length || a.localeCompare(b))
      .map((g) => ({ group: g, rows: sortRows(byGroup.get(g)), collapsedByDefault: false })),
    ...tail,
  ]
}

/**
 * 一行的「可用 Agent」胶囊数据：via 每个 key 产出 {key, ids, quota}，
 * quota 由注入的 quotaOf(key, quotaScope) 计算（页面包装 agentQuotaForModel，
 * 传该 Agent 行的 row.quota）；按 quota.rank 降序、null 排最后，rank 相同按 key。
 */
export function sortedAgentPills(item, quotaOf) {
  return Object.entries(item?.via ?? {})
    .map(([key, v]) => ({
      key,
      ids: v.ids,
      quota: v.caller ? null : quotaOf(key, v.quotaScope),
      ...(v.caller ? { caller: true } : {}),
    }))
    .sort((a, b) => (b.quota?.rank ?? -1) - (a.quota?.rank ?? -1) || a.key.localeCompare(b.key))
}
