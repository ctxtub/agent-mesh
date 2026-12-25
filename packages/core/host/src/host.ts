/**
 * 底座：一棵 Cordis 插件树的根服务，插件里以 ctx.mesh 访问。
 *
 * 它按清单顺序挂载插件，分发命令、节点方法和观察查询，并管理启动与关闭。
 * 挂载阶段依赖缺失、登记重复或插件出错立即报错；全部挂载后先开始监听（mesh/listen），
 * 再让各插件开始工作（mesh/start）；关闭时先发停机信号，再按挂载的相反顺序逐个卸载。
 */
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { CONTROL_TOOL, TOOLS, validateToolArgs } from '@agent-mesh/contracts/commands'
import type { StorageRow } from '@agent-mesh/contracts/storage'
import type { ConfigSection, MeshConfig } from '@agent-mesh/infra/config'
import { credentialStatus } from '@agent-mesh/infra/credential-status'
import { diagnose, writeDiagnostic } from '@agent-mesh/infra/diagnostics'
import type { HostIdentities } from '@agent-mesh/infra/host-identities'
import { PeerClient, type PeerClientConfig } from '@agent-mesh/infra/peer-client'
import type { Env, SecretRegistry } from '@agent-mesh/infra/secrets'
import { ensure, MeshError, object, reasonOf, str } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import type { Store } from '@agent-mesh/store'
import { expireRecords, RETENTION_MS } from '@agent-mesh/store/retention'
import { Context, type Fiber, type Plugin } from '@deepseek-ai/cordis'
import { every, onClose, sweep } from './lifecycle.ts'
import { NodeInfo } from './node.ts'
import { nodeDevice } from './node-device.ts'
import { Observation } from './observation.ts'
import {
  type CommandCall,
  type CommandDef,
  definePlugin,
  type Extensions,
  type HostLookup,
  type MeshPlugin,
  type ProvidedPort,
  type RpcCall,
  type SectionSource,
  type Sweep,
} from './plugin.ts'
import { Contributions, checkPlugins, extensionsOf } from './registry.ts'
import { replicaChanges } from './replica-changes.ts'
import { requireOperator, type Scope } from './scopes.ts'

type Loose = Record<string, any>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 底座：配置、存储、身份、节点间请求和命令分发。 */
    mesh: Host
  }
  interface Events {
    /** 全部插件挂载完，开始对外监听。按登记顺序逐个等待。 */
    'mesh/listen'(): void | Promise<void>
    /** 监听就绪，开始定时器、网络和恢复执行。 */
    'mesh/start'(): void | Promise<void>
  }
}

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
const RETENTION_MAX_BATCHES = 200
const RETENTION_LIMIT = 500

/** 从节点把主节点命令转过去用的节点方法。 */
const FORWARD_RPC = 'mesh.command.forward'

/** 底座自己写入的持久化资产。 */
const HOST_STORAGE: readonly StorageRow[] = [
  ['kv', '表', '自有', '按桶规则', 'bucket / key'],
  ['changes', '表', '自有', '每个实体保留最新变更或墓碑', 'kind / key / seq'],
  ['events', '表', '自有', '随任务或委派', 'task / out:<委派 ID>'],
  ['sqlite_sequence', '表', '自有', '数据库维护', 'AUTOINCREMENT'],
  ['diagnostics', 'KV 桶', '自有', '30 天', 'at'],
  ['system', 'KV 桶', '自有 / 汇总', '按状态维护', 'KV key，转录删除待办完成后移除'],
  ['mesh.sqlite', '文件', '自有', '按数据库规则', '各表和桶'],
  ['operator.json', '文件', '自有', '长期保留', 'operator 凭据'],
  ['credentials/', '目录', '自有', '按子项规则', '本机凭证'],
  ['replicas/', '目录', '汇总', '跟随源数据与 peer', '删除墓碑 / peer 键'],
]

export interface HostOptions {
  config: MeshConfig
  store: Store
  plugins: readonly MeshPlugin[]
  ports?: readonly ProvidedPort[]
  hosts?: HostLookup
  env?: Env
  secrets?: SecretRegistry
  identities?: HostIdentities
  configPath?: string
  /** 全部配置段；凭据清单据此列出各插件配置里引用的密钥。 */
  configSections?: readonly ConfigSection[]
  /** 除 secrets 外还要从输出里去掉的值（例如 operator 令牌）。 */
  redact?: () => string[]
}

