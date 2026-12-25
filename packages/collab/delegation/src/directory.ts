/**
 * Agent 目录：本机驱动的健康探测，以及其他节点目录的定时同步与陈旧降级。只观察，不执行任务。
 * 对端自报的身份按本地配置复核，不符的条目丢弃；探测失败只给出归类后的 basis，不外传异常内容。
 */
import { driverCapabilities } from '@agent-mesh/contracts/driver'
import type { NodeInfo } from '@agent-mesh/host/node'
import { ensure, object } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

export interface DirectoryPorts {
  config: Loose
  node: NodeInfo
  build?: { version: string; commit: string | null }
  drivers: ReadonlyMap<string, any>
  peer: { rpc(ref: string, method: string, params: Loose, signal?: AbortSignal): Promise<unknown> }
}

const COOLDOWN_KINDS = ['rate_limit', 'quota', 'host_fault', 'transient']

/** 对端同步来的冷却：丢弃形状不对的条目，只留需要的字段。 */
function cleanCooldowns(value: unknown): Loose[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((c: Loose) =>
    object(c) && (c.scope === 'agent' || c.scope === 'model') && COOLDOWN_KINDS.includes(c.kind as string) && Number.isFinite(c.until)
      ? [
          {
            scope: c.scope,
            ...(c.scope === 'model' && Array.isArray(c.models) ? { models: c.models.filter((m: unknown) => typeof m === 'string') } : {}),
            kind: c.kind,
            until: c.until,
            reason: typeof c.reason === 'string' ? c.reason : '',
          },
        ]
      : [],
  )
}

const activeCooldowns = (list: unknown, now = Date.now()): Loose[] => (Array.isArray(list) ? list.filter((c: Loose) => c.until > now) : [])

