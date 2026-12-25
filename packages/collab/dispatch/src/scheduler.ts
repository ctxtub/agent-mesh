/**
 * `to: auto` 的执行者选择：先用代码过滤离线、冷却、被排除和额度耗尽的候选，
 * 再由决策模型依次选设备（同时评难度）、选 Agent、选模型。只有一个候选的步骤也照常调用，以便记分。
 * 任一步失败原样抛出，不兜底、不重试；每次分派无论成败都写一条决策记录。
 */

import { resolveEnvRef } from '@agent-mesh/infra/secrets'
import type { ModelSelection } from '@agent-mesh/kernel/a2a'
import { dispatchTaskSummary } from '@agent-mesh/kernel/a2a'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object } from '@agent-mesh/kernel/errors'
import { modelName } from '@agent-mesh/kernel/model-id'
import { DecisionClient, type DecisionConfig, type DecisionResult, type FetchLike } from './decision.ts'
import { agentPolicyFor } from './policy.ts'
import {
  type AgentInfo,
  type AgentSkill,
  buildAgentStep,
  buildModelStep,
  buildNodeStep,
  type CooldownInfo,
  choiceOf,
  creditLimit,
  creditLimitText,
  difficultyOf,
  type ModelCandidate,
  matchedModelPolicies,
  modelOptionName,
  modelQuota,
  type NodeCandidate,
  reasonText,
  refParts,
  type SchedulerPolicy,
  type StepRequest,
  type TaskStats7d,
} from './steps.ts'

type Loose = Record<string, any>

/** 决策记录里任务摘要的字数上限。 */
export const RECORD_TASK_CHARS = 200
/** 第三步记录里保留的模型概率条数（另加选中项）。 */
export const RECORD_MODEL_TOP = 20
const RECORD_DROPPED_LIMIT = 20
/** 预演记录有效期：30 分钟。 */
export const DRY_RUN_TTL_MS = 30 * 60 * 1000

/** 创建决策客户端；endpoint 与 apiKey 可写成 `env:` 引用。自动选择与失败判定共用。 */
export function createDecisionClient(decision: DecisionConfig, fetchImpl?: FetchLike): DecisionClient {
  return new DecisionClient(decision, fetchImpl, (v) => resolveEnvRef(v))
}

/** dispatch 桶保留的决策记录条数（写入时淘汰最旧的）。 */
export const DISPATCH_RETAIN = 2000

export interface SchedulerPorts {
  /** 当前公共策略及其版本，每次分派开头取一次；从节点还没同步到时抛错。 */
  policy: () => { policy: SchedulerPolicy; version: number | null }
  client: DecisionClient
  /** 候选 Agent 的在线状态与能力（键为 `节点/Agent`）。 */
  agentsInfo?: (refs: string[]) => Promise<Record<string, AgentInfo>> | Record<string, AgentInfo>
  skillsFor?: (ref: string) => Promise<AgentSkill[]> | AgentSkill[]
  /** 节点平台：入参为该节点任一 `节点/Agent` 引用。 */
  platformFor?: (ref: string) => string
  quotaFor?: (ref: string) => Promise<Loose>
  modelsFor?: (ref: string) => Loose[]
  liveModelsFor?: (ref: string, signal: AbortSignal) => Promise<Loose[]>
  /** 冷却查询：model 缺省查整个 Agent，给定时查该模型（含其所属 Agent 的整体冷却）。 */
  cooldownFor?: (ref: string, model?: string) => CooldownInfo | null
  stats7d?: (ref: string) => TaskStats7d | null
  store?: {
    put(bucket: string, key: string, value: unknown): void
    get(bucket: string, key: string): unknown
    kvTrim?(bucket: string, field: string, keep: number): void
  }
  now?: () => number
}

export interface DispatchOptions {
  origin?: { node?: string | null; agent?: string | null }
  /** `auto:<前缀>` 的前缀；纯 auto 为 null。 */
  prefix?: string | null
  /** 调用方已指定模型：跳过第三步。 */
  skipModel?: boolean
  dryRun?: boolean
}