export class Host {
  /** 插件树的根上下文。装配根、传输层和测试用它取服务。 */
  readonly ctx: Context
  readonly config: MeshConfig
  readonly store: Store
  readonly peer: PeerClient
  readonly node: NodeInfo
  readonly env: Env
  readonly secrets?: SecretRegistry
  readonly identities?: HostIdentities
  readonly configPath?: string
  readonly hosts: HostLookup
  readonly observation: Observation
  readonly plugins: readonly MeshPlugin[]
  /** 停机信号：关闭一开始就中止。 */
  readonly signal: AbortSignal
  /** 过期数据清理与命令统一检查，经 lifecycle 的 sweep / guardCommands 登记。 */
  readonly sweeps = new Set<Sweep>()
  readonly guards = new Set<(scope: Scope, method: string) => void>()
  /** 对外可达的源；监听成功后由传输层写入。 */
  publicBaseUrl?: string

  readonly #stop = new AbortController()
  readonly #mounted = new Map<MeshPlugin, Fiber>()
  readonly #contributions = new Contributions()
  readonly #configSections?: readonly ConfigSection[]
  readonly #redact: () => string[]
  #closing?: Promise<void>

  /** 挂载全部已启用的插件。任何一个失败都会卸载已挂载的并抛出原错误。 */
  static async create(options: HostOptions): Promise<Host> {
    const host = new Host(options)
    try {
      for (const plugin of host.plugins) await host.#mount(plugin)
    } catch (error) {
      await host.close()
      throw error
    }
    return host
  }

  private constructor(options: HostOptions) {
    this.config = options.config
    this.store = options.store
    this.env = options.env ?? process.env
    this.secrets = options.secrets
    this.identities = options.identities
    this.configPath = options.configPath
    this.#configSections = options.configSections
    this.hosts = options.hosts ?? { get: () => ({}), names: () => [] }
    this.node = new NodeInfo(options.config)
    this.peer = new PeerClient(options.config as unknown as PeerClientConfig)
    this.signal = this.#stop.signal
    this.#redact = () => [...(options.redact?.() ?? []), ...(options.secrets?.list() ?? [])]

    this.plugins = [this.#builtin(), ...options.plugins]
    checkPlugins(this.plugins)
    this.observation = new Observation({
      sections: this.#contributions.sections,
      node: this.node,
      store: this.store,
      peer: this.peer,
      signal: this.signal,
      stateDir: options.config.stateDir,
      safe: this.safe,
      diagnose: this.diagnose,
      read: (plugin, section, params, source) => this.#readSection(plugin, section, params, source),
    })
    this.ctx = new Context()
    this.ctx.provide('mesh', this)
    for (const [{ id }, value] of options.ports ?? []) {
      // 后给的覆盖先给的，测试据此替换装配根的实现。
      if (this.ctx.get(id) === undefined) this.ctx.provide(id, value)
      else this.ctx.set(id, value)
    }
  }

  /** 去掉已登记的密钥。 */
  readonly safe = (value: unknown): string => sanitize(value, this.#redact())
  readonly diagnose = (error: unknown): void => diagnose(error, { store: this.store, safe: this.safe })
  /** 插件启动时登记自己的命令、节点方法和观察段，卸载时自动撤销。 */
  register(ctx: Context, plugin: MeshPlugin): void {
    ctx.effect(() => this.#contributions.add(plugin, ctx), 'mesh:contributions')
  }
  /** 某个登记点的全部实现，按清单顺序；未启用的插件不算。 */
  extensions<K extends keyof Extensions>(key: K): NonNullable<Extensions[K]>[] {
    return extensionsOf(
      this.plugins.filter((plugin) => this.#enabled(plugin)),
      key,
    )
  }

  async start(): Promise<void> {
    await this.ctx.serial('mesh/listen')
    try {
      await this.ctx.parallel('mesh/start')
    } catch (error) {
      // parallel 把失败包成 AggregateError，自身消息是空的；只有一个时直接抛原因。
      const errors = error instanceof AggregateError ? error.errors : [error]
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, errors.map((e) => reasonOf(e)).join('；'))
    }
  }
  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.#stop.abort('shutdown')
      for (const fiber of [...this.#mounted.values()].reverse()) await fiber.dispose()
      await this.ctx.fiber.dispose()
    })()
    return this.#closing
  }

  #enabled(plugin: MeshPlugin): boolean {
    return plugin.enabled?.(this.config) !== false
  }
  async #mount(plugin: MeshPlugin): Promise<void> {
    // 未启用的插件只登记名字，调用时返回它的说明。
    if (!this.#enabled(plugin)) return void this.#contributions.add(plugin)
    for (const key of plugin.inject) if (this.ctx.get(key) === undefined) throw new Error(`Plugin ${plugin.name} needs ${key}, which is disabled on this node`)
    const fiber = this.ctx.plugin(plugin as Plugin.Object<void>) as unknown as Fiber
    this.#mounted.set(plugin, fiber)
    await fiber.await()
    for (const key of plugin.provide) if (this.ctx.get(key) === undefined) throw new Error(`Plugin ${plugin.name} did not provide ${key}`)
  }
  /** 已挂载插件的上下文；未启用时抛该插件的说明。 */
  #contextOf(plugin: MeshPlugin): Context {
    const ctx = this.#contributions.contexts.get(plugin)
    if (!ctx) throw new MeshError(-32004, plugin.disabledMessage ?? `${plugin.name} is not enabled on this node`)
    return ctx
  }
  #readSection(plugin: MeshPlugin, section: string, params: Loose, source?: SectionSource): unknown {
    const def = this.#contributions.sections.get(section)!
    if (!this.#contributions.contexts.has(plugin) && 'whenDisabled' in def) return def.whenDisabled
    const ctx = this.#contextOf(plugin)
    if (!def.readStore) return def.read(ctx, params)
    const { nodeId, alias } = this.node
    return def.readStore(ctx, params, source ?? { store: this.store, node: { nodeId, alias } })
  }

