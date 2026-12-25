/**
 * Decisions API 客户端：把 state 和若干道题发给决策端点，返回每道题的选择与概率。
 * choice 的 criteria 为 {选项名: 说明}，score 为档位说明数组；题与题互相看不到，也不返回理由。
 * 任何失败（网络、超时、非 2xx、解析失败、拒答、选择越界）都抛 -32603，不改写、不兜底。
 */
import { finite, MeshError } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

const DECISION_DEFAULT_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions'
const DECISION_DEFAULT_MODEL = 'typesafe/jev-1.14'
const DECISION_DEFAULT_TIMEOUT_MS = 15000
/** 单道 choice 题的选项上限（Decisions API 实测上限）。 */
export const DECISION_MAX_CHOICES = 255
/** HTTP 错误响应体写入 message 的字数上限。 */
const DECISION_ERROR_BODY_CHARS = 300

export interface DecisionConfig {
  endpoint?: string
  model?: string
  apiKey?: string
  timeoutMs?: number
}

export type DecisionQuestion =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }
  | { type: 'noul'; instructions: string; criteria?: Record<string, string> }

export interface ChoiceAnswer {
  type: 'choice'
  choice: string
  confidence: number
  probabilities: Record<string, number>
}
export interface ScoreAnswer {
  type: 'score'
  score: number | null
  probabilities: Record<string, number>
}
export interface NoulAnswer {
  type: 'noul'
  noul: number
}
export type DecisionAnswer = ChoiceAnswer | ScoreAnswer | NoulAnswer

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>
  model: string | null
  usage: unknown
}

export type FetchLike = (url: string, init: Loose) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

const fail = (message: string): never => {
  throw new MeshError(-32603, message)
}

const probabilitiesOf = (raw: unknown): Record<string, number> => {
  const out: Record<string, number> = {}
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw as Loose)) if (finite(v)) out[k] = v
  return out
}

export class DecisionClient {
  #config: DecisionConfig
  #fetch: FetchLike
  #resolve: (value: unknown) => unknown

  constructor(config: DecisionConfig, fetchImpl?: FetchLike, resolve?: (value: unknown) => unknown) {
    this.#config = config
    this.#fetch = fetchImpl ?? ((url, init) => fetch(url, init))
    this.#resolve = resolve ?? ((v) => v)
  }

  /** 决策模型名（供记录使用）。 */
  get model(): string {
    return this.#config.model || DECISION_DEFAULT_MODEL
  }

  /**
   * 发起一次决策请求。questions 的每道题都必须得到可用答案：
   * 缺答案、拒答、choice 越出选项、score 非数字都按解析失败抛错。
   */
  async ask(state: unknown, questions: Record<string, DecisionQuestion>): Promise<DecisionResult> {
    const endpoint = String(this.#resolve(this.#config.endpoint || DECISION_DEFAULT_ENDPOINT) ?? '')
    const apiKey = String(this.#resolve(this.#config.apiKey ?? '') ?? '')
    const timeoutMs = this.#config.timeoutMs || DECISION_DEFAULT_TIMEOUT_MS
    if (!endpoint) fail('决策端点未配置（scheduler.decision.endpoint）')
    if (!apiKey) fail('决策密钥未配置（scheduler.decision.apiKey）')
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.#fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: this.model, state, questions }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e: any) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      return fail(timeout ? `决策请求超时（${timeoutMs} 毫秒）` : `决策请求失败: ${e?.message ?? e}`)
    }
    const text = await res.text().catch(() => '')
    if (!res.ok) fail(`HTTP ${res.status}: ${text.slice(0, DECISION_ERROR_BODY_CHARS)}`)
    let body: Loose
    try {
      body = JSON.parse(text)
    } catch {
      return fail(`决策响应不是合法 JSON: ${text.slice(0, DECISION_ERROR_BODY_CHARS)}`)
    }
    return parseAnswers(body, questions)
  }
}

function parseAnswers(body: Loose, questions: Record<string, DecisionQuestion>): DecisionResult {
  const raw = body?.answers
  if (!raw || typeof raw !== 'object') fail('决策响应缺少 answers')
  const answers: Record<string, DecisionAnswer> = {}
  for (const [name, q] of Object.entries(questions)) {
    const a = raw[name]
    if (!a || typeof a !== 'object') fail(`决策响应缺少题目 ${name} 的答案`)
    if (a.type === 'refus') fail(`决策模型拒答（题目 ${name}）`)
    if (q.type === 'choice') {
      if (typeof a.choice !== 'string' || !Object.hasOwn(q.criteria, a.choice)) fail(`题目 ${name} 的选择 ${JSON.stringify(a.choice)} 不在选项内`)
      answers[name] = {
        type: 'choice',
        choice: a.choice,
        confidence: finite(a.confidence) ? a.confidence : 0,
        probabilities: probabilitiesOf(a.probabilities),
      }
    } else if (q.type === 'score') {
      const probabilities = probabilitiesOf(a.probabilities)
      if (!finite(a.score) && Object.keys(probabilities).length === 0) fail(`题目 ${name} 缺少有效的 score 或概率`)
      answers[name] = { type: 'score', score: finite(a.score) ? a.score : null, probabilities }
    } else {
      if (!finite(a.noul)) fail(`题目 ${name} 缺少有效的 noul`)
      answers[name] = { type: 'noul', noul: a.noul }
    }
  }
  return { answers, model: typeof body.model === 'string' ? body.model : null, usage: body.usage ?? null }
}
