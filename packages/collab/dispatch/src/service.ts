/** 自动选择执行者：汇总候选的在线状态、技能、额度与近期成败交给决策模型，并在本机任务失败后判定原因。 */

import type { AgentDirectory, Delegations } from '@agent-mesh/delegation'
import type { HostLookup, NodeIdentity } from '@agent-mesh/host'
import type { NodeInfo } from '@agent-mesh/host/node'
import type { Observation } from '@agent-mesh/host/observation'
import type { Scope } from '@agent-mesh/host/scopes'
import type { MeshConfig } from '@agent-mesh/infra/config'
import type { PeerClient } from '@agent-mesh/infra/peer-client'
import { resolveEnvRef } from '@agent-mesh/infra/secrets'
import { S } from '@agent-mesh/kernel/a2a'
import { ensure } from '@agent-mesh/kernel/errors'
import type { ModelsService, RefreshClock } from '@agent-mesh/models'
import type { Store } from '@agent-mesh/store'
import type { Engine } from '@agent-mesh/tasks'
import { validateSchedulerPolicy } from './config.ts'
import type { DecisionConfig, FetchLike } from './decision.ts'
import { judgeFailure } from './failure-judge.ts'
import { SchedulerPolicyService } from './policy.ts'
import { dispatchRecords } from './records.ts'
import { AutoScheduler, createDecisionClient } from './scheduler.ts'
import type { AgentInfo, AgentSkill, TaskStats7d } from './steps.ts'

type Loose = Record<string, any>

/** 提供给决策的成败统计窗口。 */
const TASK_STATS_WINDOW_MS = 7 * 24 * 3600 * 1000
/** 一次分派会逐个候选查统计，短时间内复用同一次聚合。 */
const TASK_STATS_CACHE_MS = 30000

export interface DispatchPorts {
  config: MeshConfig
  store: Store
  node: NodeInfo
  peer: Pick<PeerClient, 'rpc'>
  observation: Pick<Observation, 'local' | 'peer'>
  hosts: HostLookup
  engine: Pick<Engine, 'annotate'>
  delegations: Delegations
  directory: AgentDirectory
  models: ModelsService
  decisionFetch?: FetchLike
  policyClock?: RefreshClock
  signal: AbortSignal
  diagnose(error: unknown): void
}

export class DispatchService {
  readonly #p: DispatchPorts
  /** 公共调度策略：主节点保存，从节点同步缓存。 */
  readonly policy: SchedulerPolicyService
  /** 未配置 scheduler.decision 时为 null，此时不能用 auto 派发，也不做失败判定。 */
  readonly scheduler: AutoScheduler | null
  readonly #judging = new Set<string>()
  readonly #skillCache = new Map<string, { at: number; items: Loose[] }>()
  readonly #skillFlights = new Map<string, Promise<Loose[]>>()
  #stats?: { at: number; byRef: Map<string, TaskStats7d> }

  constructor(ports: DispatchPorts) {
    this.#p = ports
    const { config, store, node, peer, models, hosts } = ports
    this.policy = new SchedulerPolicyService({
      store,
      topology: () => config.topology,
      rpc: (target, method, params, signal) => peer.rpc(target, method, params, signal),
      catalog: () => this.catalog(),
      modelsFor: (ref) => models.modelsFor(ref) as { id: string; modelKey?: string | null }[],
      pluginNames: () => hosts.names(),
      validatePolicy: validateSchedulerPolicy,
      clock: ports.policyClock,
      diagnose: ports.diagnose,
      signal: ports.signal,
    })
    const decision = this.#decision
    this.scheduler = decision
      ? new AutoScheduler({
          policy: () => this.policy.requireSnapshot(),
          client: createDecisionClient(decision, ports.decisionFetch),
          store,
          modelsFor: (ref) => models.modelsFor(ref),
          liveModelsFor: (ref, signal) => models.liveModelsFor(ref, signal),
          quotaFor: (ref) => models.quotaFor(ref),
          cooldownFor: (ref, model) => models.cooldownFor(ref, model),
          agentsInfo: (refs) => this.agentsInfo(refs),
          skillsFor: (ref) => this.skillsFor(ref),
          stats7d: (ref) => this.stats7d(ref),
          platformFor: (ref) => {
            const name = ref.split('/')[0]
            return node.isLocal(name) ? process.platform : (node.peer(name)?.[1].platform ?? 'unknown')
          },
        })
      : null
  }

