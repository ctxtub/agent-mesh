/** 本节点身份与 Agent 引用换算：全仓只在这里决定「本机叫什么、这个引用是不是本机」。 */
import type { MeshConfig, MeshTopology } from '@agent-mesh/infra/config'
import { ensure } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

export interface PeerNode {
  nodeId: string
  alias: string
}

export class NodeInfo {
  #c: MeshConfig
  constructor(config: MeshConfig) {
    this.#c = config
  }
  get alias(): string | undefined {
    return this.#c.alias
  }
  get nodeId(): string {
    return this.#c.nodeId
  }
  /** 对外展示和拼引用用的节点名。 */
  get name(): string {
    return this.#c.alias || this.nodeId
  }
  /** 给用户看的设备名，取 displayName，没写就用节点名。控制台和通知都用这一份。 */
  label(node: string = this.name): string {
    if (this.isLocal(node)) return this.#c.displayName ?? this.name
    const peer = this.peer(node)?.[1]
    return peer?.displayName ?? peer?.alias ?? node
  }
  get topology(): MeshTopology | undefined {
    return this.#c.topology
  }
  get role(): MeshTopology['role'] {
    return this.#c.topology?.role ?? 'standalone'
  }
  /** 从节点指向主节点的 peer 键；其他角色为 null。 */
  get primary(): string | null {
    return this.#c.topology?.primary ?? null
  }
  isLocal(node: unknown): boolean {
    return node !== undefined && [this.#c.alias, this.#c.nodeId].includes(node as string)
  }
  /** 本机 Agent 的完整引用。 */
  ref(agent: string): string {
    return `${this.name}/${agent}`
  }
  /** 引用指向本机时返回短 id，否则 null；不带节点名的按本机处理。 */
  localId(ref: string): string | null {
    if (!ref.includes('/')) return ref
    const [node, id] = ref.split('/')
    return this.isLocal(node) ? id : null
  }
  /** 本机全部 Agent 的引用与配置。 */
  agents(): Record<string, Loose> {
    return Object.fromEntries(Object.entries((this.#c.agents ?? {}) as Record<string, Loose>).map(([id, cfg]) => [this.ref(id), cfg]))
  }
  /** 可以主动连接的其他节点。 */
  peers(): PeerNode[] {
    return Object.entries((this.#c.peers ?? {}) as Record<string, Loose>)
      .filter(([, p]) => p.baseUrl)
      .map(([nodeId, p]) => ({ nodeId, alias: p.alias }))
  }
  /** 按节点 id 或别名查 peer 配置。 */
  peer(node: string): [key: string, config: Loose] | undefined {
    return Object.entries((this.#c.peers ?? {}) as Record<string, Loose>).find(([key, p]) => key === node || p.alias === node)
  }
  /** 配对令牌认证过的节点才能调用节点方法。 */
  requirePeer(owner: string): void {
    ensure((this.#c.peers as Record<string, Loose> | undefined)?.[owner]?.inboundToken, 'Authentication required', -32004)
  }
  /** 写操作记录里的操作者。 */
  get operator(): string {
    return `${this.name}/@operator`
  }
}
