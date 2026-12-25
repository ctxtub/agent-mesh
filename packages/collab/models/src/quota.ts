/**
 * 额度状态机：四态（healthy / rate_limited / unknown / unsupported）、冷却和探测缓存。
 * 怎样探测由各插件的 quota 声明决定，这里不出现任何宿主名与宿主端点。
 */
import type { QuotaProbe, QuotaProbeRow } from '@agent-mesh/contracts/planes'

/** 探测失败时沿用上次成功额度的最长时间：6 小时（覆盖 5h 窗口一个周期，周窗口剩余变化慢）。 */
export const STALE_QUOTA_MAX_AGE_MS = 6 * 60 * 60_000

/** 冷却类型：已有的 429 限流、额度用尽、宿主或机器异常、临时问题。 */
export type CooldownKind = 'rate_limit' | 'quota' | 'host_fault' | 'transient'
/** 对外的冷却条目（`cooldowns` 字段的元素）。 */
export interface CooldownEntry {
  scope: 'agent' | 'model'
  models?: string[]
  kind: CooldownKind
  until: number
  reason: string
}
type JudgedCooldown = CooldownEntry
/** 宿主异常的逐级冷却时长：5、15、60 分钟，封顶 60 分钟。 */
export const HOST_FAULT_LADDER_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000]

/** 从一组冷却里挑出对（Agent 或指定模型）生效的一条：不传 model 只看整个 Agent 的，多条命中取到期最晚。 */
export function pickCooldown(entries: readonly CooldownEntry[], model?: string): CooldownEntry | null {
  let hit: CooldownEntry | null = null
  for (const e of entries) {
    if (e.scope === 'model' && !(model !== undefined && e.models?.includes(model))) continue
    if (!hit || e.until > hit.until) hit = e
  }
  return hit
}

export class QuotaManager {
  options: Record<string, any>
  /** 插件名 → 额度声明；没有声明的插件按 unknown 处理。 */
  quotaRows: Record<string, QuotaProbeRow>
  /** 429 冷却（整个 Agent）。 */
  cooldowns: Map<string, { until: number; reason: string; recordedAt: number }>
  /** 失败判定冷却：agentId → 条目表。 */
  judged: Map<string, Map<string, JudgedCooldown>>
  /** 宿主异常的连续次数（按 Agent）。 */
  faultCounts: Map<string, number>
  cachedQuotas: Map<string, { quota: any; at: number; ttl?: number }>
  #cacheGeneration = new Map<string, number>()
  cacheTtlMs: number
  failureCacheTtlMs: number
  cooldownSeconds: number
  /** 插件名 → 探测函数，取自额度声明；测试可直接替换。 */
  probes: QuotaProbe
  /** 最近一次探测成功的额度：探测偶发失败时沿用，不让 auto 过滤因一次失败失去额度依据。 */
  lastGood: Map<string, { updatedAt: number; allowance: unknown } & Record<string, unknown>>

  constructor(options: Record<string, any> = {}) {
    this.options = options
    this.quotaRows = options.quotaRows ?? {}
    this.cooldowns = new Map() // agentId -> { until, reason }
    this.judged = new Map()
    this.faultCounts = new Map()
    this.cachedQuotas = new Map() // agentId -> { quota, at }
    this.lastGood = new Map() // agentId -> 最近一次探测成功的额度（探测失败时沿用）
    this.cacheTtlMs = options.quotaCacheTtlMs ?? 15 * 60 * 1000
    // 探测失败结果的短缓存：失败往往可自愈（网络超时、上游抖动），
    // 不应与成功结果同享 15min 窗口。生效值取 min(failureCacheTtlMs, cacheTtlMs)。
    this.failureCacheTtlMs = options.quotaFailureCacheTtlMs ?? 60000
    // 429 冷却的默认时长；配置了 scheduler.cooldownSeconds 时以它为准。
    this.cooldownSeconds = options.cooldownSeconds ?? 240
    this.probes = Object.fromEntries(Object.entries(this.quotaRows).flatMap(([plugin, { probe }]) => (probe ? [[plugin, probe]] : [])))
  }

  recordCooldown(agentId: string, seconds = this.cooldownSeconds, reason = 'Rate limited (429)') {
    const until = Date.now() + seconds * 1000
    this.cooldowns.set(agentId, { until, reason, recordedAt: Date.now() })
    return this.cooldowns.get(agentId)
  }