  get #decision(): DecisionConfig | undefined {
    return (this.#p.config.scheduler as Loose | undefined)?.decision
  }

  // 候选信息 ---------------------------------------------------------------

  /** 候选的在线状态与能力：本机现查，其他节点取目录缓存。 */
  async agentsInfo(refs: string[]): Promise<Record<string, AgentInfo>> {
    const { node, directory, signal } = this.#p
    const describe = (agent: Loose, online: boolean | null, status: string): AgentInfo => ({
      online,
      status,
      modelSelection: agent.capabilities?.modelSelection === true,
      effortSelection: agent.capabilities?.effortSelection === true,
    })
    return Object.fromEntries(
      await Promise.all(
        refs.map(async (ref): Promise<[string, AgentInfo]> => {
          const id = node.localId(ref)
          if (id !== null) {
            const agent = (await directory.local(id, signal)) as Loose
            return [ref, describe(agent, agent.online, agent.status)]
          }
          const [name, short] = ref.split('/')
          const key = node.peer(name)?.[0]
          const cached = key ? directory.cache.get(key) : undefined
          const agent = ((cached?.agents ?? []) as Loose[]).find((item) => item.agentRef?.agentId === short)
          if (!agent) return [ref, { online: null, status: 'unknown', modelSelection: false }]
          return [ref, cached?.status === 'unreachable' ? describe(agent, null, 'unreachable') : describe(agent, agent.online, agent.status)]
        }),
      ),
    )
  }

