/** 本机 Agent 对外的 A2A 入口：核对请求形状与来源背书，再分发给引擎或推送。 */
import { requireCapability } from '@agent-mesh/contracts/driver'
import { resolveSource, type SourceConfig } from '@agent-mesh/contracts/source'
import type { NodeInfo } from '@agent-mesh/host/node'
import type { MeshConfig } from '@agent-mesh/infra/config'
import { taskView } from '@agent-mesh/kernel/a2a'
import { digest } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { AgentApi } from './api.ts'
import { agentCard } from './card.ts'
import type { Engine } from './engine.ts'
import type { PushService } from './push.ts'

type Loose = Record<string, any>

export interface AgentApiPorts {
  config: MeshConfig
  node: NodeInfo
  store: Store
  drivers: ReadonlyMap<string, any>
  engine: Engine
  push: PushService
  publicBaseUrl(): string | undefined
}
interface Request {
  agent: string
  owner: string
  p: Loose
  signal?: AbortSignal
  source?: Loose
}
type Route = (ports: AgentApiPorts, request: Request) => unknown

const ROUTES: Record<string, Route> = {
  SendMessage: async (ports, request) => {
    const { agent, owner, p, signal } = request
    const task = await accept(ports, request)
    return {
      task: taskView(p.configuration?.returnImmediately ? task : await ports.engine.wait(agent, owner, task.id, signal), p.configuration?.historyLength),
    }
  },
  GetTask: ({ engine }, { agent, owner, p }) => taskView(engine.owned(agent, owner, p.id).value, p.historyLength),
  'mesh.task.transcript': ({ engine }, { agent, owner, p }) => {
    const { id } = engine.owned(agent, owner, str(p.taskId, 'taskId', 256))
    return p.after === undefined ? engine.transcriptTail(id, { limit: p.limit, displayOnly: p.raw === false }) : engine.transcriptForward(id, p.after, p.limit)
  },
  'mesh.approval.respond': ({ engine }, { agent, owner, p }) => engine.approvals.respond(agent, owner, p),
  ListTasks: ({ store }, { agent, owner, p }) => store.list(agent, owner, p),
  CancelTask: ({ engine }, { agent, owner, p }) => engine.cancel(agent, owner, p.id),
  CreateTaskPushNotificationConfig: ({ push }, { agent, owner, p }) => push.create(agent, owner, p),
  GetTaskPushNotificationConfig: ({ push }, { agent, owner, p }) => push.get(agent, owner, p),
  ListTaskPushNotificationConfigs: ({ push }, { agent, owner, p }) => push.list(agent, owner, p),
  DeleteTaskPushNotificationConfig: ({ push }, { agent, owner, p }) => push.remove(agent, owner, p),
  GetExtendedAgentCard: () => {
    throw new MeshError(-32004, 'Extended Agent Card is not supported')
  },
}

/** Agent 级方法全集。 */
export const AGENT_METHODS: readonly string[] = [...Object.keys(ROUTES), 'mesh.models.list']

export class LocalAgentApi implements AgentApi {
  readonly #p: AgentApiPorts
  constructor(ports: AgentApiPorts) {
    this.#p = ports
  }
  has(agent: string): boolean {
    return this.#p.drivers.has(agent)
  }
  ready(): boolean {
    return !this.#p.engine.stopping
  }
  card(agent: string, baseUrl: string): Loose {
    return agentCard(this.#p, agent, baseUrl)
  }

  async rpc(agent: string, owner: string, method: string, p: Loose = {}, signal?: AbortSignal, localSource?: Loose): Promise<unknown> {
    const { config, drivers } = this.#p
    ensure(object(p), 'Invalid params')
    ensure(!p.tenant, 'Tenant routing is not configured', -32004)
    ensure(!['SendStreamingMessage', 'SubscribeToTask'].includes(method), 'Streaming is not supported', -32004)
    const driver = drivers.get(agent)
    ensure(driver, 'Unknown receiving agent', -32004)
    // 节点方法只在 /mesh 提供，不能透传给宿主。
    ensure(!method.startsWith('mesh.') || AGENT_METHODS.includes(method), 'Not found', 404)
    const source = method === 'SendMessage' ? resolveSource(config as SourceConfig, owner, p.message?.metadata?.mesh?.source, localSource) : undefined
    if (method === 'mesh.models.list') return listModels(driver)
    if (method.includes('TaskPushNotificationConfig')) ensure(config.pushTargets.length, 'Push notifications disabled', -32003)
    if (!Object.hasOwn(ROUTES, method)) throw new MeshError(-32601, 'Method not found')
    return ROUTES[method](this.#p, { agent, owner, p, signal, source })
  }
}

async function listModels(driver: Loose): Promise<Loose> {
  requireCapability(driver, 'models')
  const startedAt = Date.now()
  // 目录同步状态只在观察段展示，不对外返回。
  const { catalog: _catalog, ...result } = (await driver.models()) as Loose
  const now = Date.now()
  return {
    ...result,
    fetchedAt: new Date(now).toISOString(),
    durationMs: Math.max(0, now - startedAt),
    source: result.source === 'host-cache' ? 'host-cache' : 'live-host',
  }
}

function accept({ engine, push }: AgentApiPorts, { agent, owner, p, source }: Request) {
  const cfg = p.configuration ?? {}
  ensure(object(cfg), 'Invalid configuration')
  if (cfg.returnImmediately !== undefined) ensure(typeof cfg.returnImmediately === 'boolean', 'returnImmediately must be boolean')
  integer(cfg.historyLength, 100, 0, 1000)
  if (cfg.acceptedOutputModes !== undefined)
    ensure(
      Array.isArray(cfg.acceptedOutputModes) && cfg.acceptedOutputModes.some((mode: unknown) => ['text/plain', 'text/*', '*/*'].includes(mode as string)),
      'No compatible output mode',
      -32005,
    )
  const target = cfg.taskPushNotificationConfig
  if (!target) return engine.accept(agent, owner, p, source)
  push.validate(target)
  ensure(!target.taskId, 'Inline push taskId must be empty')
  // 订阅与任务在同一事务内落库；随后重发一次快照，让首个事件也进入投递。
  return engine.accept(agent, owner, p, source, (task) => {
    push.create(agent, owner, { ...target, id: target.id ?? digest([agent, owner, p.message.messageId, target]).slice(0, 32), taskId: task.id })
    engine.publish(task.id, { task })
  })
}
