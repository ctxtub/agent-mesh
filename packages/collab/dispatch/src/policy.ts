/**
 * 公共调度策略：主节点保存文档和全部历史版本，从节点每 60 秒同步为只读缓存。
 * 同步失败沿用已有缓存；从节点从未同步过时，决策前直接拒绝，不用空策略兜底。
 */
import type { MeshTopology } from '@agent-mesh/infra/config'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import { type RefreshClock, systemClock } from '@agent-mesh/models'
import type { Store } from '@agent-mesh/store'
import type { NormalizedSchedulerPolicy, SchedulerAgentPolicyEntry } from './config.ts'

type Loose = Record<string, any>
type Timer = ReturnType<typeof setTimeout>

/** 策略文档形状：current 与每个版本快照同款（version 从 1 递增，updatedAt ISO）。 */
interface PolicyDoc {
  version: number
  policy: NormalizedSchedulerPolicy
  updatedAt: string
  updatedBy: string
  note?: string
}

/** 从节点同步缓存形状：保留主节点 version/updatedAt，syncedAt 记最近一次成功写入时间。 */
interface PolicyCache {
  version: number
  policy: NormalizedSchedulerPolicy
  updatedAt: string | null
  syncedAt: string
}

const SYNC_INTERVAL_MS = 60000

/** 所有节点共用条目的键前缀：`*\/<agentId>`。 */
const SHARED_NODE = '*'

/**
 * 某个 Agent（ref = `节点/agentId`）的有效策略条目：先取共用条目
 * `*\/<agentId>`，再用精确键 `节点/agentId` 已写出的字段逐个覆盖（info、preference、
 * autoModels、autoEffort、creditLimits 都按字段覆盖，精确键没写的字段沿用共用条目）。两者都没有时返回 undefined。
 */
export function agentPolicyFor(
  policy: { agents?: Record<string, SchedulerAgentPolicyEntry> } | null | undefined,
  ref: string,
): SchedulerAgentPolicyEntry | undefined {
  const agents = policy?.agents
  if (!agents) return undefined
  const slash = ref.indexOf('/')
  const shared = slash > 0 ? agents[`${SHARED_NODE}${ref.slice(slash)}`] : undefined
  const exact = agents[ref]
  if (!shared) return exact
  if (!exact) return shared
  const merged: SchedulerAgentPolicyEntry = { ...shared }
  for (const [field, value] of Object.entries(exact)) if (value !== undefined) merged[field] = value
  return merged
}

export interface SchedulerPolicyPorts {
  /** KV 仓储面：current/versions/cache 三个桶。 */
  store: Pick<Store, 'get' | 'put' | 'all'>
  /** 本节点拓扑角色：primary|standalone 持有权威文档，secondary 走缓存。 */
  topology: () => MeshTopology | undefined
  /** 向主节点查询。 */
  rpc: (target: string, method: string, params: Loose, signal?: AbortSignal) => Promise<unknown>
  /** 目录：本机 + 已知对端；nodes 为节点名全集（alias/nodeId/peer key），agents 为 {ref:'<node>/<agent>', plugin}。 */
  catalog: () => { nodes: string[]; agents: { ref: string; plugin: string | null }[] }
  /** 当前模型目录（warnings 用）。 */
  modelsFor?: (ref: string) => { id: string; modelKey?: string | null }[]
  /** 已注册宿主插件名（warnings 用）。 */
  pluginNames: () => readonly string[]
  /** 策略形状校验，写入与同步共用。 */
  validatePolicy: (input: unknown, label?: string) => NormalizedSchedulerPolicy
  clock?: RefreshClock
  /** 同步失败等异常只走这里，不抛出。 */
  diagnose: (error: unknown) => void
  signal?: AbortSignal
}

export class SchedulerPolicyService {
  private readonly store: SchedulerPolicyPorts['store']
  private readonly ports: SchedulerPolicyPorts
  private readonly time: RefreshClock
  private lastContact = 0
  private timer: Timer | null = null
  private running = false
  private syncing?: Promise<void>

  constructor(ports: SchedulerPolicyPorts) {
    this.ports = ports
    this.store = ports.store
    this.time = ports.clock ?? systemClock
  }

  private secondary(): boolean {
    return this.ports.topology()?.role === 'secondary'
  }

