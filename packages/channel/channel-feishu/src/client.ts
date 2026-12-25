import { type Env, isSecretRef, resolveSecretRef } from '@agent-mesh/infra/secrets'
import { object, reasonOf } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'
import { UPLOAD_TIMEOUT_MS, uploadFile } from './outbound.ts'

export const FEISHU_ORIGIN = 'https://open.feishu.cn'
const REFRESH_MARGIN_MS = 5 * 60_000
const DEFAULT_TIMEOUT_MS = 10_000
const ERROR_CHARS = 300
export const FEISHU_MAX_TEXT_CHARS = 4_000

export type FeishuFetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, 'status' | 'text'>>
/** neverSent 表示连接都没建立，对方肯定没收到这次请求。 */
export type FeishuFailure = { status: 'failed' | 'unknown'; error: string; httpStatus?: number; code?: number; neverSent?: true }
export type FeishuApiResult = { status: 'ok'; body: Record<string, unknown> } | FeishuFailure
export type FeishuToken = { value: string; appSecret: string; refreshAt: number }
export type FeishuCredentials = { appId: string; appSecret: string }
export type FeishuCredentialsResolver = () => FeishuCredentials | FeishuFailure

export type FeishuSendResult = { status: 'sent' } | { status: 'failed' | 'unknown'; error: string }

export interface FeishuMessage {
  chatId: string
  /** 单独一行的标题。 */
  title?: string
  text: string
  format: 'plain' | 'markdown'
  /** 末尾一行的来源。 */
  from?: string
  /** 跟在正文后面发出的文件，本机绝对路径。 */
  files?: readonly string[]
}

export function redactFeishuError(text: string, secrets: readonly string[]): string {
  // 对原文及 JSON 转义值脱敏。通用 sanitize 会跳过短秘密，故引用值在此处理。
  const variants = secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)])
  for (const variant of variants.filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(variant, () => '[REDACTED]')
  }
  text = sanitize(text).replace(/\bt-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
  return Array.from(text).slice(0, ERROR_CHARS).join('')
}

export function splitFeishuText(text: string, maxChars = FEISHU_MAX_TEXT_CHARS): string[] {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return chars.length === 0 ? [] : [text]
  const chunks: string[] = []
  let start = 0
  while (start < chars.length) {
    let end = Math.min(start + maxChars, chars.length)
    if (end < chars.length) {
      // 尽量在段落换行处切分，避免把一行硬截断；找不到合适换行再按上限直切。
      const minSplit = Math.max(start + 1, end - Math.min(500, Math.floor(maxChars / 4)))
      for (let i = end - 1; i >= minSplit; i -= 1) {
        if (chars[i] === '\n') {
          end = i + 1
          break
        }
      }
    }
    chunks.push(chars.slice(start, end).join(''))
    start = end
  }
  return chunks
}

export interface FeishuRequestOptions {
  method: 'GET' | 'POST' | 'DELETE'
  path: string
  /** FormData 按 multipart 发，其余按 JSON 发。 */
  body?: unknown
  token?: string
  secrets: readonly string[]
  fetch: FeishuFetchLike
  origin?: string
  timeoutMs?: number
  headers?: Record<string, string>
}

/** 域名解析、建立连接或 TLS 握手就失败了。整体超时分不清断在哪一步，不算。 */
function neverConnected(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; syscall?: string; message?: string; errors?: { syscall?: string }[] } } | undefined)?.cause
  const connecting = (syscall?: string) => syscall === 'connect' || syscall === 'getaddrinfo'
  return (
    connecting(cause?.syscall) ||
    cause?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    Boolean(cause?.errors?.length && cause.errors.every((e) => connecting(e.syscall))) ||
    Boolean(cause?.message?.includes('before secure TLS connection was established'))
  )
}

