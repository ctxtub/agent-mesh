/**
 * 只读观察：段由各插件登记，这里决定从哪里读——本机、主节点、副本或对端实时查询。
 * 主节点常驻其他节点的副本与快照；从节点查全网时先问主节点，不可用再逐节点查询。
 */
import type { PeerClient } from '@agent-mesh/infra/peer-client'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { NodeInfo, PeerNode } from './node.ts'
import type { ObservationRoute } from './paging.ts'
import type { MeshPlugin, SectionSource } from './plugin.ts'
import { routeOf, type SectionTable, sectionOf } from './registry.ts'
import { ReplicaHub } from './replica-hub.ts'
import { requireOperator, type Scope } from './scopes.ts'

type Loose = Record<string, any>
/** null 表示本机。 */
type Target = PeerNode | null

/** 从节点向主节点查询的超时：超时即改为逐节点查询。 */
const HUB_QUERY_TIMEOUT_MS = 10000

export interface ObservationPorts {
  sections: SectionTable
  node: NodeInfo
  store: Store
  peer: PeerClient
  signal: AbortSignal
  stateDir: string | undefined
  safe(value: unknown): string
  diagnose(error: unknown): void
  /** 读取本机的一段；副本查询时 source 换成那个节点的存储与身份。 */
  read(plugin: MeshPlugin, section: string, params: Loose, source?: SectionSource): unknown
}

export class Observation {
  readonly #p: ObservationPorts
  #hub?: ReplicaHub
  constructor(ports: ObservationPorts) {
    this.#p = ports
  }

