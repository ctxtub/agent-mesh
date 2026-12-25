/** 语音通话契约：语音插件与助理共用的通话记录、任务视图与端口。 */
export interface TranscriptTurn {
  role: 'user' | 'assistant'
  text: string
}
export interface CallRecord {
  v: number
  callId: string
  startedAt: string
  endedAt: string | null
  endReason: string | null
  /** 出错原因，只用于运行日志，不落通话记录。 */
  error?: string
  model: string | null
  voice: string | null
  turns: TranscriptTurn[]
  tools: { name: string; summary: string }[]
  works: { id: string; title: string }[]
  delivered: boolean
  deliveredAt?: string
}
export interface WorkResult {
  n: number
  outcome: string
  notify: boolean
  preview?: string
  conclusion?: string
  truncated?: boolean
  error?: { message: string }
}
export interface Question {
  question: string
  options?: { key: string; label: string }[]
  recommended?: string | number
  multi?: boolean
}
export interface VoiceWork {
  id: string
  title: string
  status: string
  /** 派的时候写的验收要求。 */
  acceptance?: string
  /** 看结果时已经自动补查过一次。 */
  supplemented?: boolean
  results: WorkResult[]
  pendingAction?: Question & { actionId: string; by?: string; kind: string; impact?: string; questions?: Question[] }
}

export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}
export interface ToolReply {
  result: unknown
  summary: string | null
  /** 不必特意说的结果：模型已经应过声，就不再为它开口。 */
  silent?: boolean
}
/** 对端自带、在本进程执行的工具，例如语音设备的挂断。 */
export interface PeerTool extends ToolSchema {
  run(args: Record<string, unknown>): Promise<ToolReply> | ToolReply
}

/** 通话中插话的处理方式：auto 由通话端自己判断。 */
export const BARGE_IN_MODES = Object.freeze(['auto', 'on', 'off'])
export type VoiceConfig = {
  enabled: boolean
  /** 按顺序用，前一把额度用完或连不上就换下一把。 */
  apiKeys: string[]
  model: string
  voice: string
  bargeIn: string
  silenceMs: number
  maxCallMs: number
}

/** 语音包注入的端口。守护只处理文本和台账，不持有音频连接。 */
export interface VoicePorts {
  /** 可选的音色，助理的设置页从这里取。 */
  readonly voices: readonly string[]
  /** 没有配置语音时的取值。 */
  readonly defaults: VoiceConfig
  newCallId(): string
  writeCallRecord(dir: string, record: CallRecord): void
  readCallRecord(dir: string, id: string): CallRecord | null
  listUndeliveredCalls(dir: string, options?: { excludeCallIds?: string[] }): CallRecord[]
  markCallDelivered(dir: string, id: string, at: string): boolean
  hasUserTurn(record: CallRecord): boolean
  formatVoiceCallMessage(record: CallRecord): string
  toolSummary(name: string, args: Record<string, unknown>): string
  collectRecentConversation(
    turns: { origin: string; id: string; input: string; reply: string }[],
    read: (id: string) => CallRecord | null,
  ): (TranscriptTurn & { voice?: boolean })[]
  buildInstructions(context: {
    nowMs: number
    timeZone: string
    recent: TranscriptTurn[]
    summary: string
    memo: string
    persona: string
    decisions?: string
    /** 能力清单，和文字对话用同一份。 */
    capabilities?: string
  }): string
}