  /**
   * 命令分发。顺序固定：参数形状 → 统一检查 → 工具参数校验 → operator 门禁 →
   * 本机限制 → 转发主节点 → 执行。
   */
  readonly command = (scope: Scope, method: string, args: Loose = {}, signal?: AbortSignal): Promise<unknown> =>
    this.#dispatch({ scope, method, args, signal, fromPeer: false })

  async #dispatch(call: CommandCall): Promise<unknown> {
    const { scope, method, args, fromPeer } = call
    ensure(object(args), 'Command arguments must be an object')
    for (const guard of this.guards) guard(scope, method)
    const tool = [...TOOLS, CONTROL_TOOL].find((item) => item.method === method)
    if (tool)
      try {
        validateToolArgs(tool, args)
      } catch (error) {
        throw new MeshError(-32602, (error as Error).message)
      }
    const def = this.#contributions.commands.get(method)
    if (!def) throw new MeshError(-32601, 'Unknown Mesh command')
    if (def.guard === 'operator') requireOperator(scope, def.guardMessage)
    const secondary = this.node.role === 'secondary'
    if (def.local) ensure(!fromPeer && !secondary, 'This command only runs on the primary node itself', -32004)
    if (def.primary && secondary) {
      ensure(!fromPeer, 'Primary required', -32004)
      return this.#forward(call)
    }
    return def.run(this.#contextOf(def.plugin), call)
  }
  #forward({ scope, method, args, signal }: CommandCall): Promise<unknown> {
    requireOperator(scope)
    const bounded = signal ? AbortSignal.any([this.signal, signal]) : this.signal
    return this.peer.rpc(this.node.primary!, FORWARD_RPC, { method, args }, bounded)
  }

  /** 其他节点经 /mesh 调用的方法。 */
  async nodeRpc(owner: string, method: string, params: Loose = {}, signal?: AbortSignal, meta?: Loose): Promise<unknown> {
    const def = this.#contributions.rpc.get(method)
    ensure(def, 'Not found', 404)
    ensure(object(params), 'Invalid params')
    ensure(!params.tenant, 'Tenant routing is not configured', -32004)
    this.node.requirePeer(owner)
    const call: RpcCall = { owner, params, signal, meta }
    return def!.run(this.#contextOf(def!.plugin), call)
  }

  /** 逐个插件收集同一类贡献，顶层对象字段按键合并。 */
  async #merge(pick: (plugin: MeshPlugin, ctx: Context) => Loose | Promise<Loose> | undefined): Promise<Loose> {
    const out: Loose = {}
    for (const part of await Promise.all([...this.#contributions.contexts].map(([plugin, ctx]) => pick(plugin, ctx))))
      for (const [key, value] of Object.entries(part ?? {})) out[key] = object(out[key]) && object(value) ? { ...out[key], ...value } : value
    return out
  }

  /** 启动时和之后每天各清理一轮；每轮分批执行，批次之间让出事件循环。 */
  async #retain(): Promise<void> {
    const deleted: Record<string, number> = {}
    const now = Date.now()
    let batches = 0
    let errors = 0
    let error: string | undefined
    const reportError = (cause: unknown) => {
      errors++
      error = this.safe(cause instanceof Error ? cause.message : cause)
    }
    while (!this.signal.aborted && batches < RETENTION_MAX_BATCHES) {
      batches++
      let total = 0
      for (const run of this.sweeps)
        try {
          for (const [name, count] of Object.entries(run({ now, limit: RETENTION_LIMIT, reportError }))) {
            deleted[name] = (deleted[name] ?? 0) + count
            total += count
          }
        } catch (cause) {
          reportError(cause)
        }
      if (total === 0) break
      await yieldToLoop()
    }
    if (batches)
      writeDiagnostic(this.store, { kind: 'storage-retention', at: new Date().toISOString(), deleted, batches, ...(errors ? { errors, error } : {}) })
  }

  /** 不属于任何能力插件的节点级内容：身份与健康汇总、凭据、跨节点观察和命令转发。 */
  #builtin(): MeshPlugin {
    const commands: Record<string, CommandDef> = {
      'console.query': { run: (_ctx, { scope, args }) => this.observation.query(scope, args) },
      'credential.list': {
        guard: 'operator',
        run: () =>
          credentialStatus(this.config, {
            configPath: this.configPath,
            env: this.env,
            plugins: (name) => this.hosts.get(name) as never,
            sections: this.#configSections,
          }),
      },
      'credential.rotate': {
        guard: 'operator',
        run: (_ctx, { args }) => {
          ensure(this.identities, 'Host identities are unavailable', -32004)
          return this.identities!.rotate(args.agent)
        },
      },
      doctor: {
        guard: 'operator',
        run: async (_ctx, { scope }) => ({
          nodeId: this.node.nodeId,
          version: PRODUCT_VERSION,
          ...(await this.#merge((plugin, ctx) => plugin.doctor?.(ctx, scope))),
        }),
      },
    }
    return definePlugin({
      name: 'mesh-host',
      storage: HOST_STORAGE,
      commands,
      rpc: {
        'mesh.node.observe': (_ctx, { params }) => this.observation.serve(params),
        'mesh.console.query': (_ctx, { owner, params }) => this.observation.serveQuery(owner, params),
        'mesh.replica.changes': (_ctx, { owner, params, signal }) => {
          ensure(this.node.role === 'secondary' && owner === this.node.primary, 'Replica changes are only available to the primary', -32004)
          return replicaChanges(this.store, params, signal ? AbortSignal.any([this.signal, signal]) : this.signal)
        },
        // 主节点命令只接受 operator；发起节点已核对身份，配对令牌证明它是本网节点。
        [FORWARD_RPC]: (_ctx, { params, signal }) => {
          const method = str(params.method, 'method', 64)
          ensure(this.#contributions.commands.get(method)?.primary && object(params.args), 'Invalid forwarded command')
          return this.#dispatch({ scope: { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }, method, args: params.args, signal, fromPeer: true })
        },
      },
      observe: {
        info: {
          ownership: 'owned',
          replica: { intervalMs: 30000 },
          read: async () => ({
            nodeId: this.node.nodeId,
            alias: this.node.alias,
            version: PRODUCT_VERSION,
            ...(nodeDevice() ? { device: nodeDevice() } : {}),
            ...(await this.#merge((plugin, ctx) => plugin.info?.(ctx))),
          }),
        },
      },
      apply: (ctx) => {
        sweep(ctx, ({ now, limit }) => expireRecords(this.store, 'diagnostics', "json_extract(value,'$.at')", now - RETENTION_MS, limit))
        onClose(ctx, () => this.observation.close())
        ctx.on('mesh/start', () => {
          this.observation.start()
          every(ctx, RETENTION_INTERVAL_MS, () => this.#retain())
          // 首轮等各插件的启动动作都发出后再跑。
          const first = yieldToLoop()
            .then(() => this.#retain())
            .catch(this.diagnose)
          onClose(ctx, () => first)
        })
      },
    })
  }
}
