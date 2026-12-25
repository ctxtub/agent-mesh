/**
 * 模型目录、额度与冷却。本机 Agent 由这里查询宿主并定期刷新；
 * 其他节点的数据由所属节点上报，这里只读取和缓存，不代为探测。
 */
import { join } from 'node:path'
import type { EnvironmentAuthorization, LocalQuotaRefresh, ModelCatalogSource, QuotaProbeRow } from '@agent-mesh/contracts/planes'
import type { AgentDirectory, Delegations } from '@agent-mesh/delegation'
import type { HostLookup } from '@agent-mesh/host'
import type { NodeInfo } from '@agent-mesh/host/node'
import type { MeshConfig } from '@agent-mesh/infra/config'
import { ensure } from '@agent-mesh/kernel/errors'
import { CatalogManager } from './catalog.ts'
import { ModelMetaSource } from './pricing.ts'
import { type CooldownEntry, pickCooldown, QuotaManager } from './quota.ts'
import { ChannelRefresh, type RefreshClock } from './refresh.ts'
import { RemoteChannels } from './remote.ts'

type Loose = Record<string, any>

/** 对方任务进入终态后先刷新自己的额度，留出探测时间再去拉取。 */
const REMOTE_SETTLE_MS = 15000

export interface ModelsPorts {
  config: MeshConfig
  node: NodeInfo
  drivers: ReadonlyMap<string, any>
  directory: AgentDirectory
  delegations: Delegations
  hosts: HostLookup
  quotaRows?: Record<string, QuotaProbeRow>
  clock?: RefreshClock
  /** 读取另一个节点的观察段；节点离线时抛错。 */
  observe(key: string, section: string): Promise<unknown>
  signal: AbortSignal
  diagnose(error: unknown): void
}

export class ModelsService {
  readonly #p: ModelsPorts
  readonly modelMeta: ModelMetaSource
  readonly catalog: CatalogManager
  readonly quota: QuotaManager
  readonly remote: RemoteChannels
  readonly channelRefresh: ChannelRefresh
  /** 只发起、不接单的 Agent：模型目录仅供控制台查看，不参与选型。 */
  readonly #callerCatalog: CatalogManager
  readonly #callerSources = new Map<string, ModelCatalogSource>()
  readonly #quotaRefreshers = new Map<string, LocalQuotaRefresh>()
  #channelFlight?: Promise<void>
  #remoteFlight?: Promise<void>
  #lastChannelSync = 0
  #lastRemoteSync = 0

  constructor(ports: ModelsPorts) {
    this.#p = ports
    const { config, node, hosts } = ports
    const channel = (config.channel ?? {}) as Loose
    this.modelMeta = new ModelMetaSource({ ...channel.modelMeta, ...(config.stateDir ? { cachePath: join(config.stateDir, 'models-dev.json') } : {}) })
    this.catalog = new CatalogManager({
      ...channel,
      localNodes: [node.alias, node.nodeId],
      metaSource: this.modelMeta,
      modelQuotaScope: (id: string, model: { id: string; name?: string }) => {
        const agent = this.#agent(id)
        return agent ? (hosts.get(agent.plugin).modelQuotaScope?.(model, agent) ?? null) : null
      },
    })
    this.#callerCatalog = new CatalogManager({ metaSource: this.modelMeta })
    const byPlugin = new Map<string, Record<string, Loose>>()
    for (const [id, agent] of Object.entries(config.agents as Record<string, Loose>)) {
      const plugin = hosts.get(agent.plugin)
      const source = plugin.inbound === false ? plugin.observeModels?.(agent) : undefined
      if (source) this.#callerSources.set(id, source)
      byPlugin.set(agent.plugin, { ...byPlugin.get(agent.plugin), [node.ref(id)]: agent })
    }
    this.quota = new QuotaManager({
      ...channel,
      cooldownSeconds: (config.scheduler as Loose | undefined)?.cooldownSeconds,
      quotaRows: ports.quotaRows,
      onStale: (ref: string) => {
        const id = node.localId(ref)
        if (id !== null) this.#quotaRefreshers.get(this.#agent(id)?.plugin)?.stale(node.ref(id))
      },
    })
    for (const [name, agents] of byPlugin) {
      const refresher: LocalQuotaRefresh | undefined = hosts.get(name).quotaRefresh?.({
        stateDir: config.stateDir,
        node: node.name,
        config,
        agents,
        signal: ports.signal,
        invalidate: (ref: string) => this.quota.invalidate(ref),
        diagnose: (message: string) => ports.diagnose({ message }),
      })
      if (refresher) this.#quotaRefreshers.set(name, refresher)
    }
    this.channelRefresh = new ChannelRefresh(ports.diagnose, ports.clock)
    this.remote = new RemoteChannels({
      nodes: () => node.peers(),
      observe: (target, section) => ports.observe(target.nodeId, section),
      intervalMs: channel.remoteSyncIntervalMs,
      now: ports.clock?.now,
      diagnose: ports.diagnose,
    })
  }