/** 写入委派记录的调度摘要。 */
export interface DispatchSummary {
  id: string
  node: string
  agent: string
  model: string | null
  /** 模型的提供方（宿主要求时才有，如 DSH）。 */
  provider?: string
  effort?: string | null
  difficulty: number
  reason: string
}

export interface DispatchResult extends DispatchSummary {
  /** `节点/Agent`，委派层据此改写 to。 */
  target: string
  platform?: string
}

interface Filtered {
  ref: string
  reason: string
}

type DroppedModel =
  | { id: string; reason: 'excluded' | 'not_allowed' | 'credits' }
  | { id: string; reason: 'cooldown'; until: number }
  | { id: string; reason: 'quota'; resetAt: number | null }

interface ModelFiltering {
  ref: string
  dropped: DroppedModel[]
  total: number
  live?: true
}

function unavailableModels(dropped: DroppedModel[]): string {
  const labels = { excluded: '策略排除', not_allowed: '不在自动选型名单', credits: '积分余额偏低', cooldown: '冷却中', quota: '额度窗口已耗尽' }
  return `所有模型都不可用（${dropped
    .slice(0, 5)
    .map((m) => `${modelName(m.id)}：${labels[m.reason]}`)
    .join('；')}${dropped.length > 5 ? `…共 ${dropped.length} 个` : ''}）`
}

interface Prepared {
  ref: string
  node: string
  agent: string
  info: AgentInfo
  quota: Loose | null
  models: ModelCandidate[]
  /** 自动选型名单；调用方指定了模型时不适用。 */
  allowlist?: string[]
  /** 积分余额偏低时只许用的模型。 */
  creditModels?: string[]
  refreshCatalog: boolean
}

const LIVE_MODELS_TIMEOUT_MS = 15_000
const NO_VERIFIED_MODEL = '所有模型都不可用（目录没有可验证的自动选型名单模型）'

export class AutoScheduler {
  options: SchedulerPorts
  client: DecisionClient

  constructor(options: SchedulerPorts) {
    this.options = options
    this.client = options.client
  }

