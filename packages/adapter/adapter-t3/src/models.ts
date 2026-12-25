import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentConfig } from '@agent-mesh/adapter-kit'
import type { QuotaProbeFn } from '@agent-mesh/contracts/planes'
import { object } from '@agent-mesh/kernel/errors'

// 模型目录很少变，T3 也只在启动实例或用到它时刷新，一天内都算新鲜。
const CATALOG_FRESH_MS = 24 * 60 * 60_000
const QUOTA_FRESH_MS = 15 * 60_000
// T3 有时超过 15 分钟才刷新一次额度缓存：超过 QUOTA_FRESH_MS 但不超过此时长，仍按缓存解析窗口并标为旧值
//（上层短缓存、控制台显示「上次有效值」）；再久就当作没有当前有效的额度。
const QUOTA_CACHE_STALE_MAX_AGE_MS = 6 * 60 * 60_000
const CLOCK_SKEW_MS = 60_000
const CODEX_QUOTA_CATEGORY = 'ChatGPT'
const AGY_GEMINI_QUOTA_CATEGORY = 'Gemini'
const AGY_THIRD_PARTY_QUOTA_CATEGORY = 'Claude·GPT'
const providers: Record<string, { driver: string; effort: string }> = {
  'claude-code': { driver: 'claudeAgent', effort: 'effort' },
  antigravity: { driver: 'antigravity', effort: 'thought_level' },
  codex: { driver: 'codex', effort: 'reasoningEffort' },
  dsh: { driver: 'acpRegistry', effort: 'reasoning_effort' },
  acp: { driver: 'acpRegistry', effort: 'thought_level' },
}
const provider = (agent: AgentConfig) => (Object.hasOwn(providers, agent.host) ? providers[agent.host] : undefined)
export const effortKey = (agent: AgentConfig) => provider(agent)?.effort

export function timestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN
}

async function readCache(agent: AgentConfig): Promise<unknown> {
  const id = agent.t3InstanceId
  if (typeof id !== 'string' || !/^[\w-][\w.:-]*$/.test(id)) throw new Error('Invalid host instance')
  try {
    return JSON.parse(await readFile(join(agent.t3CachesDir ?? join(homedir(), '.t3', 'caches'), `${id}.json`), 'utf8'))
  } catch {
    throw new Error('Host cache could not be read')
  }
}

async function cache(agent: AgentConfig, now: number) {
  const data = await readCache(agent)
  const id = agent.t3InstanceId
  const expected = provider(agent)
  // acpRegistry 实例经 T3 缓存无法区分登录态：实例 ready 即接受 auth unknown。
  const readyWithUnknownAuth = expected?.driver === 'acpRegistry'
  if (
    !expected ||
    !object(data) ||
    data.instanceId !== id ||
    data.driver !== expected.driver ||
    data.enabled !== true ||
    data.installed !== true ||
    !object(data.auth) ||
    (data.auth.status !== 'authenticated' && !(readyWithUnknownAuth && data.status === 'ready' && data.auth.status === 'unknown')) ||
    !(timestamp(data.checkedAt) <= now + CLOCK_SKEW_MS)
  )
    throw new Error('Host cache identity, login or timestamp is unavailable')
  return data
}

export async function cachedUsageCheckedAt(agent: AgentConfig) {
  try {
    const data = await readCache(agent)
    if (object(data) && data.instanceId === agent.t3InstanceId && object(data.usageLimits)) return timestamp(data.usageLimits.checkedAt)
  } catch {
    // A missing or unwritten cache has no baseline timestamp.
  }
  return NaN
}

export async function models(agent: AgentConfig, now = Date.now()) {
  const data = await cache(agent, now)
  if (!Array.isArray(data.models) || (data.modelsIncomplete !== undefined && typeof data.modelsIncomplete !== 'boolean'))
    throw new Error('Host model catalog format changed')
  const ids = new Set<string>()
  const entries = data.models.map((row) => {
    if (!object(row) || typeof row.slug !== 'string' || !row.slug.trim() || row.slug.length > 256 || ids.has(row.slug))
      throw new Error('Host model catalog contains an invalid model')
    ids.add(row.slug)
    const descriptors = object(row.capabilities) && row.capabilities.optionDescriptors
    const effort = Array.isArray(descriptors)
      ? descriptors.find((value) => object(value) && value.type === 'select' && value.id === effortKey(agent))
      : undefined
    // `_t3/` 前缀是 T3 内部的占位值（如未选择的档位 `_t3/empty`），不是可选项。
    const levels = Array.isArray(effort?.options)
      ? [
          ...new Set<string>(
            effort.options.flatMap((option: unknown) =>
              object(option) && typeof option.id === 'string' && option.id.trim() && option.id.length <= 64 && !option.id.startsWith('_t3/') ? [option.id] : [],
            ),
          ),
        ]
      : []
    return {
      id: row.slug,
      ...(typeof row.name === 'string' && row.name.trim() ? { name: row.name } : {}),
      default: row.isDefault === true,
      ...(levels.length ? { efforts: levels.map((id) => ({ id })) } : {}),
      ...(levels.includes(effort?.currentValue) ? { defaultEffort: effort.currentValue as string } : {}),
    }
  })
  return {
    models: entries,
    modelsIncomplete: data.modelsIncomplete === true,
    catalog: {
      ...(typeof data.modelsIncomplete === 'boolean' ? { complete: !data.modelsIncomplete } : {}),
      checkedAt: data.checkedAt as string,
      expiresAt: new Date(timestamp(data.checkedAt) + CATALOG_FRESH_MS).toISOString(),
    },
    source: 'host-cache',
    sourceCheckedAt: data.checkedAt as string,
    stale: now - timestamp(data.checkedAt) > CATALOG_FRESH_MS,
  }
}

