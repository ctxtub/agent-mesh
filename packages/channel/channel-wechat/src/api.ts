// 移植 DSH dsh-bot 的 iLink 客户端，改编自 @xmanrui/dsh-im 5.10.0
// src/channels/weixin/weixin-api.mjs (MIT License, Copyright (c) 2026 xmanrui)
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

interface Media {
  encrypt_query_param?: string
  full_url?: string
  aes_key?: string
}
interface Attachment {
  len?: number | string
  file_name?: string
  media?: Media
  aeskey?: string
}
interface Item {
  type?: number
  text_item?: { text?: string }
  voice_item?: { text?: string }
  file_item?: Attachment
  image_item?: Attachment
  video_item?: object
  msg_id?: string | number
  create_time_ms?: number
  update_time_ms?: number
  ref_msg?: { title?: string; message_item?: Item; create_time_ms?: number; update_time_ms?: number }
}
export interface WeixinMessage {
  message_id?: string | number
  client_id?: string
  from_user_id?: string
  group_id?: string
  message_type?: number
  context_token?: string
  create_time_ms?: string | number
  seq?: string | number
  item_list?: Item[]
}
interface Reply {
  ret?: number | string
  errcode?: number | string
  errmsg?: string
  err_msg?: string
  get_updates_buf?: string
  msgs?: WeixinMessage[]
  typing_ticket?: string
  upload_full_url?: string
  upload_param?: string
}
interface Session {
  baseUrl: string
  token: string
  signal?: AbortSignal
}
interface Recipient extends Session {
  toUserId: string
  contextToken?: string
  clientId?: string
  runId?: string
}
interface SendMedia extends Recipient {
  file: { fileName: string; bytes: Buffer }
}
interface Http {
  fetchImpl: typeof fetch
  timers: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>
}
interface RequestOptions extends Session {
  endpoint: string
  body: Record<string, unknown>
  timeoutMs?: number
  reject: [string, string]
}
interface ErrorInfo {
  status?: number
  providerCode?: string
  providerMessage?: string
}
const WEIXIN_PROTOCOL_VERSION = '2.4.6'
const WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const WEIXIN_MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024

const WEIXIN_CDN_HOST = 'novac2c.cdn.weixin.qq.com'
const ILINK_APP_ID = 'bot'
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
// 上传按进度判超时（照 dsh-im）：边加密边上传，60 秒没有任何进展才算超时，慢网络下大文件也能传完
const CDN_UPLOAD_IDLE_TIMEOUT_MS = 60_000
const CDN_UPLOAD_CHUNK_BYTES = 64 * 1024
const WEIXIN_CDN_UPLOAD_ATTEMPTS = 2
const TEXT_SEND_RETRY_DELAYS_MS = [400, 1_200]

/** 平台或网络层的错误：code 是 network-error / timeout / http-error / invalid-response / send-rejected 等；平台信息在请求边界脱敏。 */
export class WeixinApiError extends Error {
  readonly status?: number
  readonly providerCode?: string
  readonly providerMessage?: string
  constructor(
    readonly code: string,
    message: string,
    options: ErrorInfo = {},
  ) {
    super(message)
    this.name = 'WeixinApiError'

    this.status = options.status
    this.providerCode = options.providerCode
    if (options.providerMessage !== undefined) this.providerMessage = options.providerMessage
  }
}

function nonEmptyString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function safeProviderCode(value: unknown) {
  const code = value === undefined || value === null ? null : String(value).trim()
  return code && /^-?[A-Za-z0-9_.:-]{1,160}$/.test(code) ? code : undefined
}

/** 响应里 ret / errcode 非 0 时返回平台错误码字符串，否则 null。 */
function rejectedProviderResponse(value: Reply, fields: ('ret' | 'errcode')[] = ['ret', 'errcode']) {
  if (!value || typeof value !== 'object') return null
  for (const field of fields) {
    if (value[field] !== undefined && value[field] !== 0 && value[field] !== '0') {
      return safeProviderCode(value[field]) ?? 'rejected'
    }
  }
  return null
}