  /** 已同步到该 Agent 的技能；`节点/*` 查节点自己的副本。 */
  async skillsFor(ref: string): Promise<AgentSkill[]> {
    const { node, observation } = this.#p
    const [name, agent] = ref.split('/')
    const local = node.localId(ref) !== null
    const peer = local ? undefined : node.peer(name)
    if (!local && !peer) return []
    const items: Loose[] = peer ? await this.#peerSkills(peer[0]) : (((await observation.local('skills')) as Loose).items ?? [])
    const nodeId = peer ? peer[0] : node.nodeId
    const alias = peer ? peer[1].alias : node.alias
    const targets = [`${alias}/${agent}`, `${nodeId}/${agent}`]
    return items
      .filter(
        (skill) =>
          typeof skill.name === 'string' &&
          Array.isArray(skill.distributions) &&
          skill.distributions.some((d: Loose) => d.status === 'synced' && d.targetNodeId === nodeId && targets.includes(d.targetAgentId)),
      )
      .map((skill) => ({ name: skill.name, description: typeof skill.description === 'string' ? skill.description : '' }))
  }
  /** 其他节点的技能按目录同步间隔刷新，并发查询合并。 */
  async #peerSkills(key: string): Promise<Loose[]> {
    const cached = this.#skillCache.get(key)
    if (cached && Date.now() - cached.at < this.#p.directory.intervalMs) return cached.items
    const running = this.#skillFlights.get(key)
    if (running) return running
    const flight = this.#fetchSkills(key)
      // 失败沿用上次的数据，并同样记时，避免每次分派都重试不可达的节点。
      .catch(() => cached?.items ?? [])
      .then((items) => {
        this.#skillCache.set(key, { at: Date.now(), items })
        return items
      })
      .finally(() => this.#skillFlights.delete(key))
    this.#skillFlights.set(key, flight)
    return flight
  }
  async #fetchSkills(key: string): Promise<Loose[]> {
    const { observation, directory, signal } = this.#p
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(directory.nodeTimeoutMs)])
    const result = (await observation.peer(key, 'skills', {}, bounded)) as Loose
    ensure(Array.isArray(result?.items), 'Invalid skills observation')
    return result.items
  }

  /** 近 7 天成败：本机 Agent 统计全部来源的任务，其他节点的只统计本节点发出的委派。 */
  stats7d(ref: string): TaskStats7d | null {
    if (!this.#stats || Date.now() - this.#stats.at > TASK_STATS_CACHE_MS) this.#stats = { at: Date.now(), byRef: this.#collectStats() }
    return this.#stats.byRef.get(ref) ?? null
  }
  #collectStats(): Map<string, TaskStats7d> {
    const { store, node, config, delegations } = this.#p
    const since = Date.now() - TASK_STATS_WINDOW_MS
    const byRef = new Map<string, TaskStats7d>()
    const add = (ref: string, state: unknown, count = 1) => {
      const stats = byRef.get(ref) ?? { total: 0, completed: 0, failed: 0 }
      stats.total += count
      if (state === S.COMPLETED) stats.completed += count
      else if (state === S.FAILED || state === S.REJECTED) stats.failed += count
      byRef.set(ref, stats)
    }
    for (const [agent, states] of store.taskStatsSince(since)) for (const [state, count] of Object.entries(states)) add(node.ref(agent), state, count)
    for (const d of delegations.since(since)) {
      if (!d.target?.agentId || d.target.nodeId === node.nodeId) continue
      const name = (config.peers[d.target.nodeId] as Loose | undefined)?.alias ?? d.target.nodeId
      add(`${name}/${d.target.agentId}`, d.task?.status?.state ?? (d.phase === 'error' ? S.FAILED : undefined))
    }
    return byRef
  }

  /** 全部节点名与 Agent 引用，每个节点的 id 与别名各列一份；用来检查策略里写的名字是否存在。 */
  catalog(): { nodes: string[]; agents: { ref: string; plugin: string | null }[] } {
    const { config, node, directory } = this.#p
    const nodes = new Set<string>()
    const agents = new Map<string, string | null>()
    const add = (names: unknown[], id: string, plugin: unknown) => {
      for (const name of names) if (!agents.has(`${name}/${id}`)) agents.set(`${name}/${id}`, typeof plugin === 'string' ? plugin : null)
    }
    const own = [node.alias, node.nodeId].filter((name): name is string => typeof name === 'string' && name.length > 0)
    for (const name of own) nodes.add(name)
    for (const [id, agent] of Object.entries(config.agents as Record<string, Loose>)) add(own, id, agent.plugin)
    for (const [key, { alias }] of Object.entries(config.peers as Record<string, Loose>)) {
      const names = typeof alias === 'string' && alias ? [key, alias] : [key]
      for (const name of names) nodes.add(name)
      for (const agent of (directory.cache.get(key)?.agents ?? []) as Loose[])
        if (typeof agent?.agentRef?.agentId === 'string') add(names, agent.agentRef.agentId, agent.plugin)
    }
    return { nodes: [...nodes], agents: [...agents].map(([ref, plugin]) => ({ ref, plugin })) }
  }

  // 失败判定 ---------------------------------------------------------------

  /** 后台判定本机任务的失败原因并按结果冷却，结论写回任务；判定不成时只记诊断。 */
  judgeFailedTask(taskId: string): void {
    const { store, node, config, models, diagnose } = this.#p
    const client = this.scheduler?.client
    if (!client || this.#judging.has(taskId)) return
    const row = store.task(taskId)
    if (!row) return
    const { metadata, status } = row.value as unknown as Loose
    // 守护停机打断的任务不是任务或宿主的错，不判。
    if (metadata?.failureJudgement || metadata?.failureCode === 'INTERRUPTED') return
    const parts: unknown = status?.message?.parts
    this.#judging.add(taskId)
    void judgeFailure(
      {
        client,
        quota: models.quota,
        modelsFor: (ref) => models.modelsFor(ref),
        currentQuota: (ref) => models.quotaFor(ref),
        refreshQuota: (ref) => models.quota.getQuota(ref, config.agents[row.agent], { force: true }),
      },
      {
        ref: node.ref(row.agent),
        model: metadata?.mesh?.requestedModel?.id ?? metadata?.mesh?.selectedModel?.id ?? null,
        message: Array.isArray(parts) ? parts.map((part: Loose) => (typeof part?.text === 'string' ? part.text : '')).join('\n') : '',
        hostError: metadata?.hostError ?? null,
      },
    )
      .then((judgement) => this.#p.engine.annotate(taskId, { failureJudgement: judgement }))
      .catch(diagnose)
      .finally(() => this.#judging.delete(taskId))
  }

  // 策略与记录 -------------------------------------------------------------

  #policyView(): Loose {
    const view = this.policy.view()
    const policy = (view?.policy ?? {}) as Loose
    return {
      rules: policy.rules ?? [],
      preference: policy.preference ?? '',
      nodes: policy.nodes ?? {},
      agents: policy.agents ?? {},
      models: policy.models ?? {},
      exclude: policy.exclude ?? [],
      version: view?.version ?? null,
      updatedAt: view?.updatedAt ?? null,
      source: view?.source ?? 'cache',
      syncedAt: view?.syncedAt ?? null,
    }
  }
  /** 控制台用：公共策略加本机决策端点的配置情况；密钥只说明有没有。 */
  describe(): Loose {
    const { node, config } = this.#p
    const decision = this.#decision
    return {
      nodeId: node.nodeId,
      alias: node.alias,
      decision: decision
        ? {
            configured: true,
            endpoint: decision.endpoint,
            model: decision.model,
            timeoutMs: decision.timeoutMs,
            hasKey: Boolean(resolveEnvRef(decision.apiKey)),
          }
        : { configured: false, hasKey: false },
      cooldownSeconds: (config.scheduler as Loose | undefined)?.cooldownSeconds ?? 240,
      ...this.#policyView(),
    }
  }
  /** 给派发方自己选执行者用：公共策略，以及每个可派目标已有的技能。 */
  async forCaller(scope: Scope): Promise<Loose> {
    const view = this.#policyView()
    const refs = this.#p.delegations.availableTargets(scope).filter((ref) => !view.exclude.includes(ref))
    const skills = await Promise.all(refs.map(async (ref) => [ref, (await this.skillsFor(ref)).map((skill) => skill.name)]))
    return { ...view, skills: Object.fromEntries(skills) }
  }
  /** 当前策略文档；只有主节点知道是谁改的。 */
  show(): Loose {
    const view = this.policy.view()
    const doc = this.#p.store.get('scheduler-policy', 'current') as Loose | undefined
    return {
      version: view?.version ?? null,
      updatedAt: view?.updatedAt ?? null,
      source: view?.source ?? 'cache',
      syncedAt: view?.syncedAt ?? null,
      ...(doc?.updatedBy !== undefined ? { updatedBy: doc.updatedBy } : {}),
      ...(doc?.note !== undefined ? { note: doc.note } : {}),
      policy: view?.policy ?? { rules: [], preference: '', nodes: {}, agents: {}, models: {}, exclude: [] },
    }
  }
  history(): Loose {
    return this.policy.history()
  }
  set({ policy, note }: Loose): Loose {
    return this.policy.set(policy, { by: this.#p.node.operator, ...(note !== undefined ? { note } : {}) })
  }
  rollback({ version }: Loose): Loose {
    return this.policy.rollback(version, { by: this.#p.node.operator })
  }

  /** 决策记录；source 可以是其他节点的副本。 */
  records(params: Loose, source: { store: Store; node: NodeIdentity }): Loose {
    const { delegations } = this.#p
    return dispatchRecords(source, params, {
      delegation: (id) => delegations.record(id, source.store),
      disposition: (record) => delegations.envelope(record).disposition,
    })
  }
}
