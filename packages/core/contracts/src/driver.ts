/** 驱动契约 mesh.driver/2：能力声明、方法的形状和校验。不管生命周期，也不认识任何具体宿主。 */

import { modelSelection } from '@agent-mesh/kernel/a2a'
import { ensure, object } from '@agent-mesh/kernel/errors'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

type DispatchJson = null | boolean | number | string | DispatchJson[] | { [key: string]: DispatchJson }
type DispatchReference = { [key: string]: DispatchJson }

export interface DispatchPreparation {
  kind: 'start' | 'resume'
  credentialGeneration: string
  reference?: DispatchReference
}

export interface DispatchOperation extends DispatchPreparation {
  requestKey: string
  runtimeSessionId?: string
  model?: { id: string; provider?: string; effort?: string }
}

/** Adapter-verified, non-secret references. Only the adapter interprets reference. */
export interface DispatchReceipt {
  runtimeSessionId: string
  runtimeTurnId?: string
  reference?: DispatchReference
}

export interface DriverSteerRequest {
  taskId: string
  executionId: string
  epoch: number
  binding: Readonly<Record<string, unknown>>
  receipt: DispatchReceipt
  text: string
  requestKey: string
  signal: AbortSignal
}

export interface DriverSteerResult {
  delivery: 'steered' | 'restarted'
  receipt?: DispatchReceipt
}

export interface CancelIntent {
  requestedAt: number
}

export interface ReconcileRequest {
  taskId: string
  executionId: string
  bindingId: string
  epoch: number
  operation: DispatchOperation
  text: string
  receipt?: DispatchReceipt
  cancelIntent?: CancelIntent
  transcript?: {
    /** Current turn's durable snapshots. Read on demand, after outcome verification. */
    read(): readonly unknown[]
    /** Monotonic deadline shared by observation and optional process collection. */
    deadline: number
    continuation?: unknown
  }
  signal: AbortSignal
}

export interface ReconciledResult {
  state: 'completed' | 'failed' | 'canceled'
  /** 宿主产出的正文，失败时可为空。 */
  text: string
  reason?: string
  /** 宿主对失败的原话，驱动不解析内容。 */
  hostError?: string
  cleanupErrors?: string[]
  /** A successful result owns the final transcript block. Missing id uses the engine id. */
  transcriptFinal?: { id?: string }
}

export interface ReconcileTranscriptBatch {
  events: readonly unknown[]
  /** In-memory hint for the next probe. Durable transcript rows remain authoritative. */
  continuation?: unknown
}

export type ReconcileObservation =
  | { state: 'active'; receipt: DispatchReceipt; transcript?: ReconcileTranscriptBatch }
  | { state: 'settled'; receipt: DispatchReceipt; result: ReconciledResult; transcript?: ReconcileTranscriptBatch }
  | { state: 'notAccepted'; evidence: string }
  | { state: 'unknown'; reason: string }

export type Reconcile = (request: ReconcileRequest) => Promise<ReconcileObservation>

const Fn = Type.Function([], Type.Unknown())

/** describe() 能力面形状：协议版本、kind、输入输出形态与能力位。 */
const DriverCapabilitiesSchema = Type.Object({
  apiVersion: Type.Literal('mesh.driver/2'),
  kind: Type.String({ minLength: 1, maxLength: 64 }),
  inputModes: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  outputModes: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  resume: Type.Boolean(),
  input: Type.Boolean(),
  steer: Type.Optional(Type.Boolean({ default: false })),
  cancel: Type.Boolean(),
  models: Type.Boolean(),
  modelSelection: Type.Boolean(),
  effortSelection: Type.Boolean({ default: false }),
  transcript: Type.Optional(Type.Boolean()),
})
export type DriverCapabilities = Static<typeof DriverCapabilitiesSchema>

/** 目前只收发纯文本。 */
const TextOnlyModes = Type.Tuple([Type.Literal('text/plain')])