// ───────── 密钥与解密 ─────────

function strictBase64(value: unknown) {
  const text = nonEmptyString(value)
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  return Buffer.from(text, 'base64')
}

/** 解析 iLink 图片 / 文件条目里两种 AES key 编码。 */
function parseWeixinAesKey(item: Attachment) {
  const directHex = nonEmptyString(item?.aeskey)
  if (directHex) {
    if (!/^[0-9a-fA-F]{32}$/.test(directHex)) {
      throw new WeixinApiError('invalid-media-key', '微信媒体的加密密钥无效。')
    }
    return Buffer.from(directHex, 'hex')
  }
  const encoded = strictBase64(item?.media?.aes_key)
  if (encoded?.length === 16) return encoded
  if (encoded?.length === 32 && /^[0-9a-fA-F]{32}$/.test(encoded.toString('ascii'))) {
    return Buffer.from(encoded.toString('ascii'), 'hex')
  }
  throw new WeixinApiError('invalid-media-key', '微信媒体的加密密钥无效。')
}

function decryptWeixinMedia(ciphertext: Buffer, key: Buffer) {
  if (key.length !== 16 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new WeixinApiError('invalid-media-ciphertext', '微信媒体的加密数据无效。')
  }
  try {
    const decipher = createDecipheriv('aes-128-ecb', key, null)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new WeixinApiError('media-decryption-failed', '微信媒体解密失败。')
  }
}

function weixinMediaDownloadUrl(media?: Media) {
  const query = nonEmptyString(media?.encrypt_query_param)
  if (query) {
    return `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(query)}`
  }
  const fullUrl = nonEmptyString(media?.full_url)
  if (!fullUrl) throw new WeixinApiError('missing-media-url', '微信媒体没有可用的下载地址。')
  let url: URL
  try {
    url = new URL(fullUrl)
  } catch {
    throw new WeixinApiError('invalid-media-url', '微信媒体的下载地址无效。')
  }
  if (url.protocol !== 'https:' || url.hostname !== WEIXIN_CDN_HOST || (url.port && url.port !== '443') || !url.pathname.startsWith('/c2c/')) {
    throw new WeixinApiError('untrusted-media-url', '微信媒体的下载地址不受信任。')
  }
  url.username = ''
  url.password = ''
  url.hash = ''
  return url.toString()
}

async function readCiphertext(fetchImpl: typeof fetch, url: string, { signal, maxBytes }: { signal?: AbortSignal; maxBytes: number }) {
  const response = await fetchImpl(new URL(url), { method: 'GET', signal, redirect: 'manual' })
  if (!response?.ok) {
    await response?.body?.cancel?.().catch?.(() => undefined)
    throw new WeixinApiError('media-download-failed', `微信媒体下载失败（HTTP ${response?.status ?? 'unknown'}）。`, { status: response?.status })
  }
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch?.(() => undefined)
    throw new WeixinApiError('media-too-large', `微信媒体超过 ${maxBytes} 字节上限。`)
  }
  if (!response.body) throw new WeixinApiError('invalid-media-ciphertext', '微信媒体的加密数据无效。')
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > maxBytes) throw new WeixinApiError('media-too-large', `微信媒体超过 ${maxBytes} 字节上限。`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function extractMedia(
  message: WeixinMessage,
  itemKey: 'file_item' | 'image_item',
  { fetchImpl, defaultName }: { fetchImpl: typeof fetch; defaultName: string },
) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function')
  const result = []
  for (const item of message?.item_list ?? []) {
    const mediaItem = item?.[itemKey]
    if (!mediaItem || typeof mediaItem !== 'object') continue
    const index: number = result.length
    const declared = Number(mediaItem.len)
    const fileName = itemKey === 'file_item' ? nonEmptyString(mediaItem.file_name) : null
    result.push({
      name: fileName ?? (index === 0 ? defaultName : `${defaultName}-${index + 1}`),
      ...(Number.isFinite(declared) && declared >= 0 ? { size: declared } : {}),
      /** 下载并解密；maxBytes 是明文上限。 */
      load: async ({ signal, maxBytes = WEIXIN_MAX_DOWNLOAD_BYTES }: { signal?: AbortSignal; maxBytes?: number } = {}) => {
        signal?.throwIfAborted()
        const key = parseWeixinAesKey(mediaItem)
        const url = weixinMediaDownloadUrl(mediaItem.media)
        const ciphertext = await readCiphertext(fetchImpl, url, { signal, maxBytes: maxBytes + 16 }).catch((error) => {
          if (error instanceof WeixinApiError) throw error
          throw new WeixinApiError('media-download-failed', '微信媒体下载失败。')
        })
        const plain = decryptWeixinMedia(ciphertext, key)
        if (plain.length > maxBytes) throw new WeixinApiError('media-too-large', `微信媒体超过 ${maxBytes} 字节上限。`)
        return plain
      },
    })
  }
  return result
}

