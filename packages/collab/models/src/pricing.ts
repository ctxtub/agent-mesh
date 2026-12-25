/**
 * models.dev 官方模型元数据（上下文窗口与价格，价格为每百万 token 美元）：只读拉取并缓存到磁盘。
 * 拉取失败保留上次索引；缓存损坏等同于从未同步。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fetchOutbound } from '@agent-mesh/infra/http'
import { canon } from '@agent-mesh/kernel/model-id'

type Loose = Record<string, any>

const MODELS_DEV_URL = 'https://models.dev/api.json'
const META_TIMEOUT_MS = 15000

/** 厂商自营提供方（models.dev provider 键精确匹配，不含 -cn/-coding-plan/-token-plan
    变体）：同 id 多提供方列出时按此序优先取价。 */
const FIRST_PARTY_PROVIDERS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'zai',
  'zhipuai',
  'moonshotai',
  'minimax',
  'xai',
  'mistral',
  'alibaba',
  'meta',
  'xiaomi',
]

/** 套餐类提供方（0/0 订阅价，非报价）：provider 键匹配 /(coding|token)-plan/。 */
const PLAN_PROVIDER = /(coding|token)-plan/

/** 取价优先级：厂商条目为其 FIRST_PARTY_PROVIDERS 下标，非套餐 100，套餐 200。 */
const providerRank = (providerKey: string): number => {
  const firstParty = FIRST_PARTY_PROVIDERS.indexOf(providerKey)
  if (firstParty >= 0) return firstParty
  return PLAN_PROVIDER.test(providerKey) ? 200 : 100
}

/**
 * 把 api.json 原文归一化为查找索引：模型 id（小写）→ 官方元数据条目。
 * 同一 id 被多家提供方列出时，只有产出非空数据的条目参与比较，按 rank 择一：
 * 厂商自营条目（FIRST_PARTY_PROVIDERS 序）优先，无厂商条目取首个非套餐类
 * 提供方，只剩套餐类仍取首个；同 rank 取 models.dev 原遍历顺序中先出现者。
 * 字段缺失的条目只保留存在的字段，绝不补猜测值（上下文或价格缺失即为缺失，展示为「—」）。
 * 每个条目带 provider 字段（选中的 models.dev provider 键，即价格来源）。
 */
export function buildModelMetaIndex(catalogJson: unknown) {
  const index = new Map<string, Loose>()
  const ranks = new Map<string, number>()
  if (!catalogJson || typeof catalogJson !== 'object') return index
  for (const [providerKey, provider] of Object.entries(catalogJson)) {
    const models = (provider as Loose)?.models
    if (!models || typeof models !== 'object') continue
    for (const m of Object.values(models) as Loose[]) {
      if (!m || typeof m.id !== 'string' || !m.id) continue
      // 索引键为 canon(id)：同一模型的 `.`/`-`/`_` 写法共用一个条目，跨写法同样按 rank 取价。
      const key = canon(m.id)
      const cost = m.cost ?? {},
        limit = m.limit ?? {}
      const entry: Loose = {}
      if (typeof m.name === 'string' && m.name) entry.officialName = m.name
      if (Number.isFinite(limit.context) && limit.context > 0) entry.contextWindow = limit.context
      if (Number.isFinite(cost.input)) entry.inputUSD = cost.input
      if (Number.isFinite(cost.output)) entry.outputUSD = cost.output
      if (typeof m.reasoning === 'boolean') entry.reasoning = m.reasoning
      if (typeof m.description === 'string' && m.description) entry.description = m.description.slice(0, 500)
      if (typeof m.release_date === 'string' && m.release_date) entry.releaseDate = m.release_date
      if (typeof m.family === 'string' && m.family) entry.family = m.family
      if (Object.keys(entry).length > 0) {
        const rank = providerRank(providerKey),
          selected = ranks.get(key)
        if (selected === undefined || rank < selected) {
          entry.provider = providerKey
          index.set(key, entry)
          ranks.set(key, rank)
        }
      }
    }
  }
  return index
}

/** models.dev 元数据源：进程内索引 + 可选磁盘缓存（重启不重拉），拉取失败保留上次数据。 */
export class ModelMetaSource {
  url: string
  cachePath: string | null
  timeoutMs: number
  index: Map<string, Loose>
  lastSync: number

  constructor(options: Loose = {}) {
    this.url = options.url ?? MODELS_DEV_URL
    this.cachePath = options.cachePath ?? null
    this.timeoutMs = options.timeoutMs ?? META_TIMEOUT_MS
    this.index = new Map()
    this.lastSync = 0
    if (this.cachePath) {
      try {
        const cached = JSON.parse(readFileSync(this.cachePath, 'utf8'))
        this.index = buildModelMetaIndex(cached.catalog)
        this.lastSync = cached.fetchedAt ?? 0
      } catch {
        // 缓存缺失或损坏：等价于从未同步，首次 sync 后再落盘
      }
    }
  }

  /** 按模型 id 查官方元数据；未命中返回 null（调用方如实呈现缺失，不得回退猜测）。 */
  lookup(modelId: string) {
    if (typeof modelId !== 'string' || !modelId) return null
    return this.index.get(canon(modelId)) ?? null
  }

  async sync() {
    let json: unknown
    try {
      const res = await fetchOutbound(this.url, { timeoutMs: this.timeoutMs, headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      json = await res.json()
    } catch (e: any) {
      return { ok: false, reason: e?.message ?? String(e) }
    }
    this.index = buildModelMetaIndex(json)
    this.lastSync = Date.now()
    if (this.cachePath) {
      try {
        mkdirSync(dirname(this.cachePath), { recursive: true })
        writeFileSync(this.cachePath, JSON.stringify({ fetchedAt: this.lastSync, catalog: json }))
      } catch {
        // 缓存写失败不影响本次内存索引
      }
    }
    return { ok: true, count: this.index.size }
  }
}
