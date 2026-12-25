/** 公网入口的审计：一行一条 JSON。只记参数摘要和结果大小，不记结果全文。 */
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { sseMessages } from '@agent-mesh/infra/sse'
import { object, reasonOf } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

const SECRET_KEY = /token|secret|key|password|authorization|cookie|credential/i
const COUNT_KEY = /tokens$/i
const TEXT_KEY = /^(?:text|content|original_text|stdin|body|prompt|message|script|data|payload|memory|fact)$/i
const QUERY_KEY = /^(?:query|q)$/i
const PREVIEW = 80
const ITEMS = 20
const DEPTH = 5
const ERROR_TEXT = 240
/** 连接和握手的请求不记。 */
const QUIET = new Set(['initialize', 'ping', 'server/discover'])

/** 文字里夹带的密钥。先截短再匹配，长文本不会拖慢。 */
const redact = (text: string) =>
  text
    .replace(/\bBearer\s+[\w.~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[\w-]{8,}/g, '[REDACTED]')
    .replace(/([\w-]*(?:token|secret|password|authorization|api[_-]?key)[\w-]*)["']?\s*[:=]\s*(?:"[^"]*"?|'[^']*'?|[^\s,;]+)/gi, '$1=[REDACTED]')
const oneLine = (text: string, max: number) =>
  redact(
    text
      .slice(0, max * 2)
      .replace(/\s+/g, ' ')
      .trim(),
  ).slice(0, max)

function summarizeText(text: string, key: string, personal: boolean): unknown {
  if (personal) {
    if (QUERY_KEY.test(key)) return oneLine(text, PREVIEW)
    if (text.length <= PREVIEW && !TEXT_KEY.test(key)) return redact(text)
    return { length: text.length, sha256: createHash('sha256').update(text).digest('hex').slice(0, 16) }
  }
  if (text.length <= PREVIEW * 1.5 && !TEXT_KEY.test(key)) return redact(text)
  return { length: text.length, preview: redact(text.slice(0, PREVIEW)) }
}

/** 参数摘要：像密钥的整项遮掉，长文字只留长度和开头，私人内容只留长度和哈希。 */
function summarize(value: unknown, personal: boolean, key = '', depth = 0): unknown {
  if (SECRET_KEY.test(key) && !(COUNT_KEY.test(key) && typeof value === 'number')) return '[REDACTED]'
  if (typeof value === 'string') return summarizeText(value, key, personal)
  if (value === null || typeof value !== 'object') return value
  if (depth >= DEPTH) return '[TRUNCATED]'
  if (Array.isArray(value)) {
    const items = value.slice(0, ITEMS).map((item) => summarize(item, personal, key, depth + 1))
    return value.length > ITEMS ? [...items, `(+${value.length - ITEMS})`] : items
  }
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, summarize(item, personal, name, depth + 1)]))
}

/** 结果里有几条：清单是数组长度，对象取它的第一个数组。 */
function count(value: unknown): number | null {
  if (Array.isArray(value)) return value.length
  return object(value) ? (Object.values(value).find(Array.isArray)?.length ?? null) : null
}

/** 工具结果优先看结构化内容，其次看第一段文字是不是 JSON。 */
function countResult(result: Loose): number | null {
  if (!Array.isArray(result.content)) return count(result)
  if (result.structuredContent !== undefined) return count(result.structuredContent)
  try {
    return count(JSON.parse(result.content[0]?.text))
  } catch {
    return result.content.length
  }
}

export interface Visit {
  /** 没通过准入时没有。 */
  caller?: string
  httpMethod: string
  message?: Loose
  /** 已经知道的失败原因，例如凭证不对、上游超时。 */
  reason?: string
  status: number
  /** 回应的正文；太大没留下时没有。 */
  text?: string
  bytes: number
  startedAt: number
}

/** 回应里的结果或错误。 */
function replyOf(text: string | undefined, id: unknown): Loose | undefined {
  if (!text) return undefined
  let messages: unknown[]
  try {
    messages = [JSON.parse(text)]
  } catch {
    messages = sseMessages(text)
  }
  return messages.filter(object).find((message) => 'error' in message || ('result' in message && message.id === id))
}

export class AuditLog {
  readonly #path: string
  readonly #personal: boolean

  constructor(path: string, personal: boolean) {
    this.#path = path
    this.#personal = personal
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // 启动时就建好，路径不对当场报错；沿用的旧文件权限放得宽的，一并收紧。
    closeSync(openSync(path, 'a', 0o600))
    chmodSync(path, 0o600)
  }

  /** 握手和通知不记，被拒绝和失败的都记。写不进去只报到 stderr，不影响调用。 */
  record(visit: Visit): void {
    const { message, status } = visit
    if (status < 400 && (!message || message.id === undefined || QUIET.has(message.method))) return
    try {
      appendFileSync(this.#path, `${JSON.stringify(this.#entry(visit))}\n`, { mode: 0o600 })
    } catch (error) {
      process.stderr.write(`[mcp-public] audit log: ${reasonOf(error)}\n`)
    }
  }

  #entry({ caller, httpMethod, message, reason, status, text, bytes, startedAt }: Visit): Loose {
    const { name, uri, arguments: args } = (object(message?.params) ? message.params : {}) as Loose
    const reply = replyOf(text, message?.id)
    const result = object(reply?.result) ? (reply.result as Loose) : undefined
    const failed = result?.isError === true ? 'tool-error' : status >= 400 ? 'http-error' : reply?.error ? 'rpc-error' : undefined
    const errorText = result?.isError === true ? result.content?.find?.((block: Loose) => typeof block?.text === 'string')?.text : reply?.error?.message
    return {
      time: new Date().toISOString(),
      caller: caller ?? 'unauthenticated',
      method: message?.method ?? httpMethod,
      tool: name ?? uri ?? null,
      target: typeof args?.to === 'string' ? args.to : null,
      argsSummary: args === undefined ? null : summarize(args, this.#personal),
      result: caller === undefined ? 'denied' : (reason ?? failed) ? 'error' : 'ok',
      reason: reason ?? failed ?? null,
      error: typeof errorText === 'string' ? oneLine(errorText, ERROR_TEXT) : null,
      resultItems: result && result.isError !== true ? countResult(result) : null,
      resultBytes: result ? Buffer.byteLength(JSON.stringify(result)) : bytes,
      status,
      durationMs: Date.now() - startedAt,
    }
  }
}