  /** 只有主节点维护副本。 */
  start(): void {
    if (this.#p.node.role !== 'primary' || !this.#p.stateDir) return
    this.#hub = new ReplicaHub({
      stateDir: this.#p.stateDir,
      nodes: this.#p.node.peers(),
      sections: this.#p.sections,
      signal: this.#p.signal,
      rpc: (key, method, params, timeoutMs) => this.#p.peer.rpc(key, method, params, this.#p.signal, undefined, timeoutMs),
      observe: (node, section, params) => this.#remote(node.nodeId, section, params),
      readLocal: (section, params) => this.local(section, params),
      readStore: (section, params, source) => this.#read(section, params, source),
    })
    this.#hub.start()
  }
  async close(): Promise<void> {
    await this.#hub?.close()
  }

  route(section: string, params: Loose = {}): ObservationRoute {
    return routeOf(this.#p.sections, section, params)
  }
  /** 本机的一段。 */
  async local(section: string, params: Loose = {}): Promise<unknown> {
    return this.#read(section, params)
  }
  #read(section: string, params: Loose, source?: SectionSource): unknown {
    return this.#p.read(sectionOf(this.#p.sections, section).plugin, section, params, source)
  }
  #remote(key: string, section: string, params: Loose, signal: AbortSignal = this.#p.signal): Promise<unknown> {
    return this.#p.peer.rpc(key, 'mesh.node.observe', { ...params, section }, signal)
  }

  /** 另一个节点的一段：主节点读副本或快照，其他节点实时查询。 */
  async peer(key: string, section: string, params: Loose = {}, signal: AbortSignal = this.#p.signal): Promise<unknown> {
    const target = this.#p.node.peers().find((peer) => peer.nodeId === key)
    ensure(target, 'Unknown mesh', -32004)
    const route = this.route(section, params)
    return this.#hub && route.replica ? (await this.#hub.read(target!, section, params)).result : this.#live(target!, section, params, route, signal)
  }
  /** 另一个节点的快照段；主节点上该节点离线时抛错，由调用方保留旧数据。 */
  async peerSnapshot(key: string, section: string): Promise<unknown> {
    return this.#hub ? this.#hub.snapshotOf(key, section) : this.#remote(key, section, {})
  }

  /** mesh.node.observe：共享内容只由主节点回答。 */
  async serve(params: Loose): Promise<unknown> {
    const section = str(params.section, 'section', 32)
    ensure(this.#p.node.role !== 'secondary' || this.route(section, params).ownership === 'owned', 'Shared observation is hosted by the primary', -32004)
    return this.local(section, params)
  }
  /** mesh.console.query：只用已同步的副本和快照回答，不在请求中继续转发。 */
  async serveQuery(owner: string, params: Loose): Promise<{ meshes: Loose[] }> {
    ensure(this.#p.node.role === 'primary', 'Unsupported replica section', -32602)
    const section = str(params.section, 'section', 32)
    const route = this.route(section, params)
    ensure(route.replica, 'Unsupported replica section', -32602)
    const mesh = str(params.mesh, 'mesh', 64)
    const targets = this.#targets(mesh).filter((target) => mesh !== 'all' || target?.nodeId !== owner)
    return { meshes: await Promise.all(targets.map((target) => this.#result(target, section, params, route, true))) }
  }

  async query(scope: Scope, args: Loose): Promise<{ meshes: Loose[] }> {
    const mesh = str(args.mesh, 'mesh', 64)
    const section = str(args.section, 'section', 32)
    const { mesh: _mesh, section: _section, ...params } = args
    const def = sectionOf(this.#p.sections, section)
    if (def.operator) requireOperator(scope)
    // 由服务端按作用域决定，不信调用方。
    if (def.hostView) params.hostView = scope.operator !== true
    const route = this.route(section, params)
    ensure(mesh !== 'all' || !route.singleMesh, 'Select one mesh for detail queries')
    const targets = this.#targets(mesh)
    const remote = targets.filter((target) => target !== null)
    const read = (target: Target) => this.#result(target, section, params, route)
    const primary = this.#p.node.primary
    if (!primary || !route.replica || !remote.length) return { meshes: await Promise.all(targets.map(read)) }
    const viaPrimary = this.#viaPrimary(primary, mesh === 'all' ? mesh : remote[0]!.nodeId, section, params).catch((error: unknown) => {
      this.#p.diagnose(error)
      return Promise.all(remote.map(read))
    })
    const [local, others] = await Promise.all([Promise.all(targets.filter((target) => target === null).map(read)), viaPrimary])
    return { meshes: [...local, ...others] }
  }

  async #viaPrimary(primary: string, mesh: string, section: string, params: Loose): Promise<Loose[]> {
    const response = (await this.#p.peer.rpc(
      primary,
      'mesh.console.query',
      { ...params, mesh, section },
      this.#p.signal,
      undefined,
      HUB_QUERY_TIMEOUT_MS,
    )) as Loose
    ensure(Array.isArray(response?.meshes), 'Invalid replica observation')
    return response.meshes
      .filter((item: Loose) => ![item.nodeId, item.alias].some((id) => this.#p.node.isLocal(id)))
      .map(({ local: _local, ...item }: Loose) => item)
  }

  async #result(target: Target, section: string, params: Loose, route: ObservationRoute, cachedOnly = false): Promise<Loose> {
    const { node } = this.#p
    const identity = target ? { nodeId: target.nodeId, alias: target.alias } : { nodeId: node.nodeId, alias: node.alias, local: true }
    try {
      if (route.ownership === 'shared' && node.role !== 'standalone')
        return { ...identity, ok: true, result: await (node.primary ? this.#remote(node.primary, section, params) : this.local(section, params)) }
      if (!target) return { ...identity, ok: true, result: await this.local(section, params) }
      if (this.#hub && route.replica) return { ...identity, ok: true, ...(await this.#hub.read(target, section, params, cachedOnly)) }
      ensure(!cachedOnly, 'Replica unavailable')
      return { ...identity, ok: true, result: await this.#live(target, section, params, route) }
    } catch (error) {
      return { ...identity, ok: false, error: this.#p.safe(object(error) ? (error.message ?? error) : error) || 'Observation failed' }
    }
  }

  async #live(target: PeerNode, section: string, params: Loose, route: ObservationRoute, signal: AbortSignal = this.#p.signal): Promise<unknown> {
    const { primary } = this.#p.node
    const { replica } = route
    if (primary && target.nodeId !== primary && replica && replica !== 'store' && replica.merge) {
      const [shared, snapshot] = await Promise.all([
        this.#remote(primary, section, { ...params, ...replica.shared }, signal),
        this.#remote(target.nodeId, section, replica.params ?? {}, signal),
      ])
      return replica.merge(shared, snapshot)
    }
    return this.#remote(target.nodeId, section, params, signal)
  }

  /** 'local'、本机的任一名称、'all' 或某个节点的 id / 别名。 */
  #targets(mesh: string): Target[] {
    if (mesh === 'local' || this.#p.node.isLocal(mesh)) return [null]
    const nodes = this.#p.node.peers()
    if (mesh === 'all') return [null, ...nodes]
    const matched = nodes.filter((node) => node.alias === mesh || node.nodeId === mesh)
    if (!matched.length) throw new MeshError(-32004, 'Unknown mesh')
    return matched
  }
}
