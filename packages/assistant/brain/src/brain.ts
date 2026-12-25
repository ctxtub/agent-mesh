/** 助理大脑的接口：一轮对话进来，按需调用工具，返回回复。实现可以整体替换。 */
import type { TranscriptEvent } from '@agent-mesh/contracts/transcript'

export interface BrainToolContext {
  toolCallId: string
  signal: AbortSignal
  /** 这一步的工具都做完就结束本轮，不再问模型；没有正文时回复为空。 */
  conclude(): void
}

export interface BrainTool {
  name: string
  description: string
  parameters: object
  run(args: unknown, context: BrainToolContext): Promise<unknown>
}

export interface BrainStatus {
  engine: 'dsh'
  state: 'loading' | 'ready' | 'error'
  version?: string
  model?: string
  reason?: string
  contextTokens?: number
  compactedAt?: number
  reportedTokens?: number
  rotations?: number
  rotatedAt?: number
  compactError?: string
  lastSuccessAt?: number
  lastFailureAt?: number
  failures?: number
}

/** 一轮失败时抛出的错误。 */
export interface BrainFailure extends Error {
  /** 可以直接告诉用户的原因；说不清时没有。 */
  explain?: string
}

export interface BrainTurn {
  system: string
  input: string
  /** 用户这一轮发来的图片，本机绝对路径。输入里照旧写着路径；看不了的会在输入后面注明。 */
  images?: readonly string[]
  /** 后台轮次用临时会话，不进主会话。 */
  background?: boolean
  /** 主会话装不下、换新会话时接在输入前面的历史。 */
  recoveryHistory?: string
  /** 主会话是新的时一起带上的图片：以前的对话里最近发来的。看不了的直接略过。 */
  recoveryImages?: readonly string[]
  /** 本轮输入已写入主会话。 */
  onRecorded?(): void
  /** 本段回复目前的全文；工具开始后重新累积，只在内存里用。 */
  onPartial?(text: string): void
  /** 本轮的过程，与 Mesh 任务转录同一格式。 */
  onEvent?(event: TranscriptEvent): void
  tools: BrainTool[]
  signal: AbortSignal
}

export interface Brain {
  turn(args: BrainTurn): Promise<string>
  abort(): Promise<void>
  /** 返回 false 表示没有可压缩的内容。 */
  compact(): Promise<boolean>
  hasHistory(): boolean
  status(): BrainStatus
}
