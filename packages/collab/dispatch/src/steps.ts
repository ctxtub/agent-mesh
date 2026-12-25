/** 三步选择（设备 → Agent → 模型）各自问什么、怎么读回答：额度与模型说明、请求构造、理由文字。全是纯函数。 */
import { finite, MeshError } from '@agent-mesh/kernel/errors'
import { canon, modelName } from '@agent-mesh/kernel/model-id'
import type { CreditLimit, SchedulerAgentPolicyEntry } from './config.ts'
import { DECISION_MAX_CHOICES, type DecisionAnswer, type DecisionQuestion } from './decision.ts'
import { agentPolicyFor } from './policy.ts'

type Loose = Record<string, any>

/** 任务原文进入决策 state 的字数上限。 */
export const TASK_STATE_CHARS = 4000
export const DIFFICULTY_LABELS = ['简单', '中等', '困难'] as const
const DIFFICULTY_CRITERIA = [
  '简单：问答、查询、小改动，按常规做法一两步就能完成。',
  '中等：常规编码、整理、排查，需要读一些上下文、分几步完成，但思路明确。',
  '困难：跨模块实施、深度推理、长链路调试，需要大量上下文，容易走偏。',
]

type PolicyEntry = { info?: string; preference?: string }

/** 公共调度策略；缺省字段按空处理。 */
export interface SchedulerPolicy {
  rules?: string[]
  preference?: string
  nodes?: Record<string, PolicyEntry>
  agents?: Record<string, SchedulerAgentPolicyEntry>
  models?: Record<string, PolicyEntry>
  exclude?: string[]
}

export interface AgentInfo {
  /** true 在线；false 离线；null 状态未知（缓存过期等，不据此排除）。 */
  online: boolean | null
  status?: string
  /** 宿主是否支持调用方选择模型（握手能力）。 */
  modelSelection: boolean
  effortSelection?: boolean
}

export interface AgentSkill {
  name: string
  description: string
}

/** 冷却查询结果：scope 为 agent（整个 Agent）或 model（指定模型）；kind 区分 429 限流与失败判定冷却。 */
export interface CooldownInfo {
  scope: 'agent' | 'model'
  models?: string[]
  kind: 'rate_limit' | 'quota' | 'host_fault' | 'transient'
  until: number
  reason?: string
}

export interface TaskStats7d {
  total: number
  completed: number
  failed: number
}

export interface Option {
  /** 稳定短名（n1 / a1 / m1），作为 choice 的选项名。 */
  name: string
  /** 选项对应的真实标识（节点别名 / `节点/Agent` / 模型 id）。 */
  key: string
  /** 写给模型看的完整说明。 */
  text: string
}

export interface StepRequest {
  state: Loose
  questions: Record<string, DecisionQuestion>
  options: Option[]
}

const round2 = (n: number): number => Math.round(n * 100) / 100
const isoMinute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
export const refParts = (ref: string): [string, string] => {
  const i = ref.indexOf('/')
  return [ref.slice(0, i), ref.slice(i + 1)]
}

// ---------------------------------------------------------------------------
// 额度摘要
// ---------------------------------------------------------------------------

const windowText = (w: Loose): string => {
  const name = [w.category, w.window].filter(Boolean).join(' ').trim() || '窗口'
  const parts = [name, finite(w.remainingPercent) ? `剩余 ${round2(w.remainingPercent)}%` : '剩余未知']
  if (finite(w.resetAt)) parts.push(`重置于 ${isoMinute(w.resetAt)}`)
  return parts.join('，')
}

/** Agent 级额度摘要：订阅窗口剩余、积分余额与最近到期。 */
export function quotaSummary(quota: Loose | null | undefined): string {
  if (!quota) return '额度未知'
  if (quota.status === 'unsupported') return '该宿主无额度概念'
  if (quota.status === 'rate_limited') return `限流中${finite(quota.coolDownSeconds) ? `（剩 ${quota.coolDownSeconds} 秒）` : ''}`
  const a = quota.allowance
  if (!a) return '额度未知'
  if (a.type === 'credits') {
    const first = Array.isArray(a.packages) ? a.packages[0] : null
    const exp = first?.expireAt ? Date.parse(first.expireAt) : Number.NaN
    const nearest = first ? `；最近到期：${first.name} ${first.amount} 于 ${Number.isFinite(exp) ? isoMinute(exp) : first.expireAt}` : ''
    return `积分余额 ${finite(a.balance) ? a.balance : '未知'}${nearest}`
  }
  if (Array.isArray(a.windows) && a.windows.length > 0) return a.windows.map(windowText).join('；')
  return '额度未知'
}

