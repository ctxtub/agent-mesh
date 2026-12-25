/** DSH 会话事件转成 Mesh 任务转录事件，助理的过程和 Mesh 任务的会话因此用同一套格式和界面。 */
import type { TranscriptEvent } from '@agent-mesh/contracts/transcript'
import { truncateUtf8 } from '@agent-mesh/kernel/redact'
import type { SessionEvent } from './harness.ts'

const OUTPUT_BYTES = 8192

const text = (content: readonly { type: string; text?: string }[], type = 'text') =>
  content
    .filter((block) => block.type === type && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')

const parse = (raw: string): unknown => {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}
/** 工具参数里最能说明在做什么的一段。 */
const brief = (args: unknown): string | null => {
  if (typeof args === 'string') return args || null
  if (!args || typeof args !== 'object') return null
  const first = Object.values(args).find((value) => typeof value === 'string' && value.trim())
  return typeof first === 'string' ? truncateUtf8(first, 240).text : null
}

export function toTranscript(event: SessionEvent): TranscriptEvent[] {
  const base = { ts: event.time }
  switch (event.type) {
    case 'assistant/message': {
      const { message } = event.data
      const out: TranscriptEvent[] = []
      const content = message.content as readonly { type: string; text?: string }[]
      const reasoning = text(content, 'reasoning').trim()
      const reply = text(content).trim()
      if (reasoning)
        out.push({
          ...base,
          type: 'assistant/message',
          id: `${message.id}-r`,
          display: { cat: 'reasoning', text: reasoning, parts: [{ kind: 'reasoning', text: reasoning }] },
        })
      if (reply)
        out.push({
          ...base,
          type: 'assistant/message',
          id: String(message.id),
          display: { cat: 'assistant', text: reply, parts: [{ kind: 'text', text: reply }] },
        })
      return out
    }
    case 'tool/call': {
      const args = parse(event.data.arguments)
      return [
        {
          ...base,
          type: 'tool/call',
          id: String(event.data.callId),
          display: { cat: 'tool-call', name: event.data.name, title: event.data.name, kind: 'other', arg: brief(args), rawInput: args },
        },
      ]
    }
    case 'tool/result': {
      const { message, error } = event.data
      const raw = text(message.content as readonly { type: string; text?: string }[])
      const { text: output, truncated } = truncateUtf8(raw, OUTPUT_BYTES)
      // Mesh 工具把失败写在结果的 error 字段里，不抛错。
      const value = parse(raw)
      const isError = message.isError === true || error !== undefined || Boolean(value && typeof value === 'object' && (value as { error?: unknown }).error)
      return [
        {
          ...base,
          type: 'tool/result',
          id: String(message.toolCallId),
          display: {
            cat: 'tool-result',
            status: isError ? 'failed' : 'done',
            output,
            exitCode: null,
            changes: null,
            isError,
            ...(truncated ? { outputTruncated: true } : {}),
          },
        },
      ]
    }
    default:
      return []
  }
}
