import { isAbsolute } from 'node:path'
import type { EnvironmentAuthorization, QuotaRefreshContext } from '@agent-mesh/contracts/planes'
import { ensure, object } from '@agent-mesh/kernel/errors'
import { cachedUsageCheckedAt } from './models.ts'
import { refreshUsage, UsageRefreshError, waitForUsageCaches } from './usage-refresh.ts'
import { defaultT3Command, issueUsageToken, readUsageToken, USAGE_RENEW_WINDOW_MS, type UsageToken } from './usage-token.ts'

const MINUTE = 60_000
const ON_DEMAND_INTERVAL = 5 * MINUTE
const CACHE_FRESH_WINDOW = 5 * MINUTE
const CACHE_MISS_LIMIT = 2
const CACHE_FAILURE = new UsageRefreshError('cache').message
const AUTH_BACKOFF = 30 * MINUTE
const RENEW_INTERVAL = 6 * 60 * MINUTE
const HOSTS = new Set(['claude-code', 'antigravity', 'codex'])

export function usageRefreshConfig(value: unknown) {
  const config = value === undefined ? {} : value
  ensure(object(config) && Object.keys(config).every((key) => ['enabled', 'intervalMinutes', 'command'].includes(key)), 'Invalid t3UsageRefresh configuration')
  const fields = config as Record<string, unknown>
  const { enabled = true, intervalMinutes = 10, command = defaultT3Command() } = fields
  ensure(typeof enabled === 'boolean', 't3UsageRefresh.enabled must be boolean')
  ensure(
    typeof intervalMinutes === 'number' && Number.isInteger(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 1440,
    't3UsageRefresh.intervalMinutes must be an integer from 1 to 1440',
  )
  ensure(typeof command === 'string' && isAbsolute(command) && !command.includes('\0'), 't3UsageRefresh.command must be an absolute executable path')
  return { enabled: enabled as boolean, intervalMinutes: intervalMinutes as number, command: command as string }
}

type ScheduleDependencies = {
  now?: () => number
  random?: () => number
  setTimer?: (run: () => void, delay: number) => () => void
  refresh?: typeof refreshUsage
  waitForCaches?: typeof waitForUsageCaches
  renew?: typeof issueUsageToken
  log?: (line: string) => void
}
type Attempt = { at: number; message: string; token: string }

export function createUsageSchedule(ctx: QuotaRefreshContext, deps: ScheduleDependencies = {}) {
  const config = usageRefreshConfig(ctx.config.t3UsageRefresh)
  const targets = new Map(
    Object.entries(ctx.agents).filter(([, agent]) => agent.plugin === 't3' && HOSTS.has(agent.host) && typeof agent.t3InstanceId === 'string'),
  )
  if (!config.enabled || !targets.size) return

  const now = deps.now ?? Date.now
  const random = deps.random ?? Math.random
  const refresh = deps.refresh ?? refreshUsage
  const waitForCaches = deps.waitForCaches ?? waitForUsageCaches
  const renew = deps.renew ?? issueUsageToken
  const log = deps.log ?? console.info
  const setTimer =
    deps.setTimer ??
    ((run, delay) => {
      const timer = setTimeout(run, delay).unref()
      return () => clearTimeout(timer)
    })

  const lastByInstance = new Map<string, number>()
  const cacheMisses = new Map<string, number>()
  let failure: Attempt | undefined
  let nextRenewAt = -Infinity
  let authFailure: Attempt | undefined
  let flight: Promise<void> | undefined
  let cancelTimer: (() => void) | undefined
  const tokenOptions = { stateDir: ctx.stateDir, command: config.command, signal: ctx.signal }
  const report = (message: string) => ctx.diagnose(`${ctx.node} ${message}`)

  async function run(grant: UsageToken, instanceId?: string) {
    const startedAt = now()
    const scope = instanceId ?? '全量'
    let result = '成功'
    try {
      if (grant.expiresAt - now() < USAGE_RENEW_WINDOW_MS && now() >= nextRenewAt) {
        nextRenewAt = now() + RENEW_INTERVAL
        try {
          const updated = await renew({ ...tokenOptions, renew: true })
          const current = updated?.grant ?? readUsageToken(ctx.stateDir)
          if (!current) return
          grant = current
          if (updated && !updated.oldRevoked) report('T3 额度凭证已续签，旧会话撤销失败')
        } catch {
          if (!ctx.signal.aborted) report('T3 额度凭证自动续签失败')
        }
      }
      if (ctx.signal.aborted) return
      if (grant.expiresAt <= now() || (authFailure?.token === grant.token && now() < authFailure.at + AUTH_BACKOFF)) return

      const selected = instanceId === undefined ? targets : new Map([...targets].filter(([, agent]) => agent.t3InstanceId === instanceId))
      const before = new Map(
        await Promise.all(
          [...selected].map(async ([ref, agent]) => {
            const observed = await cachedUsageCheckedAt(agent)
            return [ref, Number.isFinite(observed) ? observed : -Infinity] as const
          }),
        ),
      )
      if (ctx.signal.aborted) return
      const refreshStartedAt = now()
      for (const agent of selected.values()) lastByInstance.set(agent.t3InstanceId, refreshStartedAt)
      try {
        await refresh({ token: grant.token, instanceId, signal: ctx.signal })
        const advanced = new Set(await waitForCaches(selected, before, ctx.signal))
        for (const ref of advanced) ctx.invalidate(ref)
        ctx.signal.throwIfAborted()
        for (const [ref, agent] of selected) {
          const id = agent.t3InstanceId
          if (advanced.has(ref) || (before.get(ref) ?? -Infinity) >= refreshStartedAt - CACHE_FRESH_WINDOW) {
            cacheMisses.delete(id)
            continue
          }
          const misses = (cacheMisses.get(id) ?? 0) + 1
          cacheMisses.set(id, Math.min(misses, CACHE_MISS_LIMIT))
          if (misses >= CACHE_MISS_LIMIT) result = CACHE_FAILURE
          if (misses === CACHE_MISS_LIMIT) report(`${id} ${CACHE_FAILURE}`)
        }
        if (failure?.token === grant.token) failure = undefined
        if (authFailure?.token === grant.token) authFailure = undefined
      } catch (error) {
        if (ctx.signal.aborted) {
          result = '已停止'
        } else {
          const safe = error instanceof UsageRefreshError ? error : new UsageRefreshError('transport')
          result = safe.message
          const previous = failure
          failure = { at: now(), message: result, token: grant.token }
          if (safe.kind === 'credential') authFailure = failure
          if (previous?.message !== result || previous?.token !== grant.token || (safe.kind === 'credential' && failure.at - previous.at >= AUTH_BACKOFF))
            report(`${scope} ${result}`)
        }
      } finally {
        log(`[${ctx.node}] T3 额度刷新 ${scope} ${result} ${now() - startedAt}ms`)
      }
    } catch {
      if (!ctx.signal.aborted) report('T3 额度刷新状态读取失败')
    }
  }

  function tryRefresh(instanceId?: string) {
    if (flight || ctx.signal.aborted) return
    if (instanceId !== undefined && now() - (lastByInstance.get(instanceId) ?? -Infinity) < ON_DEMAND_INTERVAL) return
    let grant: UsageToken | undefined
    try {
      grant = readUsageToken(ctx.stateDir)
    } catch {
      return
    }
    if (!grant) return
    const canRenew = grant.expiresAt - now() < USAGE_RENEW_WINDOW_MS && now() >= nextRenewAt
    if (!canRenew && (grant.expiresAt <= now() || (authFailure?.token === grant.token && now() < authFailure.at + AUTH_BACKOFF))) return
    flight = run(grant, instanceId).finally(() => {
      flight = undefined
    })
  }

  function schedule(intervalMs: number) {
    cancelTimer = setTimer(
      () => {
        schedule(config.intervalMinutes * MINUTE)
        tryRefresh()
      },
      intervalMs + Math.floor(random() * (MINUTE + 1)),
    )
  }

  return {
    start() {
      if (!cancelTimer && !ctx.signal.aborted) schedule(MINUTE)
    },
    stale(ref: string) {
      const target = targets.get(ref)
      if (cancelTimer && target) tryRefresh(target.t3InstanceId)
    },
    async close() {
      cancelTimer?.()
      cancelTimer = undefined
      await flight
    },
    authorizations(): EnvironmentAuthorization[] {
      const base = { id: 't3-usage-refresh', name: 'T3 额度刷新凭证' }
      try {
        const grant = readUsageToken(ctx.stateDir)
        if (!grant) return [{ ...base, status: 'missing', expiresAt: null, message: '本节点未配置 T3 额度刷新凭证' }]
        const status = grant.expiresAt <= now() ? 'expired' : 'ok'
        const items: EnvironmentAuthorization[] = [{ ...base, status, expiresAt: new Date(grant.expiresAt).toISOString() }]
        let message = failure?.token === grant.token ? failure.message : undefined
        if (!message && [...cacheMisses.values()].some((misses) => misses >= CACHE_MISS_LIMIT)) message = CACHE_FAILURE
        if (message)
          items.push({
            id: 't3-usage-refresh-failure',
            name: 'T3 额度刷新失败',
            status: 'invalid',
            expiresAt: null,
            message,
          })
        return items
      } catch {
        return [{ ...base, status: 'invalid', expiresAt: null }]
      }
    },
  }
}