/** 积分余额落进的最低一档限制；没有配置、不是积分制或余额未知时返回 null，不限制。 */
export function creditLimit(quota: Loose | null | undefined, limits: CreditLimit[] | undefined): (CreditLimit & { balance: number }) | null {
  const allowance = quota?.allowance
  if (allowance?.type !== 'credits' || !finite(allowance.balance)) return null
  const balance: number = allowance.balance
  const hit = (limits ?? []).filter((limit) => balance < limit.below).sort((a, b) => a.below - b.below)[0]
  return hit ? { ...hit, balance } : null
}
/** 命中一档限制的说明，用在候选说明和筛掉的原因里。 */
export const creditLimitText = ({ balance, below, models }: CreditLimit & { balance: number }): string =>
  `积分余额 ${balance} 低于 ${below}，${models.length ? `只能用 ${models.map(modelName).join('、')}` : '不再派活'}`

/**
 * 模型额度：quotaScope.free 为不计额度；否则取 category 对得上 categories 的窗口。
 * exhausted 仅在「对上了窗口且任一窗口剩余 ≤ 0、且未过重置时间」时成立（对不上不据此排除）。
 */
export function modelQuota(
  quota: Loose | null | undefined,
  scope: Loose | null | undefined,
  now: number = Date.now(),
): { exhausted: boolean; text: string | null; resetAt?: number | null } {
  if (scope?.free) return { exhausted: false, text: '不计额度' }
  const windows: Loose[] = Array.isArray(quota?.allowance?.windows) ? quota.allowance.windows : []
  const cats: string[] | null = Array.isArray(scope?.categories) ? scope.categories : null
  const scoped = cats ? windows.filter((w) => cats.includes(w?.category)) : []
  if (scoped.length === 0) return { exhausted: false, text: null }
  // 已过重置时间的窗口是探测缓存里的旧数据，不据此排除。
  const exhausted = scoped.filter((w) => finite(w.remainingPercent) && w.remainingPercent <= 0 && !(finite(w.resetAt) && w.resetAt <= now))
  const resets = exhausted.map((w) => w.resetAt).filter(finite)
  return {
    exhausted: exhausted.length > 0,
    ...(exhausted.length ? { resetAt: resets.length ? Math.max(...resets) : null } : {}),
    text: scoped.map(windowText).join('；'),
  }
}

// ---------------------------------------------------------------------------
// 请求构造（纯函数）
// ---------------------------------------------------------------------------

/** 每一步 state 的公共部分：任务原文（前 4000 字）、rules、非空的全局 preference。 */
function baseState(taskText: string, policy: SchedulerPolicy = {}): Loose {
  return {
    task: taskText.slice(0, TASK_STATE_CHARS),
    rules: Array.isArray(policy.rules) ? policy.rules : [],
    ...(policy.preference ? { preference: policy.preference } : {}),
  }
}

const policyParts = (entry?: PolicyEntry): string[] => [
  ...(entry?.info ? [`补充信息：${entry.info}`] : []),
  ...(entry?.preference ? [`偏好：${entry.preference}`] : []),
]
const difficultyText = (level: number): string => `${DIFFICULTY_LABELS[level] ?? level}（${level}）`
const choiceCriteria = (options: Option[]): Record<string, string> => Object.fromEntries(options.map((o) => [o.name, o.text]))

export interface NodeCandidate {
  node: string
  platform?: string
  /** 该节点的节点副本技能集合（`节点/*` 分发目标）。 */
  skills: AgentSkill[]
  /** 该节点过滤后可用 Agent 的简表；missing 为节点技能中该 Agent 未同步的名称。 */
  agents: { agent: string; missing?: string[] }[]
}

