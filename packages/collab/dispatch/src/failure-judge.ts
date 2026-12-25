/**
 * 失败判定：由决策模型判断原因，代码决定冷却。同一句宿主原话在不同上下文含义不同，
 * 也不按宿主写规则。映射如下，决策端点调不通时抛出原始错误，不冷却、不写判定：
 * - quota：强制刷新额度后，冷却已耗尽窗口下的所有模型到重置时间；对不上窗口就只冷却该模型
 *   到原话明确的重置时间，缺省 1 小时；
 * - host_fault：冷却整个 Agent，逐级 5/15/60 分钟；
 * - transient：冷却该模型 5 分钟（没有模型信息时冷却整个 Agent）；
 * - task、false_alarm：不冷却。
 */

import { finite } from '@agent-mesh/kernel/errors'
import { modelName } from '@agent-mesh/kernel/model-id'
import type { QuotaManager } from '@agent-mesh/models'
import { DECISION_MAX_CHOICES, type DecisionClient, type DecisionQuestion } from './decision.ts'

type Loose = Record<string, any>

export const FAILURE_CAUSES = ['quota', 'transient', 'host_fault', 'task', 'false_alarm'] as const
export type FailureCause = (typeof FAILURE_CAUSES)[number]

/** 材料里 `status.message` 原话的字数上限。 */
export const FAILURE_MESSAGE_CHARS = 3000
/** hostError 的字数上限（原话已按字节截过，这里再收一道）。 */
const FAILURE_HOST_ERROR_CHARS = 1000
/** 临时问题冷却时长。 */
export const TRANSIENT_COOLDOWN_MS = 5 * 60_000
/** 额度用尽但对不上额度窗口时，只冷却该模型的时长。 */
export const QUOTA_UNMATCHED_COOLDOWN_MS = 60 * 60_000
const MAX_HOST_RESET_MS = 7 * 24 * 60 * 60_000

const CAUSE_CRITERIA: Record<FailureCause, string> = {
  quota: '额度或订阅用量用完了，要等额度重置才能再用这个模型或宿主。',
  transient: '临时性问题：服务过载、容量不足、网络超时、会话建立超时，过几分钟大概率能恢复。',
  host_fault: '宿主程序或所在机器出了问题：进程消失、崩溃、参数或协议错误、无输出报错，换个任务也会失败。',
  task: '和任务内容本身有关：内容被拒答或判为高风险、任务要求有误、任务自己的代码或命令出错；换个任务这个宿主照常能用。',
  false_alarm:
    '任务其实已经做完了：失败前的输出里已经有完整的最终结果（结论、答案或总结报告），不论报错看起来多严重，失败都只是宿主收尾时误报。只有「正在…」「等待…」这类进度描述、没有最终结果的不算。',
}

const CAUSE_INSTRUCTIONS = '`failure` 是一次委派任务失败时宿主给出的原话。这次失败最主要的原因属于哪一类？'

/**
 * 原话过长时保留开头与结尾：报错写在开头，宿主的最终输出（判断是否其实已做完的依据）常在结尾。
 */
