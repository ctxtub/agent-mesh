/** 运行日志：每轮的结果，以及渠道和模型的状态变化。 */
import type { ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import type { AssistantPorts } from './ports.ts'
import { type Turn, turnSource } from './turns.ts'

const seconds = (ms = 0) => `${(ms / 1000).toFixed(1)} 秒`

export class ActivityLog {
  readonly #states = new Map<string, string>()
  constructor(private readonly p: Pick<AssistantPorts, 'brain' | 'channels' | 'declarations' | 'log'>) {}

  /** 日志来源：渠道用显示名，网页对话统称「对话」。 */
  source(channel?: ChannelRef) {
    return channel ? (this.p.declarations?.find((d) => d.id === channel.kind)?.name ?? channel.kind) : '对话'
  }

  turn(turn: Turn) {
    const result = turn.failed ? '处理失败' : turn.stopped ? '已停止' : turn.quiet ? '没有需要说的' : '已回复'
    const notes = [
      turn.channel ? this.source(turn.channel) : '',
      `用时 ${seconds(turn.elapsedMs)}`,
      (turn.queueMs ?? 0) >= 1000 ? `排队 ${seconds(turn.queueMs)}` : '',
      turn.notPushed === 'quiet-hours' ? '夜间没有推送' : '',
    ]
    this.p.log?.(turn.failed ? 'warn' : 'info', turnSource(turn), `${result}（${notes.filter(Boolean).join('，')}）`)
  }
  /** 渠道和模型的状态变化各记一条，连接中不算变化。 */
  states() {
    const changed = (key: string, state: string) => {
      if (this.#states.get(key) === state) return false
      this.#states.set(key, state)
      return true
    }
    for (const { kind, enabled, state, lastError } of this.p.channels?.statuses() ?? []) {
      if (!enabled || state === 'connecting' || !changed(kind, state)) continue
      const text = { connected: '已连接', stopped: '已停止', error: `连接异常${lastError ? `：${lastError}` : ''}` }[state]
      this.p.log?.(state === 'error' ? 'warn' : 'info', this.source({ kind, ref: '' }), text)
    }
    const { state, model } = this.p.brain.status()
    if (changed('', `${state} ${model}`) && state === 'ready') this.p.log?.('info', '模型', `已就绪${model ? `：${model}` : ''}`)
  }
}
