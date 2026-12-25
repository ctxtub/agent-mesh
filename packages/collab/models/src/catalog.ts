/**
 * 模型目录。清单只来自各宿主驱动，键带 Agent 与提供方（同一模型可挂在多个提供方下）；
 * 上下文窗口与价格只取 models.dev 官方目录，未收录的如实缺失，不按名字猜测。
 */
import type { ModelCatalogStatus } from '@agent-mesh/contracts/planes'
import { ensure } from '@agent-mesh/kernel/errors'
import { canon, modelKey, tail } from '@agent-mesh/kernel/model-id'

type Loose = Record<string, any>

/** 元数据源端口：models.dev 查找索引的最小面（ModelMetaSource 与测试桩同构）。 */
interface MetaSourceLike {
  lookup(modelId: string): Loose | null
  lastSync?: number
}

/** 目录键：同一 Agent 下同 id 不同 provider 是不同条目。 */
const catalogKey = (agent: string, item: Loose): string => (item.provider ? `${agent}:${item.provider}:${item.id}` : `${agent}:${item.id}`)

export class CatalogManager {
  options: Loose
  models: Map<string, Loose>
  #agentCatalogs = new Map<string, ModelCatalogStatus>()
  lastSync: number
  syncIntervalMs: number
  metaSource: MetaSourceLike | null

  constructor(options: Loose = {}) {
    this.options = options
    this.models = new Map()
    this.lastSync = 0
    this.syncIntervalMs = options.syncIntervalMs ?? 15 * 60 * 1000
    this.metaSource = options.metaSource ?? null
  }

  normalizeModel(raw: Loose, agent: string) {
    const id = raw.id ?? raw.modelId ?? raw.name
    ensure(typeof id === 'string' && id.length > 0, 'Invalid model identifier')
    const name = raw.name ?? raw.displayName ?? id
    return {
      id,
      ...(typeof raw.provider === 'string' && raw.provider ? { provider: raw.provider } : {}),
      quotaScope: this.options.modelQuotaScope?.(agent, { id, name }) ?? null,
      name,
      channelAgent: agent,
      ...(Array.isArray(raw.efforts) ? { efforts: raw.efforts } : {}),
      ...(typeof raw.defaultEffort === 'string' ? { defaultEffort: raw.defaultEffort } : {}),
      default: Boolean(raw.default),
      status: raw.status ?? 'available',
      updatedAt: Date.now(),
    }
  }

  /**
   * 官方元数据连接：先按 kernel 的 modelKey 规则得到合并键，再只按合并键查官方目录。
   * 命中补 contextWindow / pricing（USD 每百万 token）/ 官方名，metaMatch 为 exact
   * （合并键就是宿主 id 本身）或 derived（只去掉了推理档位，同一模型同价）；
   * 未命中（含服务档变体没有自己的官方条目）一律为 null，不借用基础模型的数据。
   */
  withMeta(item: Loose): Loose {
    const has = (key: string) => this.metaSource?.lookup(key) != null
    const key = modelKey(item.id, has)
    const meta = this.metaSource?.lookup(key) ?? null
    const metaId = meta ? key : null
    const metaMatch = meta ? (key === canon(tail(item.id)) ? 'exact' : 'derived') : null
    if (!meta)
      return {
        ...item,
        contextWindow: null,
        pricing: null,
        metaMatch: null,
        metaId: null,
        modelKey: key,
        officialName: null,
        description: null,
        releaseDate: null,
        family: null,
        reasoning: null,
        priceSource: null,
        quotaScope: item.quotaScope ?? null,
      }
    return {
      ...item,
      metaMatch,
      metaId,
      modelKey: key,
      officialName: meta.officialName ?? null,
      description: meta.description ?? null,
      releaseDate: meta.releaseDate ?? null,
      family: meta.family ?? null,
      reasoning: typeof meta.reasoning === 'boolean' ? meta.reasoning : null,
      priceSource: meta.provider ?? null,
      quotaScope: item.quotaScope ?? null,
      name: item.name === item.id && meta.officialName ? meta.officialName : item.name,
      contextWindow: meta.contextWindow ?? null,
      pricing:
        Number.isFinite(meta.inputUSD) || Number.isFinite(meta.outputUSD)
          ? {
              ...(Number.isFinite(meta.inputUSD) ? { inputUSD: meta.inputUSD } : {}),
              ...(Number.isFinite(meta.outputUSD) ? { outputUSD: meta.outputUSD } : {}),
            }
          : null,
    }
  }

  async syncAgent(agentId: string, driver: Loose) {
    let res
    let items
    try {
      res = await driver.models()
      items = (Array.isArray(res?.models) ? res.models : []).map((m: Loose) => this.normalizeModel(m, agentId))
    } catch (error) {
      const previous = this.#agentCatalogs.get(agentId)
      if (previous) this.#agentCatalogs.set(agentId, { ...previous, stale: true })
      throw error
    }
    if (res?.catalog) this.#agentCatalogs.set(agentId, res.catalog)
    else this.#agentCatalogs.delete(agentId)
    for (const key of this.models.keys()) if (key.startsWith(`${agentId}:`)) this.models.delete(key)
    for (const item of items) this.models.set(catalogKey(agentId, item), item)
    this.lastSync = Date.now()
    return items.map((item: Loose) => this.withMeta(item))
  }

  /** 已同步的模型；agent 可以是本机 Agent id，也可以写成「节点/Agent」。 */
  list({ agent }: { agent?: string } = {}) {
    const [node, id] = agent?.includes('/') ? agent.split('/') : [undefined, agent]
    if (node && !(this.options.localNodes ?? []).includes(node)) return []
    return [...this.models.values()].filter((model) => !id || model.channelAgent === id).map((model) => this.withMeta(model))
  }

  observedCatalogs() {
    return this.#agentCatalogs.size ? { agentCatalogs: Object.fromEntries(this.#agentCatalogs) } : {}
  }

  snapshot() {
    return {
      total: this.models.size,
      lastSync: this.lastSync,
      metaLastSync: this.metaSource?.lastSync ?? 0,
      models: Array.from(this.models.values()).map((m) => this.withMeta(m)),
    }
  }
}