function headTail(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max / 3)
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - max} 字）…\n${text.slice(text.length - (max - head))}`
}

export interface FailureMaterial {
  /** `节点/Agent`。 */
  agent: string
  model: string | null
  /** status.message 原话。 */
  message: string
  hostError?: string | null
  /** 该模型对应额度窗口的当前值（文字）。 */
  quotaText?: string | null
}

/** 只识别原话中明确含日期、时间与时区的通用时间戳。重置语义由 Jev 判断。 */
function resetTimeChoices(...texts: (string | null)[]): Record<string, string> {
  const criteria: Record<string, string> = { none: '无：原话没有明确写出额度重置时间' }
  const explicitTime =
    /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(\.\d{1,3})?)?\s*(Z|(?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2})(?![\w:+.-])/gi
  for (const text of texts) {
    if (!text) continue
    for (const [original, date, hm, sec = '00', fraction = '', zone] of text.matchAll(explicitTime)) {
      const local = `${date}T${hm}:${sec}${fraction}`
      const wallTime = Date.parse(`${local}Z`)
      if (!finite(wallTime) || new Date(wallTime).toISOString().slice(0, 19) !== `${date}T${hm}:${sec}`) continue
      const offset = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zone.replace(/^(UTC|GMT)/i, ''))
      const hours = Number(offset?.[2] ?? 0)
      const minutes = Number(offset?.[3] ?? 0)
      if (hours > 23 || minutes > 59) continue
      const offsetMs = (offset?.[1] === '-' ? -1 : 1) * (hours * 60 + minutes) * 60_000
      const iso = new Date(wallTime - offsetMs).toISOString()
      criteria[iso] = original
      if (Object.keys(criteria).length >= DECISION_MAX_CHOICES) return criteria
    }
  }
  return criteria
}

/** 纯函数：构造决策请求。各题独立，重置时间仅在 cause 为 quota 且未匹配窗口时使用。 */
export function buildFailureRequest(m: FailureMaterial): { state: Loose; questions: Record<string, DecisionQuestion> } {
  const state = {
    agent: m.agent,
    model: m.model,
    failure: headTail(String(m.message ?? ''), FAILURE_MESSAGE_CHARS),
    hostError: m.hostError ? String(m.hostError).slice(0, FAILURE_HOST_ERROR_CHARS) : null,
    quota: m.quotaText ?? null,
  }
  const questions: Record<string, DecisionQuestion> = { cause: { type: 'choice', instructions: CAUSE_INSTRUCTIONS, criteria: { ...CAUSE_CRITERIA } } }
  const criteria = resetTimeChoices(state.hostError, state.failure)
  if (Object.keys(criteria).length > 1) {
    questions.resetAt = {
      type: 'choice',
      instructions:
        '如果这是额度用完，`hostError` 或 `failure` 原话是否明确指出本次额度何时重置？选对应的 UTC 时间。其他时间、推测出的时间或非额度失败都选「无」。',
      criteria,
    }
  }
  return { state, questions }
}

/** 写在失败任务行 `metadata.failureJudgement` 的判定结果。 */
export interface FailureJudgement {
  cause: FailureCause
  confidence: number
  probabilities: Record<FailureCause, number>
  model: string | null
  cooldown: { scope: 'agent' | 'model'; models?: string[]; until: number; source?: 'host_error' | 'fallback' } | null
  judgedAt: number
}

export interface FailureJudgePorts {
  client: Pick<DecisionClient, 'ask'>
  quota: QuotaManager
  /** 该 Agent 的模型目录（含 quotaScope）。 */
  modelsFor: (ref: string) => Loose[]
  /** 当前额度（缓存即可），仅用于判定材料。 */
  currentQuota?: (ref: string) => Promise<Loose | null> | Loose | null
  /** 强制刷新该 Agent 的额度并返回。 */
  refreshQuota: (ref: string) => Promise<Loose | null>
  now?: () => number
}

export interface FailureInput {
  /** 冷却表使用的 Agent 键（`节点/Agent`，本机别名）。 */
  ref: string
  model: string | null
  message: string
  hostError?: string | null
}

const windowsOf = (quota: Loose | null | undefined): Loose[] => (Array.isArray(quota?.allowance?.windows) ? quota.allowance.windows : [])
const categoriesOf = (model: Loose | undefined): string[] | null => (Array.isArray(model?.quotaScope?.categories) ? model.quotaScope.categories : null)
const windowName = (w: Loose): string => [w.category, w.window].filter(Boolean).join(' ').trim() || '额度窗口'
const windowText = (w: Loose): string =>
  `${windowName(w)}：${finite(w.remainingPercent) ? `剩余 ${Math.round(w.remainingPercent * 100) / 100}%` : '剩余未知'}${finite(w.resetAt) ? `，重置于 ${new Date(w.resetAt).toISOString()}` : ''}`

/** 判定材料里的额度文字：模型对上的窗口；对不上则为空。 */
function quotaMaterial(quota: Loose | null | undefined, model: Loose | undefined): string | null {
  if (model?.quotaScope?.free) return '该模型不计额度'
  const cats = categoriesOf(model)
  const scoped = cats ? windowsOf(quota).filter((w) => cats.includes(w?.category)) : []
  return scoped.length ? scoped.map(windowText).join('；') : null
}

/** 一次判定：请求 Jev，按类型落冷却，返回判定结果。Jev 失败时抛出原错误，不动冷却。 */
export async function judgeFailure(ports: FailureJudgePorts, input: FailureInput): Promise<FailureJudgement> {
  const now = () => ports.now?.() ?? Date.now()
  const catalog = ports.modelsFor(input.ref) ?? []
  // 任务没指定模型时按宿主的默认模型算；目录里也没有就只能按整个 Agent。
  const modelId = input.model ?? catalog.find((m) => m.default === true)?.id ?? null
  const entry = modelId ? catalog.find((m) => m.id === modelId) : undefined
  let current: Loose | null = null
  try {
    current = (await ports.currentQuota?.(input.ref)) ?? null
  } catch {
    current = null
  }
  const req = buildFailureRequest({
    agent: input.ref,
    model: modelId,
    message: input.message,
    hostError: input.hostError,
    quotaText: quotaMaterial(current, entry),
  })
  const result = await ports.client.ask(req.state, req.questions)
  const answer = result.answers.cause
  if (answer?.type !== 'choice') throw new Error('决策响应缺少 cause')
  const cause = answer.choice as FailureCause
  const probabilities = Object.fromEntries(FAILURE_CAUSES.map((c) => [c, answer.probabilities[c] ?? 0])) as Record<FailureCause, number>
  const reset = result.answers.resetAt
  const hostReset =
    reset?.type === 'choice' && req.questions.resetAt?.type === 'choice' && Object.hasOwn(req.questions.resetAt.criteria, reset.choice)
      ? Date.parse(reset.choice)
      : Number.NaN
  const cooldown = await applyCooldown(ports, input, modelId, cause, entry, catalog, now, hostReset)
  return { cause, confidence: answer.confidence, probabilities, model: modelId, cooldown, judgedAt: now() }
}

async function applyCooldown(
  ports: FailureJudgePorts,
  input: FailureInput,
  modelId: string | null,
  cause: FailureCause,
  entry: Loose | undefined,
  catalog: Loose[],
  now: () => number,
  hostReset: number,
): Promise<FailureJudgement['cooldown']> {
  const { quota } = ports
  const modelScoped = (kind: 'quota' | 'transient', models: string[], until: number, reason: string) => {
    quota.recordJudged(input.ref, { scope: 'model', models, kind, until, reason })
    return { scope: 'model' as const, models: [...new Set(models)].sort(), until }
  }
  const agentScoped = (kind: 'quota' | 'transient', until: number, reason: string) => {
    quota.recordJudged(input.ref, { scope: 'agent', kind, until, reason })
    return { scope: 'agent' as const, until }
  }
  if (cause === 'host_fault') {
    const { until } = quota.recordHostFault(input.ref)
    return { scope: 'agent', until }
  }
  if (cause === 'transient') {
    const until = now() + TRANSIENT_COOLDOWN_MS
    return modelId ? modelScoped('transient', [modelId], until, '临时问题') : agentScoped('transient', until, '临时问题')
  }
  if (cause !== 'quota') return null
  // 额度用尽：先强制刷新额度，再看模型对上的窗口。
  let fresh: Loose | null = null
  try {
    fresh = await ports.refreshQuota(input.ref)
  } catch {
    fresh = null
  }
  const cats = categoriesOf(entry)
  const exhausted = cats
    ? windowsOf(fresh).filter(
        (w) => cats.includes(w?.category) && finite(w.remainingPercent) && w.remainingPercent <= 0 && finite(w.resetAt) && w.resetAt > now(),
      )
    : []
  if (exhausted.length > 0) {
    const resetAt = Math.max(...exhausted.map((w) => w.resetAt as number))
    const covered = new Set(exhausted.map((w) => w.category))
    const models = catalog.filter((m) => categoriesOf(m)?.some((c) => covered.has(c))).map((m) => m.id as string)
    if (modelId && !models.includes(modelId)) models.push(modelId)
    return modelScoped('quota', models, resetAt, `额度用尽：${exhausted.map(windowName).join('、')}`)
  }
  const at = now()
  const useHostReset = modelId !== null && hostReset > at && hostReset <= at + MAX_HOST_RESET_MS
  const until = useHostReset ? hostReset : at + QUOTA_UNMATCHED_COOLDOWN_MS
  const reason = `额度用尽（${useHostReset ? '宿主报告的重置时间' : '未对上额度窗口'}）${modelId ? `：${modelName(modelId)}` : ''}`
  const cooldown = modelId ? modelScoped('quota', [modelId], until, reason) : agentScoped('quota', until, reason)
  return { ...cooldown, source: useHostReset ? 'host_error' : 'fallback' }
}