  #agent(id: string): Loose | undefined {
    return this.#p.config.agents?.[id]
  }

  // 刷新 -------------------------------------------------------------------

  start(): void {
    for (const refresher of this.#quotaRefreshers.values()) refresher.start()
    this.refreshDue()
  }
  /** 到期的同步在后台补一次，不等待结果；首次调用立即同步。 */
  refreshDue(): void {
    const now = Date.now()
    if (now - this.#lastRemoteSync >= this.remote.intervalMs) this.syncRemote().catch(this.#p.diagnose)
    if (now - this.#lastChannelSync >= this.catalog.syncIntervalMs) this.syncChannel().catch(this.#p.diagnose)
  }
  async close(): Promise<void> {
    this.channelRefresh.close()
    await Promise.all([...this.#quotaRefreshers.values()].map((refresher) => refresher.close()))
  }

  /** 同步本机的模型目录、官方元数据和额度；进行中时共用同一轮，单项失败保留旧数据。 */
  syncChannel(): Promise<void> {
    if (this.#channelFlight) return this.#channelFlight
    this.#lastChannelSync = Date.now()
    const agents = this.#p.node.agents()
    const run = Promise.allSettled([
      ...[...this.#p.drivers.keys()].map((id) => this.syncAgentModels(id)),
      ...[...this.#callerSources].map(([id, source]) => this.channelRefresh.models(id, () => this.#callerCatalog.syncAgent(id, source))),
      this.modelMeta.sync(),
      this.quota.allQuotas(Object.keys(agents), agents, { force: true }),
    ]).then(() => {
      this.#channelFlight = undefined
    })
    this.#channelFlight = run
    return run
  }
  syncAgentModels(id: string): Promise<void> {
    const driver = this.#p.drivers.get(id)
    if (typeof driver?.models !== 'function') return Promise.resolve()
    return this.channelRefresh.models(id, () => this.catalog.syncAgent(id, driver))
  }
  /** 拉取其他节点上报的模型与额度；进行中时共用同一轮。 */
  syncRemote(): Promise<void> {
    if (this.#remoteFlight) return this.#remoteFlight
    this.#lastRemoteSync = Date.now()
    const run = this.remote.refresh().finally(() => {
      this.#remoteFlight = undefined
    })
    this.#remoteFlight = run
    return run
  }
  /** 本机 Agent 刚用过额度：后台重新探测，短时间内的多次触发合并。 */
  refreshQuota(id: string): void {
    this.channelRefresh.trigger(`quota:${id}`, () => this.quota.getQuota(this.#p.node.ref(id), this.#agent(id), { force: true }))
  }
  /** 其他节点的 Agent 刚结束一次委派：稍后提前拉取它所属节点的额度。 */
  refreshRemoteQuota(ref: unknown): void {
    const { node } = this.#p
    if (typeof ref !== 'string' || node.localId(ref) !== null) return
    const name = ref.split('/')[0]
    const peer = node.peers().find((item) => item.alias === name || item.nodeId === name)
    if (peer) this.channelRefresh.trigger(`remote:${peer.nodeId}`, () => this.remote.refresh(peer.nodeId), REMOTE_SETTLE_MS)
  }

  // 查询 -------------------------------------------------------------------

  /** 选型过滤用的冷却：本节点记下的，加上所属节点同步来的。 */
  cooldownFor(ref: string, model?: string): CooldownEntry | null {
    const { node, directory } = this.#p
    const id = node.localId(ref)
    const canonical = id === null ? ref : node.ref(id)
    const entries = this.quota.cooldownsOf(canonical)
    if (canonical !== ref) entries.push(...this.quota.cooldownsOf(ref))
    if (id === null) entries.push(...((directory.remoteCooldowns(ref) ?? []) as CooldownEntry[]))
    return pickCooldown(entries, model)
  }

  async quotaFor(ref: string): Promise<Loose> {
    const { node } = this.#p
    const id = node.localId(ref)
    const canonical = id === null ? ref : node.ref(id)
    const cooling = [ref, canonical].find((key) => this.quota.isCoolingDown(key))
    if (cooling) return { ...(await this.quota.getQuota(cooling)), source: 'local', node: ref.includes('/') ? ref.split('/')[0] : node.name }
    if (id === null) return this.remote.quota(ref)
    return { ...(await this.quota.getQuota(canonical, this.#agent(id))), source: 'local', node: node.name }
  }
  async quotaList(): Promise<{ quotas: Record<string, Loose> }> {
    const refs = new Set([
      ...Object.keys(this.#p.node.agents()),
      ...this.#p.directory.remoteRefs(),
      ...Object.entries(this.remote.snapshot()).flatMap(([alias, view]) => Object.keys(view.quotas ?? {}).map((ref) => `${alias}/${ref.split('/').at(-1)}`)),
    ])
    return { quotas: Object.fromEntries(await Promise.all([...refs].map(async (ref) => [ref, await this.quotaFor(ref)]))) }
  }
  /** 本机全部 Agent 的额度（可用缓存）。 */
  localQuotas(): Promise<Loose> {
    const agents = this.#p.node.agents()
    return this.quota.allQuotas(Object.keys(agents), agents)
  }

  modelsFor(ref: string): Loose[] {
    const { node } = this.#p
    if (node.localId(ref) === null) return this.remote.models(ref).models
    return this.catalog.list({ agent: ref }).map((model) => ({
      ...model,
      source: 'local',
      node: node.name,
      ref,
      stale: Date.now() - model.updatedAt > 3 * this.catalog.syncIntervalMs,
    }))
  }
  /** 直接向宿主查询当前模型清单，不写入目录缓存。 */
  async liveModelsFor(ref: string, signal: AbortSignal): Promise<Loose[]> {
    const { node, drivers, delegations, hosts } = this.#p
    const local = node.localId(ref)
    const agent = local ?? ref.split('/')[1]
    const result = (
      local === null
        ? await delegations.rpc({ target: delegations.resolve(ref), scope: 'scheduler' }, 'mesh.models.list', {}, signal)
        : await drivers.get(local)?.models()
    ) as Loose
    signal.throwIfAborted()
    ensure(Array.isArray(result?.models), 'Invalid live model catalog')
    const remotePlugin = local === null ? this.#remotePlugin(ref) : undefined
    const cached = local === null ? this.modelsFor(ref) : []
    return result.models.map((model: Loose) => {
      const normalized = this.catalog.normalizeModel(model, agent)
      if (local === null)
        normalized.quotaScope =
          hosts.get(remotePlugin ?? '')?.modelQuotaScope?.(normalized) ??
          cached.find((entry) => entry.id === normalized.id && entry.provider === normalized.provider)?.quotaScope ??
          null
      return this.catalog.withMeta(normalized)
    })
  }
  #remotePlugin(ref: string): string | undefined {
    const [name, id] = ref.split('/')
    const key = this.#p.node.peer(name)?.[0]
    const agents = (key ? this.#p.directory.cache.get(key)?.agents : undefined) as Loose[] | undefined
    const plugin = agents?.find((agent) => agent.agentRef?.agentId === id)?.plugin
    return typeof plugin === 'string' ? plugin : undefined
  }

  /** 全网模型目录与各节点的同步情况。 */
  channelList(): Loose {
    const { node } = this.#p
    const local = this.catalog.snapshot()
    const remote = this.remote.snapshot()
    const models = [
      ...local.models.map((model) => ({ ...model, source: 'local', node: node.name, ref: node.ref(model.channelAgent) })),
      ...Object.entries(remote).flatMap(([alias, view]) =>
        [...new Set((view.models ?? []).map((model) => model.channelAgent))].flatMap((id) => this.remote.models(`${alias}/${id}`).models),
      ),
    ]
    return {
      ...local,
      total: models.length,
      models,
      remote: Object.fromEntries(
        Object.entries(remote).map(([alias, view]) => [
          alias,
          { ok: view.ok, fetchedAt: view.fetchedAt, stale: view.stale, ...(view.error ? { error: view.error } : {}) },
        ]),
      ),
    }
  }
  /** 本机模型目录，供其他节点拉取和控制台查看。 */
  snapshot(): Loose {
    return {
      ...this.catalog.snapshot(),
      ...this.catalog.observedCatalogs(),
      ...(this.#callerSources.size
        ? { callerModels: Object.fromEntries([...this.#callerSources.keys()].map((id) => [id, this.#callerCatalog.list({ agent: id })])) }
        : {}),
    }
  }

  /** 本机宿主账号的授权状态：同一凭据只查一次，另加额度刷新器自己的授权。 */
  authorizations(): EnvironmentAuthorization[] {
    const { config, hosts } = this.#p
    if (!config.stateDir) return []
    const observed = new Map<string, EnvironmentAuthorization>()
    for (const agent of Object.values(config.agents as Record<string, Loose>))
      for (const credential of hosts.get(agent.plugin)?.credentials?.(agent, process.env) ?? [])
        if (credential.observe && !observed.has(credential.id)) observed.set(credential.id, credential.observe(config.stateDir))
    return [...observed.values(), ...[...this.#quotaRefreshers.values()].flatMap((refresher) => refresher.authorizations())]
  }
}