export function extractWeixinImages(message: WeixinMessage, { fetchImpl = globalThis.fetch } = {}) {
  return extractMedia(message, 'image_item', { fetchImpl, defaultName: 'image' })
}

export function extractWeixinFiles(message: WeixinMessage, { fetchImpl = globalThis.fetch } = {}) {
  return extractMedia(message, 'file_item', { fetchImpl, defaultName: 'file' })
}

// ───────── 地址与请求 ─────────

function isWeixinHost(hostname: string) {
  const normalized = hostname.toLowerCase().replace(/\.$/, '')
  return normalized === 'weixin.qq.com' || normalized.endsWith('.weixin.qq.com') || normalized === 'wechat.com' || normalized.endsWith('.wechat.com')
}

export function normalizeWeixinApiBaseUrl(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new WeixinApiError('invalid-base-url', '微信服务返回了无效的连接地址。')
  }
  if (url.protocol !== 'https:' || !isWeixinHost(url.hostname) || (url.port !== '' && url.port !== '443')) {
    throw new WeixinApiError('untrusted-base-url', '微信服务返回了不受信任的连接地址。')
  }
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

function authenticatedHeaders(token: string) {
  const headers: Record<string, string> = {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
  }
  if (nonEmptyString(token)) headers.Authorization = `Bearer ${token.trim()}`
  return headers
}

function baseInfo() {
  return { channel_version: WEIXIN_PROTOCOL_VERSION, bot_agent: 'DeepSeekHarness/1.1.0' }
}

function aesEcbPaddedSize(size: number) {
  return Math.ceil((size + 1) / 16) * 16
}

// 拒绝响应可能回显 Authorization、context_token 或 typing_ticket，先清理再截断。
// fetch、JSON.parse 等底层异常也可能带请求头或正文，不把它们挂到 cause。
function checkReply(reply: Reply, request: RequestOptions) {
  const code = [reply.errcode, reply.ret].some((value) => String(value) === '-14') ? '-14' : rejectedProviderResponse(reply, ['errcode', 'ret'])
  if (!code) return
  const msg = request.body.msg as { context_token?: string } | undefined
  const secrets = [
    request.token,
    request.body.context_token,
    msg?.context_token,
    request.body.typing_ticket,
    request.body.aeskey,
    request.body.get_updates_buf,
    request.body.ilink_user_id,
    request.body.to_user_id,
    (request.body.msg as { to_user_id?: string })?.to_user_id,
  ]
  let description = nonEmptyString(reply.errmsg) ?? nonEmptyString(reply.err_msg) ?? ''
  let providerCode = code
  for (const value of secrets) {
    const secret = nonEmptyString(value)
    if (!secret) continue
    description = description.replaceAll(secret, '[redacted]')
    if (providerCode.includes(secret)) providerCode = 'rejected'
  }
  const [reason, message] = request.reject
  throw new WeixinApiError(code === '-14' ? 'stale-token' : reason, message, {
    providerCode,
    providerMessage: description.slice(0, 300) || undefined,
  })
}