  #now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** 把委派 id 回填到决策记录（决策成功、委派记录创建后调用）。 */
  linkDelegation(decisionId: string, delegationId: string): void {
    const store = this.options.store
    const record = store?.get('dispatch', decisionId) as Loose | undefined
    if (store && record)
      store.put('dispatch', decisionId, {
        ...record,
        delegationId,
        ...(record.dryRun ? { reuse: { at: this.#now(), policyVersion: record.policyVersion ?? null } } : {}),
      })
  }

  /** 同步校验预演记录并返回其选择，不调用决策客户端、不重新过滤；占用以委派创建后 linkDelegation 回填的 delegationId 为准（校验到回填之间没有 await）。 */
  reuseDecision(ref: string, origin: DispatchOptions['origin'], model?: ModelSelection): DispatchResult {
    const store = this.options.store
    const record = store?.get('dispatch', ref) as Loose | undefined
    if (!store || !record) throw new MeshError(-32004, 'Dry-run decision not found')
    ensure(record.dryRun === true, 'Decision is not a dry-run record', -32004)
    ensure(
      record.origin.node === (origin?.node ?? null) && record.origin.agent === (origin?.agent ?? null),
      'Dry-run decision belongs to a different sender',
      -32004,
    )
    ensure(!record.delegationId, 'Dry-run decision has already been used', -32004)
    ensure(this.#now() - record.at <= DRY_RUN_TTL_MS, 'Dry-run decision has expired', -32004)
    ensure(record.selected && !record.error, 'Dry-run decision has no successful selection', -32004)
    const selected = record.selected
    const expected =
      record.callerModel ??
      (selected.model
        ? { id: selected.model, ...(selected.provider ? { provider: selected.provider } : {}), ...(selected.effort ? { effort: selected.effort } : {}) }
        : undefined)
    ensure(
      !model || (model.id === expected?.id && model.provider === expected?.provider && model.effort === expected?.effort),
      'Model conflicts with dry-run decision',
      -32004,
    )
    return {
      id: ref,
      ...selected,
      model: expected?.id ?? null,
      ...(expected?.provider ? { provider: expected.provider } : {}),
      ...(expected?.effort ? { effort: expected.effort } : {}),
      target: `${selected.node}/${selected.agent}`,
      platform: record.platform,
      difficulty: record.difficulty.level,
      reason: record.reason,
    }
  }

  #excluded(ref: string, policy: SchedulerPolicy, modelId?: string, modelKey?: string): boolean {
    return (policy.exclude ?? []).some((entry) => {
      const [node, agent, ...rest] = entry.split('/')
      if (`${node}/${agent}` !== ref) return false
      if (rest.length === 0) return true
      if (modelId === undefined) return false
      const m = rest.join('/')
      return m === modelId || m === modelKey
    })
  }

  #availableModels(ref: string, catalog: Loose[], quota: Loose | null, policy: SchedulerPolicy, allowlist?: string[], creditModels?: string[]) {
    const models: ModelCandidate[] = []
    const dropped: DroppedModel[] = []
    const allowed = new Set(allowlist)
    const affordable = creditModels && new Set(creditModels)
    const now = this.#now()
    for (const m of catalog) {
      const id = m.id
      if (this.#excluded(ref, policy, id, m.modelKey)) {
        dropped.push({ id, reason: 'excluded' })
        continue
      }
      if (allowed.size && !allowed.has(id) && !allowed.has(m.modelKey)) {
        dropped.push({ id, reason: 'not_allowed' })
        continue
      }
      if (affordable && !affordable.has(id) && !affordable.has(m.modelKey)) {
        dropped.push({ id, reason: 'credits' })
        continue
      }
      const cooldown = this.options.cooldownFor?.(ref, id)
      if (cooldown) {
        dropped.push({ id, reason: 'cooldown', until: cooldown.until })
        continue
      }
      const mq = modelQuota(quota, m.quotaScope, now)
      if (mq.exhausted) dropped.push({ id, reason: 'quota', resetAt: mq.resetAt ?? null })
      else
        models.push({
          id,
          provider: typeof m.provider === 'string' && m.provider ? m.provider : null,
          model: m,
          quotaText: mq.text,
          isDefault: m.default === true,
          policyHit: matchedModelPolicies(m, policy).length > 0,
        })
    }
    return { models, dropped }
  }

  /** 选中 Agent 的目录为空或全部过期时实时补查一次。远端冷连接加宿主冷启动可达数秒（部署刚重启时实测 >5 秒），限时 15 秒。 */
  async #refreshModels(ref: string): Promise<Loose[] | null> {
    const load = this.options.liveModelsFor
    if (!load) return null
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        load(ref, controller.signal),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            resolve(null)
            controller.abort()
          }, LIVE_MODELS_TIMEOUT_MS)
        }),
      ])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /** 代码侧过滤。返回可进入决策的 Agent 与每个被去掉的原因。 */
  async #prepare(candidates: string[], policy: SchedulerPolicy, skipModel?: boolean, callerModel?: string) {
    const modelFiltering: ModelFiltering[] = []
    const o = this.options
    const filtered: Filtered[] = []
    const infos = (await o.agentsInfo?.(candidates)) ?? {}
    const prepared: Prepared[] = []
    await Promise.all(
      candidates.map(async (ref) => {
        const [node, agent] = refParts(ref)
        const info = infos[ref] ?? { online: null, modelSelection: false }
        const out = (reason: string) => void filtered.push({ ref, reason })
        if (info.online === false || info.status === 'unreachable') return out(`离线${info.status ? `（${info.status}）` : ''}`)
        if (this.#excluded(ref, policy)) return out('策略排除')
        const cooling = o.cooldownFor?.(ref)
        if (cooling) {
          const left = Math.max(0, Math.ceil((cooling.until - this.#now()) / 1000))
          return out(`${cooling.kind === 'rate_limit' ? '限流中' : '冷却中'}（剩 ${left} 秒${cooling.reason ? `；${cooling.reason}` : ''}）`)
        }
        let quota: Loose | null = null
        try {
          quota = (await o.quotaFor?.(ref)) ?? null
        } catch {
          quota = null
        }
        if (quota?.status === 'rate_limited') return out(`限流中（剩 ${quota.coolDownSeconds ?? '?'} 秒）`)
        const entry = agentPolicyFor(policy, ref)
        const allowlist = skipModel ? undefined : entry?.autoModels
        const limit = creditLimit(quota, entry?.creditLimits)
        if (limit && (!limit.models.length || !info.modelSelection)) return out(creditLimitText(limit))
        const creditModels = limit?.models
        if (allowlist?.length && !info.modelSelection) return out('无法使用自动选型名单（Agent 不支持选择模型）')
        const cached = info.modelSelection ? (o.modelsFor?.(ref) ?? []) : []
        if (limit && callerModel !== undefined) {
          const names = [callerModel, cached.find((m) => m.id === callerModel)?.modelKey]
          if (!limit.models.some((id) => names.includes(id))) return out(creditLimitText(limit))
        }
        // 限定了模型时，空目录不能当作允许使用宿主默认模型。先补查一次再决定 Agent 资格。
        const restricted = !skipModel && Boolean(allowlist?.length || creditModels)
        const live = restricted && !cached.length ? await this.#refreshModels(ref) : null
        const catalog = live ?? cached
        const { models, dropped } = this.#availableModels(ref, catalog, quota, policy, allowlist, creditModels)
        if (info.modelSelection)
          modelFiltering.push({ ref, dropped: dropped.slice(0, RECORD_DROPPED_LIMIT), total: dropped.length, ...(live ? { live: true } : {}) })
        if (catalog.length > 0 && models.length === 0) return out(unavailableModels(dropped))
        if (restricted && !models.length) return out(NO_VERIFIED_MODEL)
        prepared.push({
          ref,
          node,
          agent,
          info,
          quota,
          models,
          allowlist,
          creditModels,
          refreshCatalog: live === null && catalog.every((m) => m.stale === true),
        })
      }),
    )
    // 保持候选输入顺序，结果可复现。
    const order = (x: { ref: string }, y: { ref: string }) => candidates.indexOf(x.ref) - candidates.indexOf(y.ref)
    return { prepared: prepared.sort(order), filtered: filtered.sort(order), modelFiltering: modelFiltering.sort(order) }
  }

  /**
   * 三步决策。成功返回调度结果；失败抛错（Jev 原因原样），决策记录两种情况都写。
   * candidates 为已按 `auto:<前缀>` 缩小并去掉调用方自身的 `节点/Agent` 引用。
   */
  async dispatch(taskParams: Loose = {}, candidates: string[] = [], opts: DispatchOptions = {}): Promise<DispatchResult> {
    ensure(object(taskParams), 'Invalid task parameters for scheduler')
    const taskText = taskParams.text ?? ''
    ensure(typeof taskText === 'string' && taskText.length > 0, 'Task text is required for auto scheduling')
    // 策略没同步到时在写记录之前就拒绝。
    const { policy, version } = this.options.policy()
    const id = uid()
    const record: Loose = {
      id,
      ...(opts.dryRun ? { dryRun: true, ...(taskParams.model ? { callerModel: taskParams.model } : {}) } : {}),
      at: this.#now(),
      origin: { node: opts.origin?.node ?? null, agent: opts.origin?.agent ?? null },
      task: dispatchTaskSummary(taskText).slice(0, RECORD_TASK_CHARS),
      auto: opts.prefix ?? null,
      candidates: [...candidates],
      filtered: [],
      policyVersion: version,
      modelFiltering: [],
      difficulty: null,
      node: null,
      agent: null,
      model: null,
      effort: null,
      selected: null,
      decision: { model: this.client.model, usage: [] },
      reason: null,
      error: null,
      failedStep: null,
      delegationId: null,
    }
    try {
      const result = await this.#run(taskText, candidates, opts, record, policy, taskParams.model?.id)
      this.#save(id, record)
      return { id, ...result }
    } catch (e: any) {
      record.error = String(e?.message ?? e)
      this.#save(id, record)
      throw e instanceof MeshError ? e : new MeshError(-32603, record.error)
    }
  }

  /** 写决策记录，并把 dispatch 桶保留到最近 DISPATCH_RETAIN 条。 */
  #save(id: string, record: Loose): void {
    const store = this.options.store
    if (!store) return
    store.put('dispatch', id, record)
    store.kvTrim?.('dispatch', 'at', DISPATCH_RETAIN)
  }

  async #step(record: Loose, name: string, req: StepRequest): Promise<DecisionResult> {
    try {
      const result = await this.client.ask(req.state, req.questions)
      record.decision.usage.push(result.usage ?? null)
      if (result.model) record.decision.model = result.model
      return result
    } catch (e) {
      record.failedStep = name
      throw e
    }
  }

  async #run(
    taskText: string,
    candidates: string[],
    opts: DispatchOptions,
    record: Loose,
    policy: SchedulerPolicy,
    callerModel?: string,
  ): Promise<Omit<DispatchResult, 'id'>> {
    const o = this.options
    ensure(candidates.length > 0, 'No candidate agents available for auto scheduling', -32004)
    const { prepared, filtered, modelFiltering } = await this.#prepare(candidates, policy, opts.skipModel, callerModel)
    record.filtered = filtered
    record.modelFiltering = modelFiltering
    if (prepared.length === 0) {
      record.failedStep = 'filter'
      throw new MeshError(-32004, `没有可用的候选 Agent：${filtered.map((f) => `${f.ref}（${f.reason}）`).join('；')}`)
    }

    const skills = new Map(await Promise.all(prepared.map(async (p) => [p.ref, (await o.skillsFor?.(p.ref)) ?? []] as const)))
    const nodeNames = [...new Set(prepared.map((p) => p.node))]
    const nodeSkills = new Map(await Promise.all(nodeNames.map(async (n) => [n, (await o.skillsFor?.(`${n}/*`)) ?? []] as const)))
    // 节点技能中该 Agent 未同步的名称（保持节点副本顺序；Agent 独有的技能忽略）。
    const missing = new Map(
      prepared.map((p) => {
        const have = new Set((skills.get(p.ref) ?? []).map((s) => s.name))
        return [p.ref, (nodeSkills.get(p.node) ?? []).filter((s) => !have.has(s.name)).map((s) => s.name)] as const
      }),
    )

    // 第一步：难度 + 设备
    const nodes: NodeCandidate[] = nodeNames.map((node) => {
      const here = prepared.filter((p) => p.node === node)
      return {
        node,
        platform: o.platformFor?.(here[0].ref),
        skills: nodeSkills.get(node) ?? [],
        agents: here.map((p) => ({ agent: p.agent, missing: missing.get(p.ref) })),
      }
    })
    const s1 = buildNodeStep(taskText, policy, nodes)
    const r1 = await this.#step(record, 'node', s1)
    const diff = difficultyOf(r1.answers.difficulty)
    const node = choiceOf(r1.answers.node, s1.options)
    record.difficulty = { level: diff.level, probabilities: diff.probabilities }
    record.node = { chosen: node.key, confidence: node.confidence, probabilities: node.probabilities }

    // 第二步：Agent
    const onNode = prepared.filter((p) => p.node === node.key)
    const s2 = buildAgentStep(
      taskText,
      policy,
      { difficulty: diff.level, node: node.key, skills: nodeSkills.get(node.key) ?? [] },
      onNode.map((p) => ({ ref: p.ref, agent: p.agent, missing: missing.get(p.ref), quota: p.quota, stats: o.stats7d?.(p.ref) ?? null })),
    )
    const r2 = await this.#step(record, 'agent', s2)
    const agent = choiceOf(r2.answers.agent, s2.options)
    record.agent = { chosen: agent.key, confidence: agent.confidence, probabilities: agent.probabilities }
    const chosen = onNode.find((p) => p.ref === agent.key) as Prepared

    // 第三步：只为选中的 Agent 尝试实时补查。实时结果仍经过同一套模型过滤。
    const { allowlist, creditModels } = chosen
    if (!opts.skipModel && chosen.info.modelSelection && chosen.refreshCatalog) {
      const catalog = await this.#refreshModels(chosen.ref)
      if (catalog !== null) {
        const { models, dropped } = this.#availableModels(chosen.ref, catalog, chosen.quota, policy, allowlist, creditModels)
        const index = modelFiltering.findIndex((entry) => entry.ref === chosen.ref)
        modelFiltering[index] = { ref: chosen.ref, dropped: dropped.slice(0, RECORD_DROPPED_LIMIT), total: dropped.length, live: true }
        if (catalog.length && !models.length) {
          record.failedStep = 'model'
          throw new MeshError(-32004, unavailableModels(dropped))
        }
        chosen.models = models
      }
    }
    if (!opts.skipModel && (allowlist?.length || creditModels) && !chosen.models.length) {
      record.failedStep = 'model'
      throw new MeshError(-32004, NO_VERIFIED_MODEL)
    }
    let model: ReturnType<typeof choiceOf> | null = null
    let picked: ModelCandidate | undefined
    const skipped = opts.skipModel ? 'caller' : !chosen.info.modelSelection ? 'unsupported' : chosen.models.length === 0 ? 'empty' : null
    if (skipped === null) {
      const s3 = buildModelStep(
        taskText,
        policy,
        {
          difficulty: diff.level,
          node: node.key,
          agent: chosen.agent,
          ref: chosen.ref,
          effortSelection: chosen.info.effortSelection,
        },
        chosen.models,
      )
      const r3 = await this.#step(record, 'model', s3)
      model = choiceOf(r3.answers.model, s3.options)
      const answer = r3.answers.model
      if (answer?.type === 'choice') picked = s3.kept[s3.options.findIndex((option) => option.name === answer.choice)]
      const probs = Object.fromEntries(
        Object.entries(model.probabilities)
          .sort((a, b) => b[1] - a[1])
          .slice(0, RECORD_MODEL_TOP),
      )
      if (model.key in model.probabilities) probs[model.key] = model.probabilities[model.key]
      record.model = { chosen: model.key, confidence: model.confidence, probabilities: probs, truncated: s3.truncated }
    } else record.model = { chosen: null, skipped }

    const reason = reasonText({
      difficulty: { level: diff.level, p: diff.probabilities[String(diff.level)] },
      node: { key: node.key, p: node.confidence },
      agent: { key: agent.key, p: agent.confidence },
      model: model && picked ? { key: modelOptionName(picked), p: model.confidence } : null,
    })
    const provider = picked?.provider ?? null
    record.effort = picked?.effort ?? null
    record.selected = {
      node: chosen.node,
      agent: chosen.agent,
      model: picked?.id ?? null,
      ...(provider ? { provider } : {}),
      ...(picked ? { effort: record.effort } : {}),
    }
    record.reason = reason
    record.platform = nodes.find((n) => n.node === chosen.node)?.platform ?? 'unknown'
    return {
      target: chosen.ref,
      platform: record.platform,
      ...record.selected,
      difficulty: diff.level,
      reason,
    }
  }
}
