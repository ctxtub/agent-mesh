/** 宿主提供给模型目录、技能和 MCP 分发的端口形状。实现由各适配器包在清单里声明。 */

/** Agent 级目录状态。缺少 complete 时，宿主未声明目录是否完整。 */
export interface ModelCatalogStatus {
  complete?: boolean
  checkedAt?: string
  expiresAt?: string
  stale?: boolean
}

/** 控制台观察用的宿主模型目录。 */
export interface ModelCatalogSource {
  models(): Promise<{
    models: {
      id: string
      name?: string
      default?: boolean
      efforts?: { id: string }[]
      defaultEffort?: string
    }[]
    catalog?: ModelCatalogStatus
  }>
}

/**
 * 宿主额度只读探测的统一返回形状：成功带 allowance，失败附可区分 reason（如实上报，不伪造）。
 * 成功结果可带 `stale`：宿主侧缓存已过新鲜期但仍可解析（附 reason 说明），由额度管理器沿用并尽早重探。
 */
export type QuotaProbeOutcome = { ok: true; allowance: unknown; stale?: boolean; reason?: string } | { ok: false; unsupported?: boolean; reason: string }

export interface EnvironmentAuthorization {
  id: string
  name: string
  status: 'ok' | 'missing' | 'expired' | 'invalid'
  expiresAt: string | null
  message?: string
}

/** Background work owned by the plugin and scoped to the local quota probe. */
export interface QuotaRefreshContext {
  stateDir: string
  node: string
  config: Record<string, unknown>
  agents: Record<string, Record<string, any>>
  signal: AbortSignal
  invalidate(ref: string): void
  diagnose(message: string): void
}

export interface LocalQuotaRefresh {
  start(): void
  stale(ref: string): void
  close(): Promise<void>
  authorizations(): EnvironmentAuthorization[]
}

/** 插件额度探测端口；配置与选项由插件解释。 */
export type QuotaProbeFn = (agentRef: string, agentConfig: Record<string, unknown>, options?: Record<string, unknown>) => Promise<QuotaProbeOutcome>

/** 插件名 → 探测函数。 */
export type QuotaProbe = Record<string, QuotaProbeFn>

/** 宿主清单的额度声明。 */
export interface QuotaProbeRow {
  support?: 'probeable' | 'unsupported'
  reason?: string
  probe?: QuotaProbeFn
}