  private ensureHosted(): void {
    ensure(!this.secondary(), 'Scheduler policy is hosted by the primary', -32004)
  }

  private current(): PolicyDoc | undefined {
    return this.store.get('scheduler-policy', 'current') as PolicyDoc | undefined
  }

  private cache(): PolicyCache | undefined {
    return this.store.get('scheduler-policy-cache', 'current') as PolicyCache | undefined
  }

  /** 决策用的策略和版本；未设置或未同步时抛错。 */
  requireSnapshot(): { policy: NormalizedSchedulerPolicy; version: number } {
    const view = this.view()
    if (view?.policy) return { policy: view.policy, version: view.version }
    if (this.secondary()) throw new MeshError(-32004, 'Scheduler policy not synced from primary')
    throw new MeshError(-32004, 'Scheduler policy is not set; use agent-mesh policy set on the primary')
  }

  /** 观察/命令用视图：主/独立节点恒有（无文档时 version 0、policy null），从节点为缓存视图或 null。 */
  view(): Loose | null {
    if (this.secondary()) {
      const cache = this.cache()
      if (!cache) return null
      return {
        version: cache.version,
        updatedAt: cache.updatedAt ?? null,
        policy: cache.policy,
        source: 'cache',
        syncedAt: new Date(Math.max(this.lastContact, Date.parse(cache.syncedAt))).toISOString(),
      }
    }
    const doc = this.current()
    if (!doc) return { version: 0, updatedAt: null, policy: null, source: 'primary' }
    return { version: doc.version, updatedAt: doc.updatedAt, policy: doc.policy, source: 'primary' }
  }

  /** 服务 mesh.scheduler.policy.read：sinceVersion 与当前版本一致返回 {unchanged:true}。 */
  read(params: Loose = {}): Loose {
    this.ensureHosted()
    const since = params.sinceVersion
    if (since !== undefined) ensure(Number.isSafeInteger(since) && (since as number) >= 0, 'sinceVersion must be a non-negative integer')
    const doc = this.current()
    const version = doc?.version ?? 0
    if (since !== undefined && since === version) return { unchanged: true, version }
    return { version, policy: doc?.policy ?? null, updatedAt: doc?.updatedAt ?? null }
  }

  /** 版本历史（仅主/独立节点），按版本倒序。 */
  history(): Loose {
    this.ensureHosted()
    const items = (this.store.all('scheduler-policy-versions') as PolicyDoc[]).sort((a, b) => b.version - a.version)
    return { items }
  }

  /** 主节点写入：校验失败整体拒绝；成功后版本 +1。 */
  set(policy: unknown, options: { by: string; note?: string }): Loose {
    this.ensureHosted()
    const normalized = this.ports.validatePolicy(policy)
    const note = options.note === undefined ? undefined : str(options.note, 'note', 500)
    return this.write(normalized, options.by, note)
  }

  /** 回滚：把指定版本快照作为新版本写入（version 继续递增，历史不改）。 */
  rollback(version: unknown, options: { by: string }): Loose {
    this.ensureHosted()
    ensure(Number.isSafeInteger(version) && (version as number) >= 1, 'version must be a positive integer')
    const snap = this.store.get('scheduler-policy-versions', String(version)) as PolicyDoc | undefined
    ensure(snap, 'Scheduler policy version not found', -32001)
    return this.write((snap as PolicyDoc).policy, options.by, `rollback to v${version}`)
  }

  private write(policy: NormalizedSchedulerPolicy, by: string, note?: string): Loose {
    const version = (this.current()?.version ?? 0) + 1
    const updatedAt = new Date().toISOString()
    const doc: PolicyDoc = { version, policy, updatedAt, updatedBy: by, ...(note !== undefined ? { note } : {}) }
    const warnings = this.warnings(policy)
    this.store.put('scheduler-policy-versions', String(version), doc)
    this.store.put('scheduler-policy', 'current', doc)
    return { version, updatedAt, warnings }
  }

