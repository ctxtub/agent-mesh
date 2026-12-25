/** 其他节点上报的模型与额度：只读取对方的观察段，失败保留最后成功的数据。 */
type Quota = Record<string, unknown> & { updatedAt?: number }
type Model = Record<string, unknown> & { channelAgent: string }
interface NodeState {
  quotas?: Record<string, Quota>
  models?: Model[]
  fetchedAt?: number
  ok: boolean
  error?: string
  lastErrorAt?: number
}
export interface RemoteNode {
  nodeId: string
  alias: string
}
export interface RemotePorts {
  nodes(): RemoteNode[]
  observe(target: RemoteNode, section: string): Promise<unknown>
  intervalMs?: number
  now?: () => number
  diagnose?: (error: unknown) => void
}
export class RemoteChannels {
  readonly intervalMs: number
  private states = new Map<string, NodeState>()
  private flights = new Map<string, Promise<void>>()
  private now: () => number
  constructor(private ports: RemotePorts) {
    this.intervalMs = ports.intervalMs ?? 300000
    this.now = ports.now ?? Date.now
  }
  private node(ref: string) {
    const name = ref.split('/')[0]
    return this.ports.nodes().find((n) => n.alias === name || n.nodeId === name)
  }
  refresh(name?: string): Promise<void> {
    return Promise.all(
      this.ports
        .nodes()
        .filter((n) => !name || n.alias === name || n.nodeId === name)
        .map((n) => {
          const key = n.nodeId
          const flight = this.flights.get(key)
          if (flight) return flight
          const run = (async () => {
            try {
              const [channelReport, modelReport] = await Promise.all([this.ports.observe(n, 'channels'), this.ports.observe(n, 'models')])
              const channels = channelReport as { quotas: Record<string, Quota> }
              const models = modelReport as { models: Model[] }
              if (!channels?.quotas || !Array.isArray(models?.models)) throw new Error('Invalid channels/models report')
              this.states.set(key, { quotas: channels.quotas, models: models.models, fetchedAt: this.now(), ok: true })
            } catch (error) {
              this.states.set(key, { ...this.states.get(key), ok: false, error: String((error as Error)?.message ?? error), lastErrorAt: this.now() })
              this.ports.diagnose?.(error)
            }
          })().finally(() => this.flights.delete(key))
          this.flights.set(key, run)
          return run
        }),
    ).then(() => {})
  }
  private view(n?: RemoteNode) {
    const state = n ? this.states.get(n.nodeId) : undefined
    return {
      ...state,
      ok: state?.ok ?? false,
      source: 'owner-report',
      node: n?.alias,
      fetchedAt: state?.fetchedAt ?? null,
      stale: state?.fetchedAt == null || this.now() - state.fetchedAt > 3 * this.intervalMs,
    }
  }
  quota(ref: string) {
    const n = this.node(ref),
      v = this.view(n)
    const id = ref.split('/')[1]
    const quota = v.quotas?.[ref] ?? Object.entries(v.quotas ?? {}).find(([key]) => key.split('/')[1] === id)?.[1]
    return {
      ...(quota ?? { agent: ref, status: 'unknown', reason: `所属节点 ${n?.alias ?? ref.split('/')[0]} 尚未上报（${v.error ?? '未拉取'}）` }),
      source: v.source,
      node: v.node,
      reportedAt: quota?.updatedAt ?? null,
      fetchedAt: v.fetchedAt,
      // 所属节点上报的额度自带旧数据标记（宿主缓存未刷新、探测失败沿用上次成功值）时保留，不被拉取新鲜度覆盖
      stale: v.stale || quota?.stale === true,
    }
  }
  models(ref: string) {
    const v = this.view(this.node(ref))
    return {
      source: v.source,
      node: v.node,
      fetchedAt: v.fetchedAt,
      stale: v.stale,
      models: (v.models ?? [])
        .filter((m: Model) => m.channelAgent === ref.split('/')[1])
        .map((m: Model) => ({ ...m, node: v.node, ref, source: v.source, fetchedAt: v.fetchedAt, stale: v.stale })),
    }
  }
  snapshot() {
    return Object.fromEntries(this.ports.nodes().map((n) => [n.alias, this.view(n)]))
  }
}
