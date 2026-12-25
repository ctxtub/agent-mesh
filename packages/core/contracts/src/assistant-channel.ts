/**
 * 助理文字渠道契约：渠道插件与助理之间的唯一接口。插件只负责收发和本人过滤，
 * 轮次、决策卡、回复路由都在助理里。配置校验只用 ChannelConfigSpec 这一层。
 */
import { ensure, object } from '@agent-mesh/kernel/errors'
import type { ASSISTANT_LOG_LEVELS } from './assistant-commands.ts'

export type LogLevel = (typeof ASSISTANT_LOG_LEVELS)[number]

/** 归一化后的单个渠道配置。 */
export interface ChannelSettings {
  enabled: boolean
  [field: string]: unknown
}

export interface ChannelConfigSpec {
  /** 渠道标识：进入文件路径、密钥登记名与台账键。 */
  readonly id: string
  /** 显示名。 */
  readonly name: string
  /** 配置中存放密钥引用的字段。 */
  readonly secretField: string
  /** enabled 已由调用方判过型；非法输入抛 MeshError -32602，label 是配置键路径。 */
  parse(raw: Record<string, unknown>, enabled: boolean, label: string): ChannelSettings
}

/** 已注册的渠道标识；允许列表是装配根注入的声明表。台账里可能留有已移除的标识。 */
export type ChannelKind = string

/** 一条消息来自哪个渠道、回复发到哪里。`ref` 是该渠道自己的会话引用。 */
export interface ChannelRef {
  kind: ChannelKind
  ref: string
  messageId?: string
}

/** 一条消息带的附件。所有来源都用这一种写法，文件存在附件目录里。 */
export interface ChannelFile {
  kind: 'image' | 'file' | 'audio'
  /** 给人看的文件名。 */
  name: string
  /** 主节点上的绝对路径，不给页面。 */
  path: string
  /** 语音的时长。 */
  seconds?: number
}
/** 图片和文件在正文里的写法，模型据此知道路径和原来的位置。语音的正文是转写的文字，不另写。 */
export const fileLine = ({ kind, name, path }: ChannelFile) => (kind === 'image' ? `[图片] ${path}` : `[文件] ${name} ${path}`)

/** 插件交给助理的本人消息。正文已含引用资料，图片和文件按 fileLine 写在原来的位置。 */
export interface ChannelMessage {
  text: string
  channel: ChannelRef
  /** 本人发出这条消息的时间，用 sentTime 得到。下载附件、转写语音花的时间不算在内。 */
  sentAt?: number
  /** 已下载好的附件，按出现顺序。 */
  files?: ChannelFile[]
}

/** 平台和本机的时钟可能差一点。写早只会让用户多答一次，写晚会把话算到还没看到的卡上，所以往早了写。 */
const CLOCK_SKEW_MS = 2000
/** 平台记的发出时间换成本机时间，不晚于收到的时间；平台没给时用收到的时间。都是毫秒。 */
export function sentTime(platformMs: unknown, receivedAt: number) {
  const at = Number(platformMs)
  return at > 0 ? Math.min(at - CLOCK_SKEW_MS, receivedAt) : receivedAt
}

/** 渠道发送失败的错误带 notSent: true 时，确定一段都没发出去；没带的，用户可能已经看到。 */
export const notSent = (error: unknown) => object(error) && error.notSent === true

export interface ChannelStatus {
  kind: ChannelKind
  enabled: boolean
  state: 'connected' | 'connecting' | 'stopped' | 'error'
  lastInboundAt?: number
  lastError?: string
}

/** 渠道插件实例。`send` 自行分段；失败抛错，由调用方记诊断，确定没发出去的见 notSent。 */
export interface AssistantChannel {
  readonly kind: ChannelKind
  start(): void
  close(): Promise<void>
  send(to: ChannelRef, text: string): Promise<void>
  typing?(to: ChannelRef, on: boolean): Promise<void>
  /** 交给 onMessage 的这条消息处理完了：回复已发出、失败、被停止，或者没有回复。可能重复调用，立即返回。 */
  finished?(to: ChannelRef): void
  sendFile?(to: ChannelRef, path: string): Promise<void>
  status(): ChannelStatus
}

export interface SpeechAudio {
  data: Uint8Array
  /** 带扩展名的文件名，转写接口据此认格式。 */
  name: string
  type: string
}

/** 正文是语音转写时的行首标记，模型据此知道可能有听错的字。 */
const VOICE_MARK = '[语音转写] '
export const voiceText = (text: string) => VOICE_MARK + text
/** 去掉语音转写标记，得到本人说的原话。 */
export const spokenWords = (text: string) => text.replace(/^\[语音转写\] /m, '')

/** 渠道插件工厂的公共依赖。 */
export interface ChannelDeps {
  /** 渠道状态目录（0700），插件在其中放自己的状态文件（0600）。 */
  stateDir: string
  /** 附件根目录：插件写到 `<mediaDir>/<北京日期>/<messageId>-<安全文件名>`。 */
  mediaDir: string
  /** 本人消息到达；同步返回，助理内部排队。 */
  onMessage(message: ChannelMessage): void
  /** 需要用户处理的渠道故障（如令牌失效），同一次故障只调一次。 */
  alert(text: string): void
  /** 插件自己在会话里回了一句（不经助理）时调用。 */
  onReply?(to: ChannelRef): void
  /** 把一段语音转成文字；没有听到说话时返回空串。没有配置转写时为空。 */
  transcribe?(audio: SpeechAudio): Promise<string>
  report(error: unknown): void
  /** 写一条运行日志，来源记为本渠道；不写消息正文。 */
  log(level: LogLevel, text: string): void
  now(): number
  fetch?: typeof fetch
}

/** 一种文字渠道的完整声明：写在插件目录，由该渠道的插件登记。 */
export interface AssistantChannelDeclaration extends ChannelConfigSpec {
  /** 本渠道用户轮次提供的发文件工具；声明后实例须实现 sendFile。 */
  readonly fileTool?: { readonly name: string; readonly description: string }
  /** 配置里本人私聊的会话引用。声明并启用后，该会话能看到无来源的决策卡。 */
  ownerRef?(settings: ChannelSettings): string | undefined
  /** 启用配置里需要从状态与诊断中抹掉的取值；密钥明文由调用方另行登记。 */
  privateValues(settings: ChannelSettings): string[]
  /** config 是归一化配置去掉 enabled、密钥引用换成明文后的结果。 */
  create(config: Record<string, unknown>, deps: ChannelDeps): AssistantChannel
}

const CHANNEL_ID = /^[a-z][a-z0-9-]{0,31}$/
// web、voice 是台账与通话记录里已占用的来源标识；inbox、direct 是通知记录里的投递键。
const RESERVED_IDS = new Set(['web', 'voice', 'inbox', 'direct'])

/** 汇总成不可变的渠道表；顺序即启停与校验顺序。 */
export function channelTable<T extends ChannelConfigSpec>(specs: readonly T[]): readonly T[] {
  const seen = new Set<string>()
  for (const { id } of specs) {
    ensure(typeof id === 'string' && CHANNEL_ID.test(id), `Invalid assistant channel id: ${id}`)
    ensure(!RESERVED_IDS.has(id), `Reserved assistant channel id: ${id}`)
    ensure(!seen.has(id), `Duplicate assistant channel id: ${id}`)
    seen.add(id)
  }
  return Object.freeze(specs.map((spec) => Object.freeze(spec)))
}