// Node 22 提供原始数字文本，避免相邻的 64 位 message_id 被舍入为同一个键。
function parseReply(raw: string): Reply {
  const reply = JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) => {
    if ((key === 'message_id' || key === 'msg_id') && typeof value === 'number' && context?.source) return context.source
    return value
  })
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error()
  return reply
}

async function requestJson({ fetchImpl, timers }: Http, request: RequestOptions): Promise<Reply> {
  const { baseUrl, endpoint, token, body, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = request
  const url = new URL(endpoint, normalizeWeixinApiBaseUrl(baseUrl))
  const controller = new AbortController()
  signal?.throwIfAborted()
  const timer = timers.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: authenticatedHeaders(token),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new WeixinApiError('http-error', `微信服务请求失败（HTTP ${response.status}）。`, { status: response.status })
    }
    let reply: Reply
    try {
      reply = parseReply(await response.text())
    } catch {
      throw new WeixinApiError('invalid-response', '微信服务返回了无法解析的响应。')
    }
    checkReply(reply, request)
    return reply
  } catch (error) {
    signal?.throwIfAborted()
    if (controller.signal.aborted) throw new WeixinApiError('timeout', '微信服务请求超时。')
    if (error instanceof WeixinApiError) throw error
    throw new WeixinApiError('network-error', '暂时无法访问微信服务。')
  } finally {
    timers.clearTimeout(timer)
  }
}
function trustedUploadUrl(value: string | URL) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new WeixinApiError('invalid-upload-url', '微信服务返回了无效的文件上传地址。')
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== WEIXIN_CDN_HOST ||
    (url.port && url.port !== '443') ||
    url.pathname !== '/c2c/upload' ||
    url.username ||
    url.password
  ) {
    throw new WeixinApiError('untrusted-upload-url', '微信服务返回了不受信任的文件上传地址。')
  }
  url.hash = ''
  return url
}

function cdnUploadUrl(response: Reply, fileKey: string) {
  const fullUrl = nonEmptyString(response?.upload_full_url)
  if (fullUrl) return trustedUploadUrl(fullUrl)
  const uploadParam = nonEmptyString(response?.upload_param)
  if (!uploadParam) throw new WeixinApiError('missing-upload-url', '微信服务没有返回文件上传地址。')
  const url = new URL(`${WEIXIN_CDN_BASE_URL}/upload`)
  url.searchParams.set('encrypted_query_param', uploadParam)
  url.searchParams.set('filekey', fileKey)
  return trustedUploadUrl(url)
}

/** 分块加密产出上传内容：由 fetch 的背压驱动，不额外保留整份密文；每产出一块记一次进展。 */
async function* encryptChunks(bytes: Buffer, key: Buffer, { signal, onProgress }: { signal: AbortSignal; onProgress: () => void }) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  for (let offset = 0; offset < bytes.byteLength; offset += CDN_UPLOAD_CHUNK_BYTES) {
    signal.throwIfAborted()
    const chunk = cipher.update(bytes.subarray(offset, offset + CDN_UPLOAD_CHUNK_BYTES))
    onProgress()
    if (chunk.byteLength) yield chunk
  }
  signal.throwIfAborted()
  onProgress()
  yield cipher.final()
}