// 订阅窗口：缓存窗口 ID → Mesh 窗口；带 category 的按模型归类（见 modelQuotaScope）。
const SUBSCRIPTION_WINDOWS: Record<string, { id: string; window: '5h' | 'weekly'; category?: string; checkDuration?: boolean }[]> = {
  'claude-code': [
    { id: 'five_hour', window: '5h' },
    { id: 'seven_day', window: 'weekly' },
  ],
  codex: [
    { id: 'primary', window: '5h', category: CODEX_QUOTA_CATEGORY, checkDuration: true },
    { id: 'secondary', window: 'weekly', category: CODEX_QUOTA_CATEGORY, checkDuration: true },
  ],
  antigravity: [
    { id: 'gemini-5h', window: '5h', category: AGY_GEMINI_QUOTA_CATEGORY, checkDuration: true },
    { id: 'gemini-weekly', window: 'weekly', category: AGY_GEMINI_QUOTA_CATEGORY, checkDuration: true },
    { id: '3p-5h', window: '5h', category: AGY_THIRD_PARTY_QUOTA_CATEGORY, checkDuration: true },
    { id: '3p-weekly', window: 'weekly', category: AGY_THIRD_PARTY_QUOTA_CATEGORY, checkDuration: true },
  ],
}

/** 模型扣哪类订阅额度：Codex 全部模型共用一类，AGY 的 Gemini 与 Claude/GPT 各自独立，其余宿主不分模型。 */
export function quotaCategories(host: string | undefined, model: string): string[] | null {
  if (host === 'codex') return [CODEX_QUOTA_CATEGORY]
  if (host !== 'antigravity') return null
  if (/^gemini-/i.test(model)) return [AGY_GEMINI_QUOTA_CATEGORY]
  if (/^(claude|gpt)-/i.test(model)) return [AGY_THIRD_PARTY_QUOTA_CATEGORY]
  return null
}

export const probeQuota: QuotaProbeFn = async (id, agent, options) => {
  const host = typeof agent.host === 'string' ? agent.host : ''
  // DSH 的模型额度属于背后的模型服务，宿主侧没有可探测的额度面：不读缓存、不探测，如实报「不支持」。
  if (host === 'dsh') return { ok: false, unsupported: true, reason: 'DSH 的额度属于背后的模型服务，宿主本身没有额度' }
  const specs = Object.hasOwn(SUBSCRIPTION_WINDOWS, host) ? SUBSCRIPTION_WINDOWS[host] : undefined
  if (!specs) return { ok: false, unsupported: true, reason: '宿主未提供订阅额度' }
  const now = Date.now()
  try {
    const data = await cache(agent, now)
    const limits = data.usageLimits
    const checkedAt = object(limits) ? timestamp(limits.checkedAt) : NaN
    if (checkedAt < now - QUOTA_FRESH_MS && typeof options?.onStale === 'function') options.onStale(id)
    if (!object(limits) || !Array.isArray(limits.windows) || !(checkedAt >= now - QUOTA_CACHE_STALE_MAX_AGE_MS && checkedAt <= now + CLOCK_SKEW_MS))
      throw new Error()
    const windows = specs.flatMap((spec) => {
      const matches = Array.isArray(limits.windows) ? limits.windows.filter((row) => object(row) && row.id === spec.id) : []
      const row = matches[0]
      const hours = spec.window === '5h' ? 5 : 168
      if (
        matches.length !== 1 ||
        typeof row.usedPercent !== 'number' ||
        !(row.usedPercent >= 0 && row.usedPercent <= 100) ||
        (spec.checkDuration && row.windowDurationMins !== hours * 60)
      )
        return []
      // 未用过的窗口宿主不给重置时间：只在用量为 0 时接受缺省。
      const resetAt = row.resetsAt === undefined && row.usedPercent === 0 ? undefined : timestamp(row.resetsAt)
      if (resetAt !== undefined && !(resetAt > Math.max(checkedAt, now) && resetAt <= checkedAt + hours * 3600_000 + CLOCK_SKEW_MS)) return []
      return [
        {
          ...(spec.category ? { category: spec.category } : {}),
          // AGY 报小数百分比；向下取整，与其他宿主的整数口径一致，用过一点就不显示 100%。
          window: spec.window,
          remainingPercent: Math.floor(100 - row.usedPercent),
          ...(resetAt === undefined ? {} : { resetAt }),
        },
      ]
    })
    if (!windows.length) return { ok: false, reason: '宿主缓存没有当前有效的订阅额度' }
    // 缓存超过 15 分钟未刷新：窗口照常解析（已过重置时间的已丢弃），带 stale 交给上层沿用并尽早重探。
    const idleMinutes = Math.floor((now - checkedAt) / 60_000)
    return {
      ok: true,
      allowance: { type: 'subscription', windows, parsedAt: checkedAt },
      ...(now - checkedAt > QUOTA_FRESH_MS ? { stale: true, reason: `T3 额度缓存 ${idleMinutes} 分钟未刷新，显示上次有效值` } : {}),
    }
  } catch {
    // The cache contains other provider fields. Report only a fixed diagnostic.
  }
  return { ok: false, reason: '宿主缓存没有当前有效的订阅额度' }
}
