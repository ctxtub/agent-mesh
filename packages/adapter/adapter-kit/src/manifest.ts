/** 宿主清单契约：宿主之间的差异都声明在清单里，其他包只读清单，不按宿主名分支。 */
import type { DispatchOperation, DispatchPreparation, DispatchReceipt, ReconciledResult } from '@agent-mesh/contracts/driver'
import type { McpConfig } from '@agent-mesh/contracts/mcp-config'
import type { LocalQuotaRefresh, ModelCatalogSource, QuotaProbeRow, QuotaRefreshContext } from '@agent-mesh/contracts/planes'
import type { StorageEntry } from '@agent-mesh/contracts/storage'
import type { ConfigSection } from '@agent-mesh/infra/config'
import type { HostCredential } from '@agent-mesh/infra/credential-registry'

export type { Reconcile, ReconcileObservation, ReconcileRequest } from '@agent-mesh/contracts/driver'

/** 配置里 agents.<id> 的内容；宿主私有的键按原样透传。 */
export type AgentConfig = Record<string, any>

/** configure 的第二参数，由配置校验器提供。 */
export interface ConfigureContext {
  secret: (holder: Record<string, unknown>, env: Record<string, unknown>) => unknown
  loopback: (host: unknown) => boolean
  env: Record<string, unknown>
}

export interface PluginManifest {
  /** 驱动类；只发起调用的宿主没有。 */
  Driver?: new (
    options: any,
  ) => unknown
  /** 只发起调用，不接收任务，也不实例化 Driver。 */
  inbound?: false
  /** 宿主和常用 Agent 编号给用户看的名字。 */
  hostNames?: Readonly<Record<string, string>>
  /** 是否必须配置 connector（宿主连回 Mesh 用的身份）。 */
  connectorRequired?: boolean
  /** 启动前校验并规范化单个 Agent 的配置，形状错误立即报出。 */
  configure?: (agent: AgentConfig, ctx: ConfigureContext) => void
  /** 同一宿主环境下全部 Agent 的联合校验。 */
  configureEnvironment?: (agents: AgentConfig[]) => void
  /** 宿主在 mesh.json 里自己的节点级配置段。 */
  config?: readonly ConfigSection[]
  /** 用户级设定文件的位置，全局设定写到这里。 */
  settingsFile?: (agent: AgentConfig, env?: NodeJS.ProcessEnv) => string | undefined
  /** 读写宿主的 MCP 配置，MCP 库经它分发。 */
  mcpConfig?: (agent: AgentConfig) => McpConfig
  /** 宿主额外需要的 mesh.env 变量，config check 据此不报未引用。 */
  env?: readonly { name: string; description: string }[]
  /** 本机管理命令，挂在 `agent-mesh <插件名>` 下。 */
  cli?: {
    help: string
    /** 公共选项之外这组命令自己的选项：switches 不带值，values 带一个值。 */
    options?: { switches?: readonly string[]; values?: readonly string[] }
    defaultConfig?: (args: string[]) => string | undefined
    run(args: string[], options: { stateDir: string; config: Record<string, unknown>; agents: AgentConfig[]; flags: Record<string, unknown> }): Promise<number>
  }
  /** 该 Agent 在本机用到的宿主凭据；多个 Agent 共用同一凭据时按 id 和位置合并。 */
  credentials?: (agent: AgentConfig, env: Record<string, string | undefined>) => readonly HostCredential[]
  /** 适配包写到状态目录里的文件和目录。 */
  statePaths?: readonly StorageEntry[]
  /** 派单时不允许指定模型提供方。 */
  modelProvider?: 'forbidden'
  /** 只供控制台查看的模型目录，与接单驱动的模型查询互不影响。 */
  observeModels?: (agent: AgentConfig) => ModelCatalogSource | undefined
  /** 模型消耗哪些订阅窗口（categories 与宿主额度分类名一致）；free 表示不计额度，null 表示消耗全部窗口。 */
  modelQuotaScope?: (model: { id: string; name?: string }, agent?: AgentConfig) => { categories?: string[]; free?: boolean } | null
  /** 额度探测方式和是否支持。 */
  quota?: QuotaProbeRow
  /** 本机额度的后台刷新。 */
  quotaRefresh?: (context: QuotaRefreshContext) => LocalQuotaRefresh | undefined
}

/** 驱动 bind(ctx) 收到的上下文，每个驱动至多调用一次。 */
export interface DriverContext {
  /** 记一条诊断，内容先脱敏。 */
  diagnose: (err: unknown) => void
  /** 重连、换凭据或恢复可用后调用，触发本 Agent 的对账与排队；只提供给实现了 reconcile 的驱动。 */
  reconcile?: () => void
}

/** run(job) 的执行上下文，由任务引擎构造。 */
export interface DriverJob {
  text: string
  signal: AbortSignal
  binding: { id: string; runtimeSessionId?: string; [key: string]: unknown }
  taskId: string
  executionId: string
  epoch: number
  source?: unknown
  model?: { id: string; provider?: string; effort?: string; [key: string]: unknown }
  checkpoint(meta: Record<string, unknown> & { effort?: { requested: string | null; reported: string | null } }): void
  /** 实现了 reconcile 的驱动必用：发请求前登记一次派发意图，executionId 即稳定请求键。 */
  prepareDispatch?(preparation: DispatchPreparation): DispatchOperation
  /** 宿主受理后立即调用，在同一事务更新执行记录和会话绑定。 */
  acceptDispatch?(receipt: DispatchReceipt): void
  progress(text: string): void
  transcript?(event: unknown): void
  requestApproval(request: unknown, opts: { signal: AbortSignal }): Promise<unknown>
  call(method: string, args: Record<string, unknown>): Promise<unknown>
}

/** 宿主的终态；hostFinal 表示宿主已经给出最终结果。 */
export interface DriverResult extends ReconciledResult {
  hostFinal?: boolean
  [key: string]: unknown
}