async function uploadCdn({ fetchImpl, timers }: Http, url: URL, bytes: Buffer, key: Buffer, { signal }: { signal?: AbortSignal }) {
  let lastError: unknown
  for (let attempt = 1; attempt <= WEIXIN_CDN_UPLOAD_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    let timedOut = false
    let active = true
    let timer: NodeJS.Timeout | null = null
    const onProgress = () => {
      if (!active) return
      if (timer) timers.clearTimeout(timer)
      timer = timers.setTimeout(() => {
        timedOut = true
        controller.abort()
      }, CDN_UPLOAD_IDLE_TIMEOUT_MS)
    }
    const body = encryptChunks(bytes, key, { signal: controller.signal, onProgress })
    let response: Response | undefined
    onProgress()
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(aesEcbPaddedSize(bytes.byteLength)) },
        body: Readable.toWeb(Readable.from(body)) as ReadableStream<Uint8Array>,
        duplex: 'half',
        signal: controller.signal,
        redirect: 'error',
      } as RequestInit & { duplex: 'half' })
      // 服务器已回应，等它的这段时间不算「没进展」
      active = false
      if (timer) timers.clearTimeout(timer)
      if (response.status >= 400 && response.status < 500) {
        throw new WeixinApiError('upload-rejected', `微信文件上传被拒绝（HTTP ${response.status}）。`, { status: response.status })
      }
      if (response.status !== 200) {
        throw new WeixinApiError('upload-failed', `微信文件上传失败（HTTP ${response.status}）。`, { status: response.status })
      }
      const downloadParam = nonEmptyString(response.headers?.get?.('x-encrypted-param'))
      if (!downloadParam) throw new WeixinApiError('invalid-upload-response', '微信文件上传响应缺少下载参数。')
      return downloadParam
    } catch (error) {
      signal?.throwIfAborted()
      // 只对没收到响应（网络错误）和 5xx 再试一次；超时、4xx、响应不完整都直接失败
      if (timedOut) throw new WeixinApiError('upload-timeout', '微信文件上传长时间没有进展，已超时。')
      if (error instanceof WeixinApiError && error.code !== 'upload-failed') throw error
      lastError = error
    } finally {
      active = false
      if (timer) timers.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      await body.return(undefined)
      await response?.body?.cancel?.().catch?.(() => undefined)
    }
  }
  if (lastError instanceof WeixinApiError) throw lastError
  throw new WeixinApiError('upload-failed', '微信文件上传失败。')
}

function messageBody({ toUserId, contextToken, runId }: Recipient, clientId: string, item: Item) {
  return {
    msg: {
      from_user_id: '',
      to_user_id: toUserId.trim(),
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: [item],
      ...(contextToken?.trim() ? { context_token: contextToken.trim() } : {}),
      ...(runId?.trim() ? { run_id: runId.trim() } : {}),
    },
    base_info: baseInfo(),
  }
}