  /** 非阻塞提示：目录中不存在的节点/Agent 引用，与文本提及但无 Agent 承载的宿主名。 */
  private warnings(policy: NormalizedSchedulerPolicy): string[] {
    const warnings: string[] = []
    const catalog = this.ports.catalog()
    const nodes = new Set(catalog.nodes)
    const refs = new Set(catalog.agents.map((a) => a.ref))
    for (const key of Object.keys(policy.nodes)) if (!nodes.has(key)) warnings.push(`policy.nodes["${key}"] names an unknown node`)
    for (const [ref, entry] of Object.entries(policy.agents)) {
      // `*/<agentId>` 共用条目：任一节点有该 agentId 即视为存在；模型目录按所有匹配 Agent 合并。
      const matched = ref.startsWith(`${SHARED_NODE}/`) ? [...refs].filter((r) => r.endsWith(ref.slice(SHARED_NODE.length))) : refs.has(ref) ? [ref] : []
      if (!matched.length) warnings.push(`policy.agents["${ref}"] names an unknown agent`)
      const named = [
        ...(entry.autoModels ?? []).map((id) => ['autoModels', id]),
        ...(entry.creditLimits ?? []).flatMap((limit) => limit.models.map((id) => ['creditLimits', id])),
      ]
      if (!named.length) continue
      const models = matched.flatMap((r) => this.ports.modelsFor?.(r) ?? [])
      // 目录为空（远端目录尚未缓存，如刚重启）时无从核对，不提示。
      if (!models.length) continue
      const unknown = named.filter(([, id]) => !models.some((model) => model.id === id || model.modelKey === id))
      for (const text of new Set(unknown.map(([field, id]) => `policy.agents["${ref}"].${field} entry "${id}" names an unknown model`))) warnings.push(text)
    }
    for (const entry of policy.exclude) {
      const ref = entry.split('/').slice(0, 2).join('/')
      if (!refs.has(ref)) warnings.push(`policy.exclude entry "${entry}" names an unknown agent`)
    }
    const text = `${policy.rules.join('\n')}\n${policy.preference}`
    const hosted = new Set(catalog.agents.map((a) => a.plugin).filter((p): p is string => typeof p === 'string'))
    for (const name of this.ports.pluginNames()) {
      const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Za-z0-9_-])`, 'i')
      if (re.test(text) && !hosted.has(name)) warnings.push(`policy text mentions plugin "${name}" but no agent in the directory uses it`)
    }
    return warnings
  }

  /** 仅从节点：立即同步一次，随后每 60 秒续排（完成后再排下一次）。 */
  start(): void {
    if (!this.secondary() || this.running) return
    this.running = true
    void this.syncOnce()
  }

  close(): void {
    this.running = false
    if (this.timer !== null) {
      this.time.clear(this.timer)
      this.timer = null
    }
  }

  /** 单飞同步一次：失败只记诊断、沿用缓存；返回 promise 供测试 await。 */
  syncOnce(): Promise<void> {
    if (this.syncing) return this.syncing
    const run = this.doSync().finally(() => {
      this.syncing = undefined
      if (this.running) this.timer = this.time.set(() => void this.syncOnce(), SYNC_INTERVAL_MS)
    })
    this.syncing = run
    return run
  }

  private async doSync(): Promise<void> {
    const topology = this.ports.topology()
    if (topology?.role !== 'secondary') return
    const cache = this.cache()
    const params: Loose = {}
    if (cache) params.sinceVersion = cache.version
    try {
      const res = await this.ports.rpc(topology.primary, 'mesh.scheduler.policy.read', params, this.ports.signal)
      ensure(object(res), 'Scheduler policy response must be an object')
      const r = res as Loose
      if (r.unchanged === true) {
        ensure(r.version === cache?.version, 'Scheduler policy unchanged response does not match cache version')
        this.lastContact = this.time.now()
        return
      }
      ensure(Number.isSafeInteger(r.version) && (r.version as number) >= 0, 'Scheduler policy version must be a non-negative integer')
      // 第 0 版表示主节点尚未设置策略：不写缓存、不更新联系时间，已有缓存原样保留。
      if (r.version === 0) {
        this.ports.diagnose(new Error('Scheduler policy is not set on the primary'))
        return
      }
      const policy = this.ports.validatePolicy(r.policy)
      ensure(typeof r.updatedAt === 'string' || r.updatedAt === null, 'Scheduler policy updatedAt must be a string or null')
      this.lastContact = this.time.now()
      this.store.put('scheduler-policy-cache', 'current', {
        version: r.version,
        policy,
        updatedAt: r.updatedAt ?? null,
        syncedAt: new Date(this.lastContact).toISOString(),
      })
    } catch (e) {
      this.ports.diagnose(e)
    }
  }
}
