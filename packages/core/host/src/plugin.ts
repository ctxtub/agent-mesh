/**
 * 插件契约：Mesh 的每一项能力都是一个 Cordis 插件。
 *
 * definePlugin 返回的就是原生 Cordis 插件对象（name / inject / apply）。命令、节点方法、
 * 观察段和可插拔实现写成静态字段，插件启动时自己登记到底座，卸载时自动撤销，
 * 所以由谁来加载插件都一样。静态字段不启动守护也能读到，命令行帮助、契约快照和存储登记直接读它。
 */

import type { AssistantChannelDeclaration } from '@agent-mesh/contracts/assistant-channel'
import type { VoicePorts } from '@agent-mesh/contracts/assistant-voice'
import type { StorageRow } from '@agent-mesh/contracts/storage'
import type { ConfigSection, MeshConfig } from '@agent-mesh/infra/config'
import type { Env } from '@agent-mesh/infra/secrets'
import type { Store } from '@agent-mesh/store'
import type { Context } from '@deepseek-ai/cordis'
import type { ObservationRoute } from './paging.ts'
import type { Scope } from './scopes.ts'

export type { Context }
export type Loose = Record<string, any>
/** 服务名：声明合并到 Context 上的键。 */
export type ServiceName = Extract<keyof Context, `mesh${string}`>

export interface CommandCall {
  scope: Scope
  args: Loose
  method: string
  signal?: AbortSignal
  /** 由从节点转来。 */
  fromPeer: boolean
}
export interface CommandDef {
  guard?: 'operator'
  guardMessage?: string
  /** 只在主节点执行；从节点自动转发，且只接受 operator。 */
  primary?: true
  /** 只允许主节点本机调用，不接受转发。 */
  local?: true
  /** ctx 是所属插件的上下文，能取到它声明依赖和自己提供的服务。 */
  run(ctx: Context, call: CommandCall): unknown
}

/** 节点方法：调用方已按配对令牌认证，owner 是它的节点键。 */
export interface RpcCall {
  owner: string
  params: Loose
  signal?: AbortSignal
  meta?: Loose
}
export type RpcDef = (ctx: Context, call: RpcCall) => unknown

export interface NodeIdentity {
  nodeId: string
  alias?: string
}
/** 只凭存储就能回答的段，数据来自本机或另一个节点的副本。 */
export interface SectionSource {
  store: Store
  node: NodeIdentity
}
export type SectionDef = ObservationRoute & {
  /** 按参数改变归属或副本来源。 */
  variant?: (params: Loose) => ObservationRoute | undefined
  /** 只有 operator 能查询。 */
  operator?: true
  /** 宿主身份也能查询，但参数里会带上 hostView: true，由段去掉正文字段。 */
  hostView?: true
  /** 插件未启用时返回的固定结果；缺省抛插件的 disabledMessage。 */
  whenDisabled?: unknown
} & (
    | { replica?: Exclude<ObservationRoute['replica'], 'store'>; read(ctx: Context, params: Loose): unknown; readStore?: undefined }
    | { replica: 'store'; readStore(ctx: Context, params: Loose, source: SectionSource): unknown; read?: undefined }
  )

/** 外投一次的结果；unknown 表示不知道对方是否收到。 */
export type NoticeResult = { status: 'sent' } | { status: 'failed' | 'unknown'; error: string }
/** 发进聊天的一条消息。title 是单独一行的标题，from 是末尾不抢眼的来源，由渠道按自己的格式排；都没有就只有正文。 */
export interface NoticeMessage {
  title?: string
  text: string
  format: 'plain' | 'markdown'
  from?: string
  /** 跟在正文后面发出的文件，主节点上的绝对路径。 */
  files?: readonly string[]
}
/** 把一条通知发给用户，只发一次。 */
export type NoticeSend = (message: NoticeMessage) => Promise<NoticeResult>