/** 第一步：难度（score，3 档）与设备（choice）。 */
export function buildNodeStep(taskText: string, policy: SchedulerPolicy, nodes: NodeCandidate[]): StepRequest {
  const options: Option[] = nodes.slice(0, DECISION_MAX_CHOICES).map((n, i) => {
    const parts = [`设备 ${n.node}`]
    if (n.platform && n.platform !== 'unknown') parts.push(`平台：${n.platform}`)
    parts.push(...policyParts(policy.nodes?.[n.node]))
    parts.push(`本节点技能：${n.skills.map((s) => s.name).join('、') || '无'}`)
    parts.push(`可用 Agent：${n.agents.map((a) => `${a.agent}${a.missing?.length ? `（不含：${a.missing.join('、')}）` : ''}`).join('、')}`)
    return { name: `n${i + 1}`, key: n.node, text: parts.join('。') }
  })
  return {
    state: baseState(taskText, policy),
    options,
    questions: {
      difficulty: {
        type: 'score',
        instructions: '`task` 这个任务有多难？按任务本身需要的工作量与推理深度评估，不看由哪台设备或哪个 Agent 来做。',
        criteria: DIFFICULTY_CRITERIA,
      },
      node: {
        type: 'choice',
        instructions:
          '按 `rules`、`preference` 和 `task` 的需求，这个任务应该放在哪台设备上执行？主要看设备本身的环境与偏好，选项说明里的可用 Agent 仅供参考。',
        criteria: choiceCriteria(options),
      },
    },
  }
}

export interface AgentCandidate {
  ref: string
  agent: string
  /** 节点技能中该 Agent 未同步的名称（宿主被范围标签排除时非空）。 */
  missing?: string[]
  quota: Loose | null
  stats: TaskStats7d | null
}

/** 技能清单文本：名称 + 说明第一句（截断到 80 字），`；` 分隔。 */
const skillListText = (skills: AgentSkill[]): string =>
  skills
    .map(
      (s) =>
        `${s.name}：${Array.from(s.description.split(/(?<=[。！？.!?])(?:\s|$)|(?<=[。！？])/u)[0])
          .slice(0, 80)
          .join('')}`,
    )
    .join('；')

/** 第二步：在选中的设备上选 Agent。 */
export function buildAgentStep(
  taskText: string,
  policy: SchedulerPolicy,
  ctx: { difficulty: number; node: string; skills: AgentSkill[] },
  agents: AgentCandidate[],
): StepRequest {
  const options: Option[] = agents.slice(0, DECISION_MAX_CHOICES).map((a, i) => {
    const parts = [`Agent ${a.agent}`, ...policyParts(agentPolicyFor(policy, a.ref)), `额度：${quotaSummary(a.quota)}`]
    const limit = creditLimit(a.quota, agentPolicyFor(policy, a.ref)?.creditLimits)
    if (limit) parts.push(creditLimitText(limit))
    if (a.missing?.length) parts.push(`不含技能：${a.missing.join('、')}`)
    if (a.stats) parts.push(`近 7 天：共 ${a.stats.total} 个任务，完成 ${a.stats.completed}，失败 ${a.stats.failed}`)
    return { name: `a${i + 1}`, key: a.ref, text: parts.join('。') }
  })
  return {
    state: {
      ...baseState(taskText, policy),
      difficulty: difficultyText(ctx.difficulty),
      node: ctx.node,
      ...(ctx.skills.length ? { skills: skillListText(ctx.skills) } : {}),
    },
    options,
    questions: {
      agent: {
        type: 'choice',
        instructions:
          '`task` 已确定在 `node` 这台设备上执行，交给其上的哪个 Agent 最合适？结合 `difficulty`、`rules`、`preference` 与各选项说明里的偏好、额度和近期成败来选。',
        criteria: choiceCriteria(options),
      },
    },
  }
}

export interface ModelCandidate {
  id: string
  /** 宿主给出的提供方（如 DSH）；同 id 不同提供方是不同候选，委派时一并下发。 */
  provider?: string | null
  model: Loose
  quotaText: string | null
  isDefault: boolean
  policyHit: boolean
  effort?: string | null
}

/** 策略 models 按 modelKey 前缀匹配，命中的都带上（按前缀长度升序，通用的在前）。 */
export function matchedModelPolicies(model: Loose, policy: SchedulerPolicy): [string, PolicyEntry][] {
  const key = canon(String(model.modelKey ?? model.id ?? ''))
  return Object.entries(policy.models ?? {})
    .filter(([prefix]) => key.startsWith(canon(prefix)))
    .sort((a, b) => a[0].length - b[0].length)
}

