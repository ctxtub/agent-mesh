/** scheduler 段（本机决策端点与冷却）和主节点公共调度策略的校验。 */

import { boundedString, type ConfigSection, type Loose, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { ensure, integer, object } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

// 调度策略各字段的长度与数量上限：策略文本会整体进入决策请求，上限保证单次请求体可控。
const SCHEDULER_LIMITS = {
  rules: 50,
  rule: 500,
  preference: 2000,
  entryText: 1000,
  nodes: 64,
  agents: 256,
  models: 256,
  creditLimits: 8,
  exclude: 256,
  excludeEntry: 192,
  key: 128,
} as const

const CREDIT_LIMITS = Type.Array(
  Type.Object({ below: Type.Number({ exclusiveMinimum: 0 }), models: Type.Array(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
  { maxItems: SCHEDULER_LIMITS.creditLimits },
)

/** 调度策略条目（info/preference 自由文本，未知键原样保留）。 */
export interface SchedulerPolicyEntry {
  info?: string
  preference?: string
  [key: string]: unknown
}

/** 积分余额低于 below 时，自动分派只用 models 里的模型；models 为空表示不再派给它。 */
export interface CreditLimit {
  below: number
  models: string[]
}

export type SchedulerAgentPolicyEntry = SchedulerPolicyEntry & { autoEffort?: boolean; autoModels?: string[]; creditLimits?: CreditLimit[] }

/** 归一化后的公共调度策略：六字段恒在（缺省统一 []/''/{}）。 */
export interface NormalizedSchedulerPolicy {
  rules: string[]
  preference: string
  nodes: Record<string, SchedulerPolicyEntry>
  agents: Record<string, SchedulerAgentPolicyEntry>
  models: Record<string, SchedulerPolicyEntry>
  exclude: string[]
}

/**
 * 公共调度策略的校验与归一化：主节点写入、从节点收到主节点的策略都经过这里。
 * 只接受六个策略字段，报错里的字段名以 label 开头。
 */
export function validateSchedulerPolicy(input: unknown, label = 'policy'): NormalizedSchedulerPolicy {
  ensure(object(input), `${label} must be an object`)
  const L = SCHEDULER_LIMITS
  const policyKeys = ['rules', 'preference', 'nodes', 'agents', 'models', 'exclude'] as const
  for (const key of Object.keys(input as object)) ensure(policyKeys.includes(key as (typeof policyKeys)[number]), `${label}.${key} is not supported`)
  const s = input as Loose
  const policy: NormalizedSchedulerPolicy = { rules: [], preference: '', nodes: {}, agents: {}, models: {}, exclude: [] }
  if (s.rules !== undefined) {
    ensure(
      Value.Check(Type.Array(boundedString(L.rule), { maxItems: L.rules }), s.rules),
      `${label}.rules must be an array of at most ${L.rules} strings of 1..${L.rule} characters`,
    )
    policy.rules = s.rules as string[]
  }
  if (s.preference !== undefined) {
    ensure(Value.Check(Type.String({ maxLength: L.preference }), s.preference), `${label}.preference must be a string of at most ${L.preference} characters`)
    policy.preference = s.preference as string
  }
  const layer = (name: 'nodes' | 'agents' | 'models', max: number, keyOk: (key: string) => boolean, keyHint: string) => {
    if (s[name] === undefined) return
    ensure(object(s[name]), `${label}.${name} must be an object`)
    const entries = Object.entries(s[name] as Record<string, unknown>)
    ensure(entries.length <= max, `${label}.${name} allows at most ${max} entries`)
    for (const [key, entry] of entries) {
      ensure(key.length <= L.key && keyOk(key), `${label}.${name} key "${key}" must be ${keyHint}`)
      ensure(object(entry), `${label}.${name}["${key}"] must be an object`)
      if (name === 'agents' && (entry as Loose).autoEffort !== undefined)
        ensure(typeof (entry as Loose).autoEffort === 'boolean', `${label}.agents["${key}"].autoEffort must be a boolean`)
      if (name === 'agents' && (entry as Loose).autoModels !== undefined)
        ensure(Value.Check(Type.Array(Type.String()), (entry as Loose).autoModels), `${label}.agents["${key}"].autoModels must be an array of strings`)
      if (name === 'agents' && (entry as Loose).creditLimits !== undefined)
        ensure(
          Value.Check(CREDIT_LIMITS, (entry as Loose).creditLimits),
          `${label}.agents["${key}"].creditLimits must be an array of at most ${L.creditLimits} {below: positive number, models: string[]}`,
        )
      for (const field of ['info', 'preference'] as const)
        if ((entry as Loose)[field] !== undefined)
          ensure(
            Value.Check(boundedString(L.entryText), (entry as Loose)[field]),
            `${label}.${name}["${key}"].${field} must be a string of 1..${L.entryText} characters`,
          )
    }
    policy[name] = s[name] as Record<string, SchedulerPolicyEntry>
  }
  layer('nodes', L.nodes, (k) => !k.includes('/'), 'a node alias without "/"')
  layer('agents', L.agents, (k) => /^[^/]+\/[^/]+$/.test(k), '<node>/<agent> or */<agent> (shared by all nodes)')
  layer('models', L.models, (k) => k.length > 0, 'a non-empty modelKey prefix')
  if (s.exclude !== undefined) {
    ensure(
      Value.Check(Type.Array(boundedString(L.excludeEntry), { maxItems: L.exclude }), s.exclude),
      `${label}.exclude must be an array of at most ${L.exclude} strings`,
    )
    for (const entry of s.exclude as string[])
      ensure(/^[^/]+\/[^/]+(\/.+)?$/.test(entry), `${label}.exclude entry "${entry}" must be <node>/<agent> or <node>/<agent>/<model>`)
    policy.exclude = s.exclude as string[]
  }
  return policy
}

export interface SchedulerConfig {
  decision?: { endpoint: string; apiKey: string; model: string; timeoutMs: number }
  cooldownSeconds: number
}
declare module '@agent-mesh/infra/config' {
  interface MeshConfig {
    scheduler?: SchedulerConfig
  }
}

/** 本机决策端点与冷却；策略本身在主节点的公共策略里。 */
export const schedulerSection: ConfigSection = {
  key: 'scheduler',
  parse: (input) => parseScheduler(objectSection(input, 'scheduler')),
  secrets: ({ decision }) => (object(decision) ? [{ field: 'decision.apiKey', value: decision.apiKey, expected: 'MESH_DECISION_KEY' }] : []),
}

function parseScheduler(s: Loose): SchedulerConfig {
  onlyKeys(s, new Set(['decision', 'cooldownSeconds']), 'scheduler')
  if (s.decision !== undefined) {
    ensure(object(s.decision), 'scheduler.decision must be an object')
    const d = s.decision as Loose
    for (const [key, max] of [
      ['endpoint', 2048],
      ['apiKey', 4096],
      ['model', 256],
    ] as const)
      if (d[key] !== undefined) ensure(Value.Check(boundedString(max), d[key]), `scheduler.decision.${key} must be a string of 1..${max}`)
    ensure(d.apiKey !== undefined, 'scheduler.decision.apiKey is required (use "env:NAME" to keep the key out of the file)')
    d.endpoint ??= 'https://openrouter.ai/api/alpha/decisions'
    d.model ??= 'typesafe/jev-1.14'
    d.timeoutMs = integer(d.timeoutMs as number | undefined, 15000, 1, 600000)
  }
  s.cooldownSeconds = integer(s.cooldownSeconds as number | undefined, 240, 1, 86400)
  return s as unknown as SchedulerConfig
}
