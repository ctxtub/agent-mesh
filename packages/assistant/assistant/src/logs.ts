/**
 * 助理运行日志：模型、渠道、语音、设备、派发、定时、记忆等都写进同一个桶，形状一致。
 * 只记发生了什么，不记对话正文；写入前统一脱敏。
 */
import type { ASSISTANT_LOG_LEVELS } from '@agent-mesh/contracts/assistant-commands'
import { uid } from '@agent-mesh/kernel/crypto'
import type { Store } from '@agent-mesh/store'

export type LogLevel = (typeof ASSISTANT_LOG_LEVELS)[number]
export interface LogEntry {
  /** 毫秒时间戳；合并过的是最后一次发生的时间。 */
  at: number
  level: LogLevel
  source: string
  text: string
  /** 短时间内重复发生的次数，只发生一次时不写。 */
  count?: number
}

const TEXT_CHARS = 500
/** 内容相同的记录在这段时间内合并成一条，避免断线重试刷屏。 */
const MERGE_MS = 10 * 60_000
const MERGE_KEYS = 100

export class AssistantLogs {
  #merging = new Map<string, { key: string; entry: LogEntry }>()

  constructor(private readonly p: { store: Pick<Store, 'closed' | 'put' | 'kvPage'>; now(): number; clean(text: string): string }) {}

  write(level: LogLevel, source: string, text: string, at = this.p.now()) {
    const { store } = this.p
    if (store.closed) return
    const line = [...this.p.clean(text)].slice(0, TEXT_CHARS).join('')
    const signature = `${level}\n${source}\n${line}`
    const same = this.#merging.get(signature)
    const merged = same && Math.abs(at - same.entry.at) < MERGE_MS ? same : undefined
    const key = merged?.key ?? uid()
    const entry: LogEntry = { at, level, source, text: line, ...(merged ? { count: (merged.entry.count ?? 1) + 1 } : {}) }
    store.put('assistant-logs', key, entry)
    if (this.#merging.size >= MERGE_KEYS) this.#merging.clear()
    this.#merging.set(signature, { key, entry })
  }

  page(page: number, size: number, level?: LogLevel) {
    const { total, items } = this.p.store.kvPage('assistant-logs', 'at', {
      limit: size,
      offset: (page - 1) * size,
      ...(level ? { equals: { field: 'level', value: level } } : {}),
    })
    const rows = (items as (LogEntry & { key: string })[]).map(({ key, at, level, source, text, count }) => ({
      id: key,
      at,
      level,
      source,
      text,
      ...(count ? { count } : {}),
    }))
    return { items: rows, page, pages: Math.ceil(total / size), total }
  }
}