/** 单个模型的说明：官方名、推理档位、价格、上下文、发布日期、厂商描述、策略补充、额度。 */
export function modelText(c: ModelCandidate, policy: SchedulerPolicy): string {
  const m = c.model
  const name = modelName(m.id)
  const parts = [`模型 ${name}${m.officialName && m.officialName !== name ? `（官方名 ${m.officialName}）` : ''}`]
  if (c.provider) parts.push(`提供方：${c.provider}`)
  if (c.isDefault) parts.push('宿主默认模型')
  if (!m.stale && m.efforts?.length) {
    const ids = m.efforts.map((effort: { id: string }) => effort.id).join('、')
    parts.push(`可选推理档位：${ids}${m.defaultEffort ? `（默认 ${m.defaultEffort}）` : ''}`)
  } else if (m.reasoning === true) parts.push('支持推理')
  if (m.family) parts.push(`系列：${m.family}`)
  if (m.pricing) {
    const price = [
      finite(m.pricing.inputUSD) ? `输入 $${m.pricing.inputUSD}` : null,
      finite(m.pricing.outputUSD) ? `输出 $${m.pricing.outputUSD}` : null,
    ].filter(Boolean)
    if (price.length) parts.push(`官方价格（每百万 token）：${price.join('，')}`)
  }
  if (finite(m.contextWindow)) parts.push(`上下文 ${m.contextWindow} token`)
  if (m.releaseDate) parts.push(`发布日期 ${m.releaseDate}`)
  if (m.description) parts.push(`厂商描述：${m.description}`)
  for (const [, entry] of matchedModelPolicies(m, policy)) parts.push(...policyParts(entry))
  if (c.quotaText) parts.push(`额度：${c.quotaText}`)
  return parts.join('。')
}

/**
 * 超过 255 个选项时截断：默认模型一定保留；有官方资料或命中策略的优先；
 * 同等条件按发布日期新的优先，再保持原序。返回保留项（保持原顺序）。
 */
export function truncateModels(items: ModelCandidate[], limit = DECISION_MAX_CHOICES): ModelCandidate[] {
  if (items.length <= limit) return items
  const rank = (c: ModelCandidate): [number, number, number] => [
    typeof c.effort === 'string' ? 1 : 0,
    c.isDefault ? 0 : 1,
    c.model.metaId || c.policyHit ? 0 : 1,
  ]
  const indexed = items.map((c, i) => ({ c, i }))
  indexed.sort((a, b) => {
    const ra = rank(a.c),
      rb = rank(b.c)
    if (ra[0] !== rb[0]) return ra[0] - rb[0]
    if (ra[1] !== rb[1]) return ra[1] - rb[1]
    if (ra[2] !== rb[2]) return ra[2] - rb[2]
    const da = String(a.c.model.releaseDate ?? ''),
      db = String(b.c.model.releaseDate ?? '')
    if (da !== db) return da < db ? 1 : -1
    return a.i - b.i
  })
  return indexed
    .slice(0, limit)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.c)
}

/** 候选的键：id、提供方、档位用「 · 」相连，记录与概率按它键控。 */
const modelOptionKey = (c: ModelCandidate): string => [c.id, c.provider, c.effort].filter(Boolean).join(' · ')

/** 候选在理由里的写法：和键一样，只是 id 换成给人看的模型名。 */
export const modelOptionName = (c: ModelCandidate): string => modelOptionKey({ ...c, id: modelName(c.id) })