export async function feishuApiRequest(options: FeishuRequestOptions): Promise<FeishuApiResult> {
  const origin = options.origin ?? FEISHU_ORIGIN
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)
  const form = options.body instanceof FormData ? options.body : undefined
  const headers: Record<string, string> = {
    // multipart 的类型和分隔符由 fetch 按正文生成。
    ...(options.method === 'POST' && !form ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...options.headers,
  }

  let response: Awaited<ReturnType<FeishuFetchLike>>
  try {
    response = await options.fetch(origin + options.path, {
      method: options.method,
      redirect: 'error',
      headers,
      ...(options.method === 'POST' ? { body: form ?? JSON.stringify(options.body) } : {}),
      signal,
    })
  } catch (error) {
    return { status: 'unknown', error: signal.aborted ? '飞书请求超时' : '飞书请求失败', ...(neverConnected(error) ? { neverSent: true } : {}) }
  }

  const status = response.status
  const rejected = status >= 400 && status < 500
  const successful = status >= 200 && status < 300
  const raw = await response.text().catch(() => '')
  if (!successful && !rejected) return { status: 'unknown', error: `HTTP ${status}`, httpStatus: status }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    if (rejected) return { status: 'failed', error: redactFeishuError(raw.trim() || `HTTP ${status}`, options.secrets), httpStatus: status }
    return { status: 'unknown', error: signal.aborted ? '飞书请求超时' : '飞书响应不是有效 JSON', httpStatus: status }
  }

  const code = object(data) ? data.code : undefined
  const businessError = typeof code === 'number' && code !== 0
  if (rejected || businessError) {
    const msg = object(data) && typeof data.msg === 'string' ? data.msg : ''
    const echoedToken = object(data) && typeof data.tenant_access_token === 'string' ? data.tenant_access_token : ''
    return {
      status: 'failed',
      error: redactFeishuError(msg || (rejected ? `HTTP ${status}` : `飞书业务码 ${code}`), [...options.secrets, echoedToken]),
      httpStatus: status,
      ...(typeof code === 'number' ? { code } : {}),
    }
  }
  if (!object(data) || code !== 0) return { status: 'unknown', error: '飞书响应缺少有效业务码', httpStatus: status }
  return { status: 'ok', body: data }
}

class FeishuTokenProvider {
  #resolveCredentials: FeishuCredentialsResolver
  #fetch: FeishuFetchLike
  #now: () => number
  #timeoutMs: number
  #origin: string
  #token?: FeishuToken
  #refresh?: Promise<FeishuToken | FeishuFailure>

  constructor(
    resolveCredentials: FeishuCredentialsResolver,
    options: { fetch?: FeishuFetchLike; now?: () => number; timeoutMs?: number; origin?: string } = {},
  ) {
    this.#resolveCredentials = resolveCredentials
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init))
    this.#now = options.now ?? Date.now
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#origin = options.origin ?? FEISHU_ORIGIN
  }

  currentSecrets(): string[] {
    return [this.#token?.value ?? '', this.#token?.appSecret ?? ''].filter(Boolean)
  }

  async #fetchToken(): Promise<FeishuToken | FeishuFailure> {
    const creds = this.#resolveCredentials()
    if ('status' in creds) return creds
    const { appId, appSecret } = creds
    if (!appId.trim() || !appSecret.trim()) {
      return { status: 'failed', error: '飞书应用凭据缺失' }
    }

    const startedAt = this.#now()
    // 自建应用获取 tenant_access_token，expire 的单位为秒。
    // https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal
    const result = await feishuApiRequest({
      method: 'POST',
      path: '/open-apis/auth/v3/tenant_access_token/internal',
      body: { app_id: appId, app_secret: appSecret },
      secrets: [appSecret, this.#token?.value ?? '', this.#token?.appSecret ?? ''],
      fetch: this.#fetch,
      origin: this.#origin,
      timeoutMs: this.#timeoutMs,
    })
    if (result.status !== 'ok') return result

    const { tenant_access_token: value, expire } = result.body
    if (typeof value !== 'string' || !value.trim() || typeof expire !== 'number' || !Number.isFinite(expire) || expire <= 0) {
      return { status: 'unknown', error: '飞书 token 响应缺少有效凭据或有效期' }
    }
    const token: FeishuToken = { value, appSecret, refreshAt: startedAt + expire * 1000 - REFRESH_MARGIN_MS }
    this.#token = token
    return token
  }

  async getToken(): Promise<FeishuToken | FeishuFailure> {
    if (this.#token && this.#now() < this.#token.refreshAt) {
      return this.#token
    }
    this.#refresh ??= this.#fetchToken().finally(() => {
      this.#refresh = undefined
    })
    return this.#refresh
  }
}

export function createPlaintextTokenProvider(
  credentials: FeishuCredentials,
  options: { fetch?: FeishuFetchLike; now?: () => number; timeoutMs?: number; origin?: string } = {},
): FeishuTokenProvider {
  return new FeishuTokenProvider(() => credentials, options)
}