export function createWeixinApi({
  fetchImpl = globalThis.fetch,
  uploadFetchImpl = fetchImpl,
  timers = globalThis,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
}: {
  fetchImpl?: typeof fetch
  uploadFetchImpl?: typeof fetch
  timers?: Http['timers']
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
} = {}) {
  const http = { fetchImpl, timers }
  const cdn = { fetchImpl: uploadFetchImpl, timers }

  async function sendMedia(request: SendMedia, mediaType: 1 | 3) {
    const { baseUrl, token, signal, toUserId, file } = request
    if (!nonEmptyString(toUserId) || !file?.fileName || !Buffer.isBuffer(file.bytes)) throw new TypeError('toUserId and a file are required')
    signal?.throwIfAborted()
    const fileKey = randomBytes(16).toString('hex')
    const aesKey = randomBytes(16)
    const size = aesEcbPaddedSize(file.bytes.length)
    const upload = await requestJson(http, {
      baseUrl,
      token,
      signal,
      endpoint: 'ilink/bot/getuploadurl',
      body: {
        filekey: fileKey,
        media_type: mediaType,
        to_user_id: toUserId.trim(),
        rawsize: file.bytes.length,
        rawfilemd5: createHash('md5').update(file.bytes).digest('hex'),
        filesize: size,
        no_need_thumb: true,
        aeskey: aesKey.toString('hex'),
        base_info: baseInfo(),
      },
      reject: ['upload-url-rejected', '微信服务拒绝了文件上传请求。'],
    })
    const downloadParam = await uploadCdn(cdn, cdnUploadUrl(upload, fileKey), file.bytes, aesKey, { signal })
    const id = nonEmptyString(request.clientId) ?? `mesh-weixin-${randomUUID()}`
    const media = { encrypt_query_param: downloadParam, aes_key: Buffer.from(aesKey.toString('hex')).toString('base64'), encrypt_type: 1 }
    const item =
      mediaType === 1
        ? { type: 2, image_item: { media, mid_size: size } }
        : { type: 4, file_item: { media, file_name: file.fileName, len: String(file.bytes.length) } }
    // 这一步的网络错误可能已经送达，不重试。
    await requestJson(http, {
      baseUrl,
      token,
      signal,
      endpoint: 'ilink/bot/sendmessage',
      body: messageBody(request, id, item),
      reject: ['send-rejected', '微信服务拒绝了文件消息。'],
    })
    return { messageId: id, providerMessageIds: [id] }
  }

  return {
    inboundImages: (message: WeixinMessage) => extractWeixinImages(message, { fetchImpl }),
    inboundFiles: (message: WeixinMessage) => extractWeixinFiles(message, { fetchImpl }),
    async getUpdates({
      getUpdatesBuf = '',
      timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
      ...session
    }: Session & { getUpdatesBuf?: string; timeoutMs?: number }): Promise<Reply> {
      try {
        return await requestJson(http, {
          ...session,
          endpoint: 'ilink/bot/getupdates',
          timeoutMs,
          body: { get_updates_buf: getUpdatesBuf, base_info: baseInfo() },
          reject: ['updates-rejected', '微信消息同步请求被拒绝。'],
        })
      } catch (error) {
        if (error instanceof WeixinApiError && error.code === 'timeout') return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf }
        throw error
      }
    },
    async getConfig({ toUserId, contextToken, ...session }: Recipient) {
      if (!nonEmptyString(toUserId)) throw new TypeError('toUserId is required')
      const reply = await requestJson(http, {
        ...session,
        endpoint: 'ilink/bot/getconfig',
        timeoutMs: 10_000,
        body: { ilink_user_id: toUserId.trim(), ...(contextToken?.trim() ? { context_token: contextToken.trim() } : {}), base_info: baseInfo() },
        reject: ['config-rejected', '微信服务拒绝了机器人配置请求。'],
      })
      return { typingTicket: nonEmptyString(reply.typing_ticket) }
    },
    async sendTyping({ toUserId, typingTicket, status, ...session }: Recipient & { typingTicket: string; status: 1 | 2 }) {
      if (!nonEmptyString(toUserId) || !nonEmptyString(typingTicket)) throw new TypeError('toUserId and typingTicket are required')
      if (status !== 1 && status !== 2) throw new TypeError('typing status must be 1 or 2')
      await requestJson(http, {
        ...session,
        endpoint: 'ilink/bot/sendtyping',
        timeoutMs: 10_000,
        body: { ilink_user_id: toUserId.trim(), typing_ticket: typingTicket.trim(), status, base_info: baseInfo() },
        reject: ['typing-rejected', '微信服务拒绝了输入状态请求。'],
      })
      return true
    },
    async sendText(request: Recipient & { text: string }) {
      const { baseUrl, token, signal, text, toUserId } = request
      if (!nonEmptyString(toUserId) || !nonEmptyString(text)) throw new TypeError('toUserId and text are required')
      const id = nonEmptyString(request.clientId) ?? `mesh-weixin-${randomUUID()}`
      const body = messageBody(request, id, { type: 1, text_item: { text } })
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await requestJson(http, {
            baseUrl,
            token,
            signal,
            endpoint: 'ilink/bot/sendmessage',
            body,
            reject: ['send-rejected', '微信服务拒绝了回复消息。'],
          })
          return { ...response, providerMessageIds: [id] }
        } catch (error) {
          const ms = TEXT_SEND_RETRY_DELAYS_MS[attempt]
          if (ms === undefined || !(error instanceof WeixinApiError) || error.code !== 'network-error' || signal?.aborted) throw error
          await sleep(ms, signal)
        }
      }
    },
    sendFile: (request: SendMedia) => sendMedia(request, 3),
    sendImage: (request: SendMedia) => sendMedia(request, 1),
    notifyStart: (session: Session) =>
      requestJson(http, {
        ...session,
        endpoint: 'ilink/bot/msg/notifystart',
        timeoutMs: 10_000,
        body: { base_info: baseInfo() },
        reject: ['start-rejected', '微信账号连接启动失败。'],
      }),
    notifyStop: (session: Session) =>
      requestJson(http, {
        ...session,
        endpoint: 'ilink/bot/msg/notifystop',
        timeoutMs: 10_000,
        body: { base_info: baseInfo() },
        reject: ['stop-rejected', '微信服务未确认停止通知。'],
      }),
  }
}
// ───────── 入站解析 ─────────