/** 可插拔实现的登记点：实现放在 adapter 和 channel 分组的包里，由对应能力取用。 */
export interface Extensions {
  /** 宿主适配。id 就是配置里 agents.<id>.plugin 的取值，形状见 @agent-mesh/adapter-kit 的 PluginManifest。 */
  adapter: { id: string; manifest: Loose }
  /** 助理的文字渠道。 */
  channel: AssistantChannelDeclaration
  /** 助理的语音通话。 */
  voice: VoicePorts
  /**
   * 通知外投渠道，不经助理。id 用在定时任务的投递渠道和通知回执里，open 发到群；openDirect 发到用户本人的私聊，
   * 回执里记作 direct，只由通知服务取用。本节点没有配置时都返回 undefined。chats 给出两处各是哪个会话，助理据此判断有没有插话。
   */
  noticeChannel: {
    id: string
    open(config: MeshConfig, env: Env): NoticeSend | undefined
    openDirect?(config: MeshConfig, env: Env): NoticeSend | undefined
    chats?(config: MeshConfig): { group?: string; direct?: string }
  }
}

export interface Contributions {
  /** 本插件在 mesh.json 里的配置段。 */
  config?: readonly ConfigSection[]
  storage?: readonly StorageRow[]
  commands?: Record<string, CommandDef>
  rpc?: Record<string, RpcDef>
  observe?: Record<string, SectionDef>
  /** 并入 info 观察段的字段。 */
  info?(ctx: Context): Loose | Promise<Loose>
  /** 并入 doctor 命令的检查结果。 */
  doctor?(ctx: Context, scope: Scope): Loose | Promise<Loose>
  extensions?: Partial<Extensions>
}

export interface PluginDef extends Contributions {
  name: string
  /** 依赖的服务。全部就绪后才启动，关闭时先于它们关闭。 */
  inject?: readonly ServiceName[]
  /** 向其他插件提供的服务。 */
  provide?: readonly ServiceName[]
  /** 缺省恒启用。未启用时不挂载，命令仍登记，调用返回 disabledMessage。 */
  enabled?(config: MeshConfig): boolean
  disabledMessage?: string
  /** 创建对象、接好依赖、登记服务和清理；定时器、网络和恢复执行放到 mesh/start。 */
  apply?(ctx: Context): void | Promise<void>
}

export interface MeshPlugin extends PluginDef {
  inject: ServiceName[]
  provide: ServiceName[]
  apply(ctx: Context): void | Promise<void>
}

/** 登记点的内容在静态阶段就齐全，消费方不用等其他插件启动。 */
export function definePlugin(def: PluginDef): MeshPlugin {
  const plugin: MeshPlugin = {
    ...def,
    // mesh 是底座服务，每个插件都用得到。
    inject: ['mesh' as ServiceName, ...(def.inject ?? [])],
    provide: [...(def.provide ?? [])],
    apply(ctx) {
      ctx.mesh.register(ctx, plugin)
      return def.apply?.(ctx)
    },
  }
  return plugin
}

/** 由装配根或测试提供的外部实现（时钟、出站请求、驱动表等），同样以 Cordis 服务的形式放在根上下文。 */
export interface Port<T> {
  readonly id: string
  readonly $type?: T
}
export const port = <T>(id: string): Port<T> => ({ id: `port:${id}` })
export type ProvidedPort = readonly [Port<any>, unknown]
export const provide = <T>(token: Port<T>, value: T): ProvidedPort => [token, value]
/** 没有提供时为 undefined，由使用方给缺省实现。 */
export const usePort = <T>(ctx: Context, token: Port<T>): T | undefined => ctx.get(token.id) as T | undefined

export interface Timers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}
/** 测试注入的时钟；生产不提供，直接用系统时钟。 */
export const $clock = port<{ now: () => number; timers?: Timers }>('clock')

/** 一轮过期数据清理：返回按资产名计数的删除条数。 */
export interface SweepRun {
  now: number
  limit: number
  reportError(error: unknown): void
}
export type Sweep = (run: SweepRun) => Record<string, number>

/** 宿主适配清单的只读查询面；未登记的名字由装配根决定抛错还是给空对象。 */
export interface HostLookup {
  get(name: unknown): Loose
  names(): readonly string[]
}