  isCoolingDown(agentId: string) {
    const record = this.cooldowns.get(agentId)
    if (!record) return false
    if (Date.now() >= record.until) {
      this.cooldowns.delete(agentId)
      return false
    }
    return true
  }

  /**
   * 失败判定冷却（额度用尽 / 宿主异常 / 临时问题）：与 429 冷却同在本类内存里，重启即清空，到期自动解除。
   * 同一 Agent 下相同范围与类型的条目互相覆盖（模型范围按模型集合区分）。
   */
  recordJudged(agentId: string, entry: { scope: 'agent' | 'model'; models?: string[]; kind: CooldownKind; until: number; reason: string }) {
    const models = entry.scope === 'model' ? [...new Set(entry.models ?? [])].sort() : undefined
    const key = `${entry.scope}:${entry.kind}:${models?.join(',') ?? ''}`
    const entries = this.judged.get(agentId) ?? new Map<string, JudgedCooldown>()
    entries.set(key, { scope: entry.scope, ...(models ? { models } : {}), kind: entry.kind, until: entry.until, reason: entry.reason })
    this.judged.set(agentId, entries)
  }

  /**
   * 宿主异常冷却：同一 Agent 连续判到时依次冷却 5、15、60 分钟（60 分钟封顶），
   * 该 Agent 任一任务 COMPLETED 后经 clearFaults 清零。返回本次的连续次数与到期时间。
   */
  recordHostFault(agentId: string) {
    const count = (this.faultCounts.get(agentId) ?? 0) + 1
    this.faultCounts.set(agentId, count)
    const until = Date.now() + HOST_FAULT_LADDER_MS[Math.min(count, HOST_FAULT_LADDER_MS.length) - 1]
    this.recordJudged(agentId, { scope: 'agent', kind: 'host_fault', until, reason: `宿主或机器异常（第 ${count} 次）` })
    return { count, until }
  }

  clearFaults(agentId: string) {
    this.faultCounts.delete(agentId)
  }

  /** 该 Agent 当前生效的全部冷却（429 与失败判定），形状即对外 `cooldowns` 字段；到期条目顺带清除。 */
  cooldownsOf(agentId: string): CooldownEntry[] {
    const now = Date.now()
    const out: CooldownEntry[] = []
    const rate = this.cooldowns.get(agentId)
    if (rate && rate.until > now) out.push({ scope: 'agent', kind: 'rate_limit', until: rate.until, reason: rate.reason })
    else if (rate) this.cooldowns.delete(agentId)
    const entries = this.judged.get(agentId)
    if (entries) {
      for (const [key, e] of entries) {
        if (e.until <= now) entries.delete(key)
        else out.push({ ...e })
      }
      if (entries.size === 0) this.judged.delete(agentId)
    }
    return out
  }

  /**
   * 候选过滤用的冷却查询。范围有两种：整个 Agent（scope: 'agent'）与指定模型（scope: 'model'）。
   * 不传 model 只看整个 Agent 的冷却；传 model 时还看包含该模型的模型范围冷却。
   * 多条同时命中时返回到期最晚的一条。
   */
  cooldownFor(agentId: string, model?: string): CooldownEntry | null {
    return pickCooldown(this.cooldownsOf(agentId), model)
  }

  getCooldownSeconds(agentId: string) {
    const record = this.cooldowns.get(agentId)
    if (!record) return 0
    const remaining = Math.max(0, Math.ceil((record.until - Date.now()) / 1000))
    if (remaining === 0) {
      this.cooldowns.delete(agentId)
    }
    return remaining
  }

  // 探测结果 → 额度对象：读到额度记 healthy，失败记 unknown 并附原因。
  quotaFromProbe(agentId: string, allowance: any, reason?: string) {
    return allowance
      ? { agent: agentId, status: 'healthy', allowance, updatedAt: Date.now() }
      : { agent: agentId, status: 'unknown', allowance: null, reason, updatedAt: Date.now() }
  }

  invalidate(agentId: string) {
    this.#cacheGeneration.set(agentId, (this.#cacheGeneration.get(agentId) ?? 0) + 1)
    this.cachedQuotas.delete(agentId)
  }

