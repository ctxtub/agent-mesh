/** 一轮里实际做过的事：派发动作、有副作用的工具和处理过程。模型失败时据此说明结果。 */
import type { Ledger } from './ledger.ts'
import { TurnProcess } from './process.ts'
import type { DispatchStatus } from './work.ts'

/** 只读工具。未列出的一律按有副作用处理，不自动重试本轮。 */
const READ_ONLY_TOOLS = new Set([
  'agents_list',
  'decision_show',
  'inbox_list',
  'inbox_read',
  'mcp__hindsight__recall',
  'note_list',
  'note_read',
  'schedule_list',
  'stay_quiet',
  'todo_list',
  'todo_read',
  'work_list',
  'work_read',
])
const DISPATCH_REPLIES = {
  accepted: () => '任务已派发，可继续查看进度。',
  dispatching: (id: string) => `任务正在派发，请勿重复提交，可稍后查看任务状态（任务编号 ${id}）。`,
  verifying: (id: string) => `派发结果待核对，请勿重复提交，可稍后查看任务状态（任务编号 ${id}）。`,
  'not-submitted': () => '任务未派发，可重新提交。',
} as const

export class TurnTracker {
  /** 本轮派发动作的内部操作键。 */
  readonly keys = new Set<string>()
  readonly process = new TurnProcess()
  #effects = false
  #running = 0

  /** 本轮成功执行过有副作用的工具。 */
  get effects() {
    return this.#effects
  }

  /** 做过事，或正在做：这样的轮次不能整轮重来。 */
  get touched() {
    return this.#effects || this.#running > 0
  }

  /** 工具开始跑时调用。 */
  began(tool: string) {
    if (!READ_ONLY_TOOLS.has(tool)) this.#running++
  }

  /** 工具跑完后调用；失败的不算。 */
  ran(tool: string, output: unknown) {
    if (!READ_ONLY_TOOLS.has(tool)) this.#running--
    if (!READ_ONLY_TOOLS.has(tool) && !(output as { error?: string } | null)?.error) this.#effects = true
  }

  /**
   * 模型失败或超时时，按本轮已落库的派发记录生成回复：
   * 只有确认未提交才允许提示重新提交；待核对的只说待核对且不诱导重复；已受理与已完成分开表述。
   */
  dispatchReply(ledger: Ledger): string | undefined {
    const entries: { status: DispatchStatus; id?: string }[] = []
    for (const key of this.keys) {
      const work = ledger.dispatcher.operationWork(key)
      if (work) {
        // 已落库且未删除说明派发已确认（即使之后很快进入终态，也不再是“未派发”）。
        entries.push({ status: work.status ?? 'accepted', id: work.id })
        continue
      }
      // 有落库后的可证未写失败（占位已删）或未留下记录但本进程确认发起了派发尝试。
      if (ledger.dispatcher.attemptedOperation(key)) entries.push({ status: 'not-submitted' })
    }
    if (!entries.length) return undefined
    for (const status of ['dispatching', 'verifying', 'accepted', 'not-submitted'] as const) {
      const hit = entries.find((entry) => entry.status === status)
      if (!hit) continue
      if (status === 'dispatching' || status === 'verifying') return DISPATCH_REPLIES[status](hit.id ?? '')
      return DISPATCH_REPLIES[status]()
    }
    return undefined
  }
}