export function extractWeixinText(message: WeixinMessage) {
  for (const item of message?.item_list ?? []) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      const text = item.text_item.text.trim()
      if (text) return text
    }
    if (item?.type === 3 && typeof item.voice_item?.text === 'string') {
      const text = item.voice_item.text.trim()
      if (text) return text
    }
  }
  return null
}

function replyAttachment(item: Item | null) {
  if (item?.type === 2 || (item?.image_item && typeof item.image_item === 'object')) return { kind: 'image' }
  if (item?.type === 3 || (item?.voice_item && typeof item.voice_item === 'object')) return { kind: 'audio' }
  if (item?.type === 4 || (item?.file_item && typeof item.file_item === 'object')) {
    const name = nonEmptyString(item?.file_item?.file_name)
    return { kind: 'file', ...(name ? { name } : {}) }
  }
  if (item?.type === 5 || (item?.video_item && typeof item.video_item === 'object')) return { kind: 'video' }
  return null
}

/** 解析消息里带的一层引用快照：{ messageId?, content?, attachments?, createTimeMs?, updateTimeMs?, unavailableReason? }；没有引用返回 null。 */
export function extractWeixinReplyReference(message: WeixinMessage) {
  const container = (message?.item_list ?? []).find((item) => item?.ref_msg && typeof item.ref_msg === 'object')
  if (!container) return null
  const ref = container.ref_msg
  if (!ref) return null
  const quotedItem = ref.message_item && typeof ref.message_item === 'object' ? ref.message_item : null
  const content = nonEmptyString(quotedItem?.text_item?.text) ?? nonEmptyString(quotedItem?.voice_item?.text) ?? nonEmptyString(ref.title)
  const attachment = replyAttachment(quotedItem)
  const messageId = quotedItem?.msg_id === undefined || quotedItem?.msg_id === null ? null : nonEmptyString(String(quotedItem.msg_id))
  const knownType = quotedItem && [1, 2, 3, 4, 5, 8].includes(quotedItem.type ?? -1)
  const createTimeMs = Number(quotedItem?.create_time_ms ?? ref.create_time_ms)
  const updateTimeMs = Number(quotedItem?.update_time_ms ?? ref.update_time_ms)
  return {
    ...(messageId ? { messageId } : {}),
    ...(content ? { content } : {}),
    ...(attachment ? { attachments: [attachment] } : {}),
    ...(Number.isFinite(createTimeMs) && createTimeMs > 0 ? { createTimeMs } : {}),
    ...(Number.isFinite(updateTimeMs) && updateTimeMs > 0 ? { updateTimeMs } : {}),
    ...(!content && !attachment ? { unavailableReason: quotedItem && !knownType ? 'unsupported' : 'not-delivered' } : {}),
  }
}

export function weixinMessageId(message: WeixinMessage) {
  if (message?.message_id !== undefined && message.message_id !== null) return String(message.message_id)
  return nonEmptyString(message?.client_id)
}

/** 按 seq（否则 create_time_ms）排序一批消息；缺字段时保持原序。 */
export function orderWeixinMessages(messages?: WeixinMessage[]): WeixinMessage[] {
  if (!Array.isArray(messages)) return []
  if (messages.length < 2) return messages
  const field = (['seq', 'create_time_ms'] as const).find((name) =>
    messages.every(
      (m) =>
        (typeof m?.[name] === 'number' && Number.isFinite(m[name])) || (typeof m?.[name] === 'string' && m[name].trim() && Number.isFinite(Number(m[name]))),
    ),
  )
  if (!field) return messages
  return messages
    .map((message, index) => ({ message, index, order: Number(message[field]) }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ message }) => message)
}