  async getQuota(agentId: string, agentConfig: any = null, { force = false }: { force?: boolean } = {}) {
    // 冷却中的通道优先如实上报限流状态，不做任何探测，也不读缓存。
    if (this.isCoolingDown(agentId)) {
      const record = this.cooldowns.get(agentId)
      return {
        agent: agentId,
        status: 'rate_limited',
        coolDownSeconds: this.getCooldownSeconds(agentId),
        reason: record?.reason ?? 'Upstream rate limit',
        allowance: null,
      }
    }

    if (!force) {
      const cached = this.cachedQuotas.get(agentId)
      if (cached && Date.now() - cached.at < (cached.ttl ?? this.cacheTtlMs)) {
        return cached.quota
      }
    }

    // 只有调用方传入本节点的 Agent 配置才探测，按插件名分发，不从 agentId 推断；
    // 远端 Agent 由所属节点探测并上报。
    const generation = this.#cacheGeneration.get(agentId)
    let quota: any
    // 仅「探测实际执行了并失败」按短 TTL 缓存：unsupported 与「本地无探测通道」
    // 的结构性 unknown 是静态事实，仍按 cacheTtlMs 缓存。
    let probeFailed = false
    // 宿主缓存过新鲜期但仍可解析（如 T3 额度缓存超过 15 分钟未刷新）：沿用缓存值并标为旧数据，不写入 lastGood。
    let probeStale = false
    const plugin = agentConfig?.plugin
    const row = plugin ? this.quotaRows[plugin] : undefined
    const probe = plugin ? this.probes[plugin] : undefined
    if (typeof probe === 'function') {
      const result = await probe(agentId, agentConfig, this.options)
      quota = this.quotaFromProbe(agentId, result?.ok ? result.allowance : null, result?.ok === false ? result.reason : '本地无探测通道')
      if (result?.ok === false && result.unsupported) quota.status = 'unsupported'
      probeFailed = result?.ok === false && !result.unsupported
      if (result?.ok === true && result.stale === true) {
        probeStale = true
        quota = { ...quota, stale: true, reason: result.reason ?? '宿主额度缓存未刷新，显示上次有效值' }
      }
    } else if (row?.support === 'unsupported') {
      // 无额度概念的宿主：如实上报 unsupported，不伪造额度，
      // 也不与「理论可探但未接入探测」的 unknown 混同。
      quota = {
        agent: agentId,
        status: 'unsupported',
        allowance: null,
        reason: row.reason ?? '该宿主无额度概念',
        updatedAt: Date.now(),
      }
    } else {
      quota = {
        agent: agentId,
        status: 'unknown',
        allowance: null,
        reason: '本地无探测通道',
        updatedAt: Date.now(),
      }
    }

    if (generation !== this.#cacheGeneration.get(agentId)) return quota

    if (quota.status === 'healthy' && quota.allowance && !probeStale) this.lastGood.set(agentId, quota)
    else if (probeFailed) {
      // 探测失败时沿用最近一次成功的额度（不超过 STALE_QUOTA_MAX_AGE_MS），标为旧数据并附本次失败原因；
      // 已过重置时间的窗口由使用方忽略。仍按短 TTL 缓存，尽早重探。
      const good = this.lastGood.get(agentId)
      if (good && Date.now() - good.updatedAt <= STALE_QUOTA_MAX_AGE_MS)
        quota = { ...good, stale: true, reason: `沿用上次探测结果（本次失败：${quota.reason}）` }
    }

    // unknown / unsupported 也照常进缓存，避免在同一 TTL 内反复触发探测；
    // 探测失败结果只按短 TTL 缓存（min(failureCacheTtlMs, cacheTtlMs)），失败可自愈时尽早重探；
    // 宿主缓存的旧值同样按短 TTL 缓存，宿主刷新后尽快恢复正常值。
    this.cachedQuotas.set(agentId, {
      quota,
      at: Date.now(),
      ttl: probeFailed || probeStale ? Math.min(this.failureCacheTtlMs, this.cacheTtlMs) : this.cacheTtlMs,
    })
    return quota
  }

  async allQuotas(agentIds: string[], agentConfigs: Record<string, any>, opts: { force?: boolean } = {}) {
    const entries = await Promise.all(agentIds.map(async (id) => [id, await this.getQuota(id, agentConfigs[id], opts)]))
    return Object.fromEntries(entries)
  }
}
