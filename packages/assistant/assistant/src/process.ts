/** 一轮对话的处理过程：思考、说明和工具调用，和任务转录同一格式，页面用同一套组件展示。 */
import type { TranscriptEvent } from '@agent-mesh/contracts/transcript'

export const PROCESS_BUCKET = 'assistant-process'
const MAX_EVENTS = 400
const MAX_BYTES = 256 * 1024

type Kind = 'read' | 'edit' | 'search' | 'other'
/** 助理自己的工具在页面上的说法；页面会在前面加「读取」「修改」「搜索」「调用」。 */
export const TOOL_LABELS: Record<string, readonly [Kind, string]> = {
  agents_list: ['read', '可用的执行方'],
  decision_answer: ['other', '提交决策答复'],
  decision_show: ['read', '待决策的卡片'],
  inbox_list: ['read', '收件箱'],
  inbox_read: ['read', '收件箱通知'],
  mcp__hindsight__recall: ['search', '记忆'],
  mcp__hindsight__retain: ['edit', '记忆'],
  note_add: ['edit', '便签'],
  note_list: ['read', '便签列表'],
  note_read: ['read', '便签'],
  note_update: ['edit', '便签'],
  schedule_create: ['edit', '定时任务'],
  schedule_list: ['read', '定时任务'],
  schedule_stop: ['edit', '停用定时任务'],
  stay_quiet: ['other', '不提醒'],
  todo_add: ['edit', '待办'],
  todo_list: ['read', '待办列表'],
  todo_read: ['read', '待办'],
  todo_update: ['edit', '待办'],
  work_create: ['other', '派发任务'],
  work_list: ['read', '任务列表'],
  work_message: ['other', '给任务补充说明'],
  work_propose: ['other', '提议任务'],
  work_read: ['read', '任务进展'],
  work_recheck: ['other', '安排复查'],
  work_stop: ['other', '停止任务'],
}
/** 参数里能给人看的字段，编号类不展示。 */
const READABLE = ['query', 'title', 'text', 'content', 'brief', 'message', 'name', 'reason']

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const words = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/** 工具结果多是给模型看的 JSON，页面只留失败原因和本来就是文字的部分。 */
function readable(output: string | null): string | null {
  if (!output) return null
  try {
    const value: unknown = JSON.parse(output)
    const fields = record(value)
    return words(value) ?? words(fields?.error) ?? words(fields?.result) ?? null
  } catch {
    return /^\s*[[{]/.test(output) ? null : output
  }
}

function present(event: TranscriptEvent): TranscriptEvent {
  const { display } = event
  if (display?.cat === 'tool-call') {
    const { rawInput, ...rest } = display
    const label = TOOL_LABELS[display.name]
    if (!label) return { ...event, display: { ...rest, title: display.name.replace(/^mcp__/, '').replaceAll('__', ' · ') } }
    const [kind, title] = label
    const input = record(rawInput)
    const about = READABLE.map((key) => words(input?.[key])).find(Boolean)
    return { ...event, display: { ...rest, kind, title, arg: about ? `${title}：${about.slice(0, 240)}` : null } }
  }
  if (display?.cat === 'tool-result') return { ...event, display: { ...display, output: readable(display.output) } }
  return event
}

export interface ProcessRow {
  seq: number
  event: TranscriptEvent
}
export interface ProcessRecord {
  at: number
  events: ProcessRow[]
  truncated?: true
}

/** 在途时只在内存里累积，轮次结束时一次写入。 */
export class TurnProcess {
  #rows: ProcessRow[] = []
  #bytes = 0
  #truncated = false

  get steps(): number {
    return this.#rows.filter(({ event }) => event.type === 'assistant/message' || event.type === 'tool/call').length
  }

  add(raw: TranscriptEvent): void {
    if (this.#truncated) return
    const event = present(raw)
    const bytes = Buffer.byteLength(JSON.stringify(event))
    if (this.#rows.length >= MAX_EVENTS || this.#bytes + bytes > MAX_BYTES) {
      this.#truncated = true
      return
    }
    this.#bytes += bytes
    this.#rows.push({ seq: this.#rows.length + 1, event })
  }

  view(at: number): ProcessRecord {
    return { at, events: [...this.#rows], ...(this.#truncated ? { truncated: true } : {}) }
  }

  /** 收尾：最后一段说明就是回复时不重复保留。没有步骤返回 undefined。 */
  finish(at: number, now: number, reply: string, outcome: 'COMPLETED' | 'FAILED' | 'CANCELED'): ProcessRecord | undefined {
    const last = this.#rows.at(-1)?.event.display
    if (last?.cat === 'assistant' && reply.includes(last.text)) this.#rows.pop()
    if (!this.steps) return undefined
    const record = this.view(at)
    record.events.push({
      seq: this.#rows.length + 1,
      event: { type: 'turn/end', ts: now, display: { cat: 'turn-end', reason: `TASK_STATE_${outcome}` } },
    })
    return record
  }
}