/** 飞书把夹在字中间的一对 ~ 当成下划线，「6~11 度」要写成「6～11 度」。代码和网址里的不动。 */
const rangeTildes = (text: string) =>
  text.replace(/(```[\s\S]*?(?:```|$)|`[^`\n]*`|https?:\/\/\S+)|(?<=[^\s~/])~(?=[^\s~/])/g, (_, kept?: string) => kept ?? '～')

/**
 * 写好的 Markdown 发富文本的 md 标签，命令输出这类原样文字发文本消息。两种都是普通气泡，不发卡片。
 * 带标题或来源的发富文本，各占一段：标题加粗，来源像落款，原样文字一行一段、不解析标记。
 * 来源用 text 标签，行首的「- 」照原样显示，放进 md 标签会变成列表圆点。
 */
export function messageBody(
  text: string,
  format: 'plain' | 'markdown',
  { title, from }: Pick<FeishuMessage, 'title' | 'from'> = {},
): { msg_type: string; content: string } {
  const post = (content: object[][]) => ({ msg_type: 'post', content: JSON.stringify({ zh_cn: { content } }) })
  const markdown = () => [[{ tag: 'md', text: rangeTildes(text) }]]
  if (!title && !from) return format === 'plain' ? { msg_type: 'text', content: JSON.stringify({ text }) } : post(markdown())
  const body = !text ? [] : format === 'markdown' ? markdown() : text.split('\n').map((line) => [{ tag: 'text', text: line }])
  // 中英文之间留一个空格。
  const signature = from && `- 来自${/^\w/.test(from) ? ' ' : ''}${from}`
  return post([...(title ? [[{ tag: 'text', text: title, style: ['bold'] }]] : []), ...body, ...(signature ? [[{ tag: 'text', text: signature }]] : [])])
}

export class FeishuClient {
  #tokens: FeishuTokenProvider
  #fetch: FeishuFetchLike
  #timeoutMs: number
  #origin: string

  constructor(
    credentials: { appId: string; appSecret: string },
    options: { fetch?: FeishuFetchLike; env?: Env; now?: () => number; timeoutMs?: number; origin?: string } = {},
  ) {
    const env = options.env ?? process.env
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init))
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#origin = options.origin ?? FEISHU_ORIGIN
    this.#tokens = new FeishuTokenProvider(
      () => {
        if (!isSecretRef(credentials.appSecret)) return { status: 'failed', error: '飞书 appSecret 必须使用 env: 或 envfile: 引用' }
        const appSecret = resolveSecretRef(credentials.appSecret, env)
        const appId = resolveSecretRef(credentials.appId, env)
        if (typeof appSecret !== 'string' || !appSecret.trim() || typeof appId !== 'string' || !appId.trim()) {
          return { status: 'failed', error: '飞书应用凭据缺失' }
        }
        return { appId, appSecret }
      },
      { fetch: this.#fetch, now: options.now, timeoutMs: this.#timeoutMs, origin: this.#origin },
    )
  }

  /** 拿令牌并调用接口。没拿到令牌时肯定没发出去。 */
  async #call(path: string, body: unknown, timeoutMs = this.#timeoutMs): Promise<FeishuApiResult> {
    const token = await this.#tokens.getToken()
    if ('status' in token) return { status: 'failed', error: token.error }
    const secrets = [token.value, token.appSecret]
    const result = await feishuApiRequest({ method: 'POST', path, body, token: token.value, secrets, fetch: this.#fetch, origin: this.#origin, timeoutMs })
    return result.status === 'unknown' && result.neverSent ? { ...result, status: 'failed' } : result
  }

  // https://open.feishu.cn/document/server-docs/im-v1/message/create
  // https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json
  #post(chatId: string, message: { msg_type: string; content: string }): Promise<FeishuApiResult> {
    return this.#call('/open-apis/im/v1/messages?receive_id_type=chat_id', { receive_id: chatId, ...message })
  }

  /** 发一个文件，返回没发成的原因。 */
  async #sendFile(chatId: string, path: string): Promise<string | undefined> {
    try {
      const uploaded = await uploadFile(path, (url, form) => this.#call(url, form, UPLOAD_TIMEOUT_MS))
      const result = uploaded.status === 'ok' ? await this.#post(chatId, uploaded.message) : uploaded
      return result.status === 'ok' ? undefined : result.error
    } catch (error) {
      return reasonOf(error)
    }
  }

  /**
   * 长正文分段发，标题在第一段，来源在最后一段，有一段没发成就停下。已经发出过一段的算结果不确定，不能再全文补发。
   * 一段都没发、令牌没拿到或连接没建立的，用户肯定没收到，算 failed。文件在正文之后逐个发，没发成的在会话里写明。
   */
  async send({ chatId, title, text, format, from, files = [] }: FeishuMessage): Promise<FeishuSendResult> {
    let begun = false
    const chunks = splitFeishuText(text)
    if (!chunks.length) chunks.push('')
    for (const [i, chunk] of chunks.entries()) {
      const result = await this.#post(chatId, messageBody(chunk, format, { title: i ? undefined : title, from: i === chunks.length - 1 ? from : undefined }))
      if (result.status !== 'ok') return { status: begun ? 'unknown' : result.status, error: result.error }
      begun = true
    }
    const lost: string[] = []
    for (const path of files) {
      const error = await this.#sendFile(chatId, path)
      if (error) lost.push(`${path}：${error}`)
    }
    if (!lost.length) return { status: 'sent' }
    const error = `有文件没发成：\n${lost.join('\n')}`
    await this.#post(chatId, messageBody(error, 'plain'))
    return { status: 'unknown', error }
  }
}