/** 受检驱动对象：成员全部按 unknown 处理，由契约校验逐段断言。 */
interface DriverObject {
  describe?: unknown
  online?: unknown
  models?: unknown
  bind?: unknown
  [key: string]: unknown
}

/** Adapter support, not host readiness or permission to execute. */
export function driverCapabilities(driver: unknown): DriverCapabilities {
  const d = driver as DriverObject
  ensure(Value.Check(Fn, d?.describe), 'Driver requires describe()', -32006)
  const c = (d.describe as () => unknown)() as Record<string, unknown>
  ensure(object(c) && c.apiVersion === 'mesh.driver/2', 'Unsupported Driver contract', -32006)
  ensure(Value.Check(DriverCapabilitiesSchema.properties.kind, c.kind), 'Driver kind: invalid string')
  for (const key of ['inputModes', 'outputModes'] as const)
    ensure(Value.Check(DriverCapabilitiesSchema.properties[key], c[key]), `Invalid Driver ${key}`, -32006)
  for (const key of ['resume', 'input', 'cancel', 'models', 'modelSelection'] as const)
    ensure(Value.Check(DriverCapabilitiesSchema.properties[key], c[key]), `Invalid Driver ${key}`, -32006)
  const effortSelection = c.effortSelection === undefined ? false : c.effortSelection
  ensure(Value.Check(DriverCapabilitiesSchema.properties.effortSelection, effortSelection), 'Invalid Driver effortSelection', -32006)
  // Transcript capability is optional: drivers emit events with standard display; internal frames explicitly omit display.
  if (c.transcript !== undefined) ensure(Value.Check(Type.Boolean(), c.transcript), 'Invalid Driver transcript', -32006)
  ensure(c.models === (typeof d.models === 'function'), 'Driver models capability/method mismatch', -32006)
  const steer = c.steer === undefined ? false : c.steer
  ensure(Value.Check(Type.Boolean(), steer), 'Invalid Driver steer', -32006)
  return { ...c, effortSelection, steer } as DriverCapabilities
}

/** 可选方法：声明了就必须是函数。 */
const OPTIONAL_METHODS = ['bind', 'reconcile', 'requestInput'] as const

/** 装配时的完整校验；不合约定就抛错，守护拒绝启动。 */
export function validateDriver(driver: unknown): DriverCapabilities {
  const d = driver as DriverObject
  const c = driverCapabilities(d)
  for (const method of ['run', 'health', 'close']) ensure(Value.Check(Fn, d[method]), `Driver requires ${method}()`, -32006)
  for (const method of OPTIONAL_METHODS) if (d[method] !== undefined) ensure(Value.Check(Fn, d[method]), `Driver requires ${method}()`, -32006)
  if (c.steer) ensure(typeof d.steer === 'function', 'Driver requires steer()', -32006)
  ensure(typeof d.online === 'boolean', 'Driver requires online', -32006)
  for (const key of ['inputModes', 'outputModes'] as const) ensure(Value.Check(TextOnlyModes, c[key]), `Driver ${key} must be text/plain`, -32006)
  return c
}

export function requireCapability(driver: unknown, key: string): void {
  ensure((driverCapabilities(driver) as Record<string, unknown>)[key] === true, `Agent does not support ${key}`, -32004, 'UNSUPPORTED')
}

export function requestedModel(driver: unknown, value: unknown, policy: { modelProvider?: 'forbidden' } = {}) {
  const selected = modelSelection(value)
  if (selected) {
    const capabilities = driverCapabilities(driver)
    if (selected.effort !== undefined) ensure(capabilities.effortSelection, 'This runtime does not accept model.effort', -32004, 'UNSUPPORTED')
    ensure(capabilities.modelSelection, 'Agent does not support modelSelection', -32004, 'UNSUPPORTED')
    if (policy.modelProvider === 'forbidden') ensure(!selected.provider, 'This runtime model does not accept provider')
  }
  return selected
}
