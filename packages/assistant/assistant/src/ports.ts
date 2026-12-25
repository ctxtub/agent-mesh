/** 台账对外依赖的端口，由装配层接到委派、渠道和存储。 */

import type { Brain } from '@agent-mesh/brain'
import type {
  AssistantChannel,
  AssistantChannelDeclaration,
  ChannelKind,
  ChannelMessage,
  ChannelRef,
  ChannelStatus,
} from '@agent-mesh/contracts/assistant-channel'
import type { InputQuestion, NoticeChannels } from '@agent-mesh/contracts/commands'
import type { Timers } from '@agent-mesh/host'
import type { replyOf, textOf } from '@agent-mesh/kernel/a2a'
import type { Escalations, Notices, Speech } from '@agent-mesh/notify'
import type { Store } from '@agent-mesh/store'
import type { Action } from './actions.ts'
import type { TurnFile } from './attachments.ts'
import type { Capabilities } from './capabilities.ts'
import type { AssistantConfig } from './config.ts'
import type { AssistantLogs, LogLevel } from './logs.ts'
import type { AssistantMemory } from './memory.ts'
import type { ScheduleJobs } from './schedule.ts'

type Data = Record<string, unknown>
export interface Approval {
  id: string
  message: string
}
/** 委派层返回的任务快照。 */
export interface Envelope {
  delegationRef: string
  conversation: string
  target?: { nodeId: string; agentId: string }
  task?: Parameters<typeof replyOf>[0] & {
    id: string
    metadata?: { approval?: Approval; mesh?: { questions?: unknown } }
    status?: { state?: string; timestamp?: string }
  }
  message?: Parameters<typeof textOf>[0]
  progress?: { lastActivityAt?: number }
  disposition?: string
  error?: { message?: string } | string
}
/** 委派回执；task 是读取时委派记录里的最新快照。 */
export interface Receipt {
  id: string
  delegationId: string
  disposition?: string
  taskState?: string
  approval?: Approval
  observationError?: boolean
  text?: unknown
  task?: Envelope['task']
}
export type OperationLookup = { status: 'found'; envelope: Envelope } | { status: 'absent' } | { status: 'missing' }
export interface AgentSummary {
  id: string
  node: string
  host?: string
  online: boolean
}
export interface Ports {
  memory?: AssistantMemory
  channels?: { get(kind: ChannelKind): AssistantChannel | undefined; statuses(): ChannelStatus[] }
  /** 已注册渠道的声明表，由装配层注入。 */
  declarations?: readonly AssistantChannelDeclaration[]
  /** 用户的个人对话是哪个会话；没有配置时为空。 */
  direct?: ChannelRef
  /** 发通知的群是哪个会话；没有配置时为空。 */
  group?: ChannelRef
  /** 没有个人对话时，通知发到哪个渠道的群。 */
  outlet?: ChannelKind
  jobs?: ScheduleJobs
  /** 主节点名、附件根目录、当天的回传目录；用于跨机器附件的任务说明。 */
  media?: { node: string; dir: string; outbox(): string }
  agents?(): Promise<AgentSummary[]>
  /** 只存取助理自己登记的桶。 */
  store: Pick<Store, 'get' | 'put' | 'all' | 'del' | 'withField'>
  /** 用户通知，助理据此整理自己的收件箱。 */
  notices: Pick<Notices, 'records' | 'get'>
  /** 等着告诉用户的急事，和系统替助理发出的那些。 */
  escalations: Pick<Escalations, 'due' | 'claim' | 'settle' | 'handOver' | 'lost' | 'bySystem'>
  /** 通知来源给用户看的名字。 */
  sourceName(source: string): string
  /** 本助理还没领取的委派回执，旧到新。 */
  receipts(): Receipt[]
  /** 本机审批记录表明已经不能再决定；远端审批没有本机记录，返回 false。 */
  approvalClosed(id: string): boolean
  config: AssistantConfig
  now(): number
  /** 助理自身委派作用域的标识。 */
  scope: string
  /** 按操作键查委派（与派发同一作用域），用于重启对账。 */
  lookup(operationKey: string): OperationLookup | Promise<OperationLookup>
  /** 记一条错误日志；source 是出错的部分，如「模型」、渠道名。 */
  report?(error: unknown, source?: string): void
  log?(level: LogLevel, source: string, text: string): void
  send(args: Data, context?: { operationKey?: string }): Promise<Envelope>
  get(ref: string): Promise<Envelope>
  steps(ref: string, count: number): Promise<Data>
  steer(ref: string, text: string): Promise<unknown>
  cancel(ref: string): Promise<unknown>
  ack(id: string): void
  input(ref: string, text: string, timestamp?: string): Promise<Envelope>
  approve(ref: string, approvalId: string, decision: string): Promise<unknown>
  signal?: AbortSignal
}
/** 本轮本人答复审批的依据。语音没有消息到达时间，可见全部卡。 */
export interface DecisionContext {
  input: string
  ids: string[]
  arrivedAt?: number
  deliveredAt?(card: Action): number | undefined
  visible?(card: Action): boolean
  /** 助理在本会话最后说的话是不是在讲这张卡。 */
  justMentioned?(card: Action): boolean
  /** 除了这张，本会话还有看到过、没答的审批。 */
  otherApproval?(card: Action): boolean
  /** 本人最后看到的可能是一张没确认送达的卡。 */
  blurred?(): boolean
  /** 多题卡里本会话当前推送、轮到作答的文字题。 */
  current?(card: Action): InputQuestion | undefined
  /** 记下多题卡的当前题；返回整卡答案时可以提交，否则等下一题。 */
  advance?(card: Action, value: unknown): Record<string, unknown> | undefined
  /** 本轮已经答过的卡；partial 表示多题卡只记下了一题。 */
  submitted?: { id: string; approval: boolean; partial?: boolean }[]
}
/** 助理本体的全部端口：台账端口之外，再加大脑、通知、附件和生命周期。 */
export interface AssistantPorts extends Ports {
  /** 共享库里的技能和 MCP，只取名字和说明。 */
  library?(): Promise<Capabilities>
  /** 主动说一句话，返回各处的回执。 */
  speak?(speech: Speech): Promise<NoticeChannels>
  /** 大脑起不来，告诉用户。 */
  brainDown?(reason: string): void
  memory?: AssistantMemory
  leaveMessage?(message: ChannelMessage): void
  stateDir: string
  timers?: Timers
  signal: AbortSignal
  brain: Brain
  /** 网页附件：按上传编号取受控路径，编号无效时整条拒绝。 */
  uploads?: { resolve(ids: readonly string[]): TurnFile[] }
  report(error: unknown, source?: string): void
  /** 运行日志的分页读取，供「设置 › 运行日志」。 */
  logs?: Pick<AssistantLogs, 'page'>
}
