/** 诊断记录的唯一写入口，写入 `diagnostics` 桶，保留 30 天。只记录，不处理错误。 */
import { now, uid } from '@agent-mesh/kernel/crypto'

/** 写诊断需要的最小存储面。 */
export interface DiagnosticStore {
  closed: boolean
  put(bucket: string, key: string, value: unknown): void
}
export interface DiagnosticContext {
  store: DiagnosticStore
  /** 脱敏。 */
  safe: (value: unknown) => string
}

/** 记录一个错误。存储已关闭时丢弃：停机途中的错误没有地方可写。 */
export function diagnose(err: unknown, ctx: DiagnosticContext): void {
  if (ctx.store.closed) return
  ctx.store.put('diagnostics', uid(), { at: now(), error: ctx.safe((err as { message?: unknown } | null | undefined)?.message ?? err) })
}

/** 记录一条自定字段的诊断；字段须自行脱敏，并带 `at` 供到期清理。 */
export function writeDiagnostic(store: DiagnosticStore, record: Record<string, unknown>): void {
  store.put('diagnostics', uid(), record)
}