/** 第三步：在选中的 Agent 里选模型和档位。 */
export function buildModelStep(
  taskText: string,
  policy: SchedulerPolicy,
  ctx: { difficulty: number; node: string; agent: string; ref: string; effortSelection?: boolean },
  models: ModelCandidate[],
): StepRequest & { truncated: number; kept: ModelCandidate[] } {
  const agentPolicy = agentPolicyFor(policy, ctx.ref)
  const expanded = models.flatMap((c) =>
    ctx.effortSelection && agentPolicy?.autoEffort !== false && !c.model.stale && c.model.efforts?.length
      ? [{ ...c, effort: null }, ...c.model.efforts.map(({ id }: { id: string }) => ({ ...c, effort: id }))]
      : [c],
  )
  const kept = truncateModels(expanded)
  const options: Option[] = kept.map((c, i) => {
    const text = modelText(c, policy)
    const defaultEffort = c.model.defaultEffort ? `（${c.model.defaultEffort}）` : ''
    const effort = c.effort === null ? `。宿主默认档位${defaultEffort}` : c.effort ? `。推理档位 ${c.effort}` : ''
    return { name: `m${i + 1}`, key: modelOptionKey(c), text: text + effort }
  })
  return {
    state: {
      ...baseState(taskText, policy),
      difficulty: difficultyText(ctx.difficulty),
      node: ctx.node,
      agent: ctx.agent,
      ...(agentPolicy?.info ? { agent_info: agentPolicy.info } : {}),
      ...(agentPolicy?.preference ? { agent_preference: agentPolicy.preference } : {}),
    },
    options,
    kept,
    truncated: expanded.length - kept.length,
    questions: {
      model: {
        type: 'choice',
        instructions:
          '`task` 交给 `agent` 执行，用哪个模型最合适？结合 `difficulty`、`rules`、`preference`、`agent_info`、`agent_preference` 与各选项说明里的能力、价格、上下文、偏好和额度来选。Agent 的模型偏好优先于模型说明里的通用偏好。难度高、推理要求高的任务可以选较高档位，普通任务用宿主默认档位，档位越高越慢、额度消耗越大。',
        criteria: choiceCriteria(options),
      },
    },
  }
}

// ---------------------------------------------------------------------------
// 应答解析（纯函数）
// ---------------------------------------------------------------------------

/** 难度档：取概率最大的一档；没有概率时按 score 取整并夹到 0..2。 */
export function difficultyOf(answer: DecisionAnswer | undefined): { level: number; probabilities: Record<string, number> } {
  if (answer?.type !== 'score') throw new MeshError(-32603, '决策响应缺少难度评分')
  const probabilities: Record<string, number> = {}
  for (let i = 0; i < DIFFICULTY_LABELS.length; i++) probabilities[String(i)] = round2(answer.probabilities[String(i)] ?? 0)
  let level = 0
  if (Object.keys(answer.probabilities).length > 0) {
    for (let i = 1; i < DIFFICULTY_LABELS.length; i++) if ((answer.probabilities[String(i)] ?? 0) > (answer.probabilities[String(level)] ?? 0)) level = i
  } else level = Math.min(DIFFICULTY_LABELS.length - 1, Math.max(0, Math.round(answer.score ?? 0)))
  return { level, probabilities }
}

/** choice 答案 → 真实标识与按真实标识键控的概率。 */
export function choiceOf(answer: DecisionAnswer | undefined, options: Option[]): { key: string; confidence: number; probabilities: Record<string, number> } {
  if (answer?.type !== 'choice') throw new MeshError(-32603, '决策响应缺少选择题答案')
  const chosen = options.find((o) => o.name === answer.choice)
  if (!chosen) throw new MeshError(-32603, `决策选择 ${answer.choice} 不在选项内`)
  const probabilities: Record<string, number> = {}
  for (const o of options) if (finite(answer.probabilities[o.name])) probabilities[o.key] = Math.round(answer.probabilities[o.name] * 10000) / 10000
  const confidence = finite(answer.probabilities[chosen.name]) ? answer.probabilities[chosen.name] : answer.confidence
  return { key: chosen.key, confidence: round2(confidence), probabilities }
}

/** 理由文字：由代码根据分数生成，决策端点不返回理由。 */
export function reasonText(parts: {
  difficulty: { level: number; p: number }
  node: { key: string; p: number }
  agent: { key: string; p: number }
  model?: { key: string; p: number } | null
}): string {
  const seg = [
    `难度 ${DIFFICULTY_LABELS[parts.difficulty.level]}（${parts.difficulty.p.toFixed(2)}）`,
    `设备 ${parts.node.key}（${parts.node.p.toFixed(2)}）`,
    `Agent ${refParts(parts.agent.key)[1]}（${parts.agent.p.toFixed(2)}）`,
  ]
  if (parts.model) seg.push(`模型 ${parts.model.key}（${parts.model.p.toFixed(2)}）`)
  return seg.join('；')
}