export class AgentDirectory {
  #build: DirectoryPorts['build']
  #config: Loose
  #node: NodeInfo
  #drivers: ReadonlyMap<string, any>
  #peer: DirectoryPorts['peer']
  #cooldowns: (id: string) => Loose[] = () => []
  intervalMs: number
  timeoutMs: number
  /** 拉取对端节点目录的超时：对端要汇总本机全部 Agent 的健康探测（各自上限 timeoutMs）再加跨节点往返，须明显大于 timeoutMs。 */
  nodeTimeoutMs: number
  maxAgeMs: number
  cache: Map<string, Loose>
  pending: Map<string, Promise<void>>
  stop: AbortController
  timer?: NodeJS.Timeout
  constructor(ports: DirectoryPorts, { intervalMs = 30000, timeoutMs = 3000, nodeTimeoutMs = 8000, maxAgeMs = 65000 } = {}) {
    this.#build = ports.build
    this.#config = ports.config
    this.#node = ports.node
    this.#drivers = ports.drivers
    this.#peer = ports.peer
    this.intervalMs = intervalMs
    this.timeoutMs = timeoutMs
    this.nodeTimeoutMs = nodeTimeoutMs
    this.maxAgeMs = maxAgeMs
    this.cache = new Map()
    this.pending = new Map()
    this.stop = new AbortController()
  }
  /** 登记本机 Agent 当前生效的冷却查询，参数为短 id。 */
  setCooldowns(cooldowns: (id: string) => Loose[]) {
    this.#cooldowns = cooldowns
  }
  /** 本机能接单的 Agent 短 id。 */
  localIds(): string[] {
    return [...this.#drivers.keys()]
  }
  start() {
    this.timer = setInterval(() => {
      void this.refresh()
    }, this.intervalMs)
    this.timer.unref?.()
    void this.refresh()
  }
  async local(id: string, signal?: AbortSignal) {
    const driver = this.#drivers.get(id)
    ensure(driver, 'Unknown receiving agent', -32004)
    const timeout = AbortSignal.timeout(this.timeoutMs),
      bounded = AbortSignal.any([this.stop.signal, timeout, ...(signal ? [signal] : [])])
    let health: Loose,
      capabilities: Loose = {},
      abort: (() => void) | undefined
    try {
      capabilities = driverCapabilities(driver)
      bounded.throwIfAborted()
      const stopped = new Promise((_, reject) => {
        abort = () => reject(bounded.reason)
        bounded.addEventListener('abort', abort, { once: true })
      })
      health = (await Promise.race([Promise.resolve().then(() => driver.health(bounded)), stopped])) as Loose
      ensure(object(health) && [true, false, null].includes(health.online as boolean | null), 'Invalid Driver health')
      ensure(health.status === undefined || ['online', 'offline', 'ready', 'unknown', 'unreachable'].includes(health.status), 'Invalid Driver status')
      if (health.status)
        ensure(
          health.online === (['online', 'ready'].includes(health.status) ? true : health.status === 'offline' ? false : null),
          'Inconsistent Driver availability',
        )
    } catch {
      health = {
        online: null,
        status: timeout.aborted ? 'unreachable' : 'unknown',
        basis: timeout.aborted ? 'health-timeout' : bounded.aborted ? 'health-canceled' : 'health-error',
      }
    } finally {
      if (abort) bounded.removeEventListener('abort', abort)
    }
    const checkedAt = new Date().toISOString()
    const { nodeId, alias } = this.#node
    const { plugin, host } = this.#config.agents[id]
    return {
      agentId: this.#node.ref(id),
      nodeId,
      agentRef: { nodeId, agentId: id },
      mesh: { nodeId, alias, ...this.#build },
      plugin,
      ...(typeof host === 'string' ? { host } : {}),
      online: health.online,
      status: health.status ?? (health.online === true ? 'online' : health.online === false ? 'offline' : 'unknown'),
      ...(typeof health.basis === 'string' ? { basis: health.basis } : {}),
      ...(typeof health.verification === 'string' ? { verification: health.verification } : {}),
      checkedAt,
      capabilities,
      cooldowns: this.#cooldowns(id),
    }
  }
  /** 本节点技能分发目标（宿主 agent 短 id，排序）：取自 skills.targets 的键，未配置时为空数组。 */
  #localSkillTargets(): string[] {
    const targets = this.#config.skills?.targets
    return targets && typeof targets === 'object' ? Object.keys(targets).sort() : []
  }
  /**
   * 各节点可用的技能分发目标：键为节点 alias 与 nodeId（指向同一集合）。
   * 本节点取自配置；对端取自缓存，缓存没有（尚未探测到）或字段缺失时值为 null，表示「未知」。
   */
  skillTargets(): Map<string, Set<string> | null> {
    const out = new Map<string, Set<string> | null>()
    const mine = new Set(this.#localSkillTargets())
    for (const name of [this.#node.nodeId, this.#node.alias]) if (name) out.set(name, mine)
    for (const [ref, p] of Object.entries(this.#config.peers ?? {}) as [string, Loose][]) {
      const list = this.cache.get(ref)?.mesh?.skillTargets
      const set = Array.isArray(list) ? new Set<string>(list.filter((x: unknown): x is string => typeof x === 'string')) : null
      out.set(ref, set)
      if (p?.alias) out.set(p.alias, set)
    }
    return out
  }
  async node(signal?: AbortSignal) {
    const { nodeId, alias } = this.#node
    return {
      mesh: {
        nodeId,
        alias,
        ...this.#build,
        skillTargets: this.#localSkillTargets(),
      },
      agents: await Promise.all(this.localIds().map((id) => this.local(id, signal))),
    }
  }
  remoteRefs(): string[] {
    return [...this.cache.entries()].flatMap(([key, entry]) => (entry.agents ?? []).map((a: Loose) => `${this.#config.peers[key].alias}/${a.agentRef.agentId}`))
  }
  /** 远端 Agent（`节点别名/Agent`）经同步得到的冷却；没有该 Agent 的缓存时返回 null。 */
  remoteCooldowns(ref: string): Loose[] | null {
    for (const [key, entry] of this.cache) {
      const alias = this.#config.peers[key]?.alias
      for (const a of (entry.agents ?? []) as Loose[])
        if (`${alias}/${a.agentRef.agentId}` === ref || `${key}/${a.agentRef.agentId}` === ref) return activeCooldowns(a.cooldowns)
    }
    return null
  }
  observe(ref: string): Promise<void> {
    const pending = this.pending.get(ref)
    if (pending) return pending
    const p = this.#config.peers[ref]
    if (!p?.baseUrl) return Promise.resolve()
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(this.nodeTimeoutMs)])
    const operation = (async () => {
      let entry: Loose
      const old = this.cache.get(ref)
      try {
        const value = (await this.#peer.rpc(ref, 'mesh.node.agents', {}, signal)) as Loose
        ensure(object(value) && object(value.mesh) && value.mesh.nodeId === ref && Array.isArray(value.agents), 'Node status identity mismatch')
        const mesh = {
          nodeId: ref,
          alias: p.alias,
          ...(typeof value.mesh.version === 'string' ? { version: value.mesh.version } : {}),
          ...(typeof value.mesh.commit === 'string' || value.mesh.commit === null ? { commit: value.mesh.commit } : {}),
          ...(Array.isArray(value.mesh.skillTargets) ? { skillTargets: value.mesh.skillTargets.filter((x: unknown) => typeof x === 'string') } : {}),
        }
        const agents: Loose[] = []
        const ids = new Set<string>()
        for (const item of value.agents) {
          if (!object(item) || !object(item.agentRef) || !object(item.mesh) || !object(item.capabilities) || typeof item.plugin !== 'string') continue
          const v = item as Loose
          const id = v.agentRef.agentId
          if (
            typeof id !== 'string' ||
            !/^[a-z][a-z0-9-]{0,62}$/.test(id) ||
            ids.has(id) ||
            v.agentRef.nodeId !== ref ||
            v.mesh.nodeId !== ref ||
            ![true, false, null].includes(v.online) ||
            !['online', 'offline', 'ready', 'unknown', 'unreachable'].includes(v.status)
          )
            continue
          ids.add(id)
          agents.push({
            agentRef: { nodeId: ref, agentId: id },
            nodeId: ref,
            mesh,
            plugin: v.plugin,
            ...(typeof v.host === 'string' ? { host: v.host } : {}),
            online: v.online,
            status: v.status,
            capabilities: v.capabilities,
            cooldowns: cleanCooldowns(v.cooldowns),
            ...(typeof v.basis === 'string' ? { basis: v.basis } : {}),
          })
        }
        entry = { mesh, agents, lastSeenAt: new Date().toISOString() }
      } catch (error: any) {
        const unsupported = error.code === -32601
        const invalid = error.code === -32602 || (error.code === -32004 && error.reason !== 'PEER_UNREACHABLE')
        entry = {
          ...old,
          agents: old?.agents ?? [],
          mesh: old?.mesh ?? { nodeId: ref, alias: p.alias },
          online: null,
          status: unsupported || invalid ? 'unknown' : 'unreachable',
          basis: unsupported ? 'status-unsupported' : invalid ? 'status-rejected' : 'status-unreachable',
        }
      }
      if (!this.stop.signal.aborted && this.#config.peers[ref] === p) this.cache.set(ref, { ...entry, checkedAt: new Date().toISOString() })
    })().finally(() => this.pending.delete(ref))
    this.pending.set(ref, operation)
    return operation
  }
  async refresh() {
    await Promise.all(Object.keys(this.#config.peers).map((ref) => this.observe(ref)))
  }
  async list(scope: Loose) {
    const { nodeId, alias } = this.#node
    const self: Loose = { nodeId, alias }
    if (typeof scope.agentId === 'string' && scope.agentId) Object.assign(self, { ref: this.#node.ref(scope.agentId), agentId: scope.agentId })
    if (scope.operator) self.operator = true
    const local = await Promise.all(this.localIds().map(async (id) => ({ ...(await this.local(id, this.stop.signal)), ref: this.#node.ref(id) })))
    const remote = Object.entries(this.#config.peers as Record<string, Loose>)
    await Promise.all(remote.filter(([key, p]) => p.baseUrl && !this.cache.has(key)).map(([key]) => this.observe(key)))
    const agents: Loose[] = [...local]
    const nodes: Loose[] = [{ nodeId, alias, self: true, ...(this.#build ? { version: this.#build.version } : {}) }]
    for (const [key, p] of remote) {
      const entry = this.cache.get(key)
      const mesh = entry?.mesh ?? { nodeId: key, alias: p.alias }
      nodes.push({ nodeId: key, alias: p.alias, ...(typeof mesh.version === 'string' ? { version: mesh.version } : {}) })
      if (!entry) continue
      const stale = !entry.checkedAt || Date.now() - Date.parse(entry.checkedAt) > this.maxAgeMs
      if (stale) void this.observe(key)
      const seen = Date.parse(entry.lastSeenAt)
      const offlineForSec = (stale || entry.status === 'unreachable') && Number.isFinite(seen) ? Math.max(0, Math.floor((Date.now() - seen) / 1000)) : undefined
      for (const agent of entry.agents) {
        const ref = `${p.alias}/${agent.agentRef.agentId}`
        agents.push({
          ...agent,
          // 同步到的冷却可能已过期（缓存最长 maxAgeMs）：读取时按到期时间现滤。
          cooldowns: activeCooldowns(agent.cooldowns),
          ref,
          agentId: ref,
          remote: true,
          mesh,
          checkedAt: entry.checkedAt,
          lastSeenAt: entry.lastSeenAt,
          ...(entry.status ? { online: null, status: entry.status, basis: entry.basis } : {}),
          ...(stale ? { online: null, status: 'unknown', basis: 'stale' } : {}),
          ...(offlineForSec !== undefined ? { offlineForSec } : {}),
        })
      }
    }
    return {
      self,
      nodes,
      agents: agents.map((agent) => {
        const { skillTargets: _skillTargets, ...mesh } = agent.mesh
        return { ...agent, mesh }
      }),
    }
  }
  async close() {
    clearInterval(this.timer)
    this.stop.abort()
    await Promise.allSettled([...this.pending.values()])
  }
}
