import type { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { chmod, mkdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  type AssistantChannel,
  type ChannelDeps,
  type ChannelFile,
  type ChannelMessage,
  type ChannelRef,
  type ChannelStatus,
  fileLine,
  sentTime,
  voiceText,
} from '@agent-mesh/contracts/assistant-channel'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { object, reasonOf } from '@agent-mesh/kernel/errors'
import {
  createPlaintextTokenProvider,
  FEISHU_MAX_TEXT_CHARS,
  FEISHU_ORIGIN,
  type FeishuApiResult,
  feishuApiRequest,
  messageBody,
  redactFeishuError,
  splitFeishuText,
} from './client.ts'
import { filterInbound } from './inbound-filter.ts'
import {
  filenameFromContentDisposition,
  imageFileName,
  MAX_MEDIA_BYTES,
  readResponseWithLimit,
  sanitizeDisplayName,
  sanitizeFileName,
  saveMedia,
} from './media.ts'
import { UPLOAD_TIMEOUT_MS, uploadFile } from './outbound.ts'
import { type PendingReaction, ProcessingReactions } from './reaction.ts'
import { FeishuWsClient, type WebSocketConstructor } from './ws.ts'

const MAX_SEEN_IDS = 500
const DEFAULT_TIMEOUT_MS = 10_000
const MEDIA_TIMEOUT_MS = 30_000
const BOT_INFO_RETRY_MS = 5_000
const UNSUPPORTED_MESSAGE_REPLY = '暂不支持这种消息'
const VOICE_OFF_REPLY = '还没有配置语音转写，这条语音听不了，请打字发给我。'
const VOICE_FAILED_REPLY = '这条语音没能转成文字，请再发一次，或者打字发给我。'
const VOICE_SILENT_REPLY = '这条语音里没听到说话，请再发一次，或者打字发给我。'

/** 会处理的消息类型，其余只回一句不支持。 */
const SUPPORTED = new Set(['text', 'post', 'audio', 'image', 'file'])

const IGNORED = { 'unsupported-chat': '不支持的会话类型', 'not-owner': '不是本人发的', 'not-mentioned': '群里没有 @ 机器人' }

export interface FeishuChannelConfig {
  appId: string
  /** 已解析的明文 AppSecret */
  appSecret: string
  ownerOpenIds: string[]
  /** 本人与机器人私聊的会话 */
  ownerChatId?: string
}

export interface FeishuChannelDeps extends ChannelDeps {
  WebSocket?: WebSocketConstructor
  origin?: string
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
  random?: () => number
}

interface PersistedState {
  seenMessageIds: string[]
  lastInboundAt?: number
  /** 加了处理中的表情、还没去掉的消息。 */
  reactions?: PendingReaction[]
}

/** 通过过滤的一条本人消息。 */
interface Incoming {
  message: Record<string, unknown>
  messageId: string
  chatId: string
  messageType: string
  receivedAt: number
}

type DownloadFailure = { status: 'too-large' } | { status: 'failed'; error: string }
type FetchedResource = { status: 'ok'; data: Buffer; contentType: string | null; contentDisposition: string | null } | DownloadFailure
type DownloadResult = { status: 'ok'; path: string } | DownloadFailure

function stripMentionPlaceholders(text: string): string {
  return text
    .replace(/[ \t]*@_user_\d+[ \t]*/g, (match, offset: number, full: string) => {
      const hasBefore = offset > 0 && full[offset - 1] !== '\n'
      const hasAfter = offset + match.length < full.length && full[offset + match.length] !== '\n'
      return hasBefore && hasAfter ? ' ' : ''
    })
    .trim()
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return object(raw) ? raw : null
  try {
    const parsed: unknown = JSON.parse(raw)
    return object(parsed) ? parsed : null
  } catch {
    return null
  }
}

function extractPostBody(parsed: Record<string, unknown>): Record<string, unknown> | null {
  if ('title' in parsed || 'content' in parsed) return parsed
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    const candidate = parsed[locale]
    if (object(candidate)) return candidate
  }
  for (const value of Object.values(parsed)) {
    if (object(value)) return value
  }
  return null
}

/** 富文本里的图片，按出现顺序，重复的只算一次。 */
function postImageKeys(rawContent: unknown): string[] {
  const parsed = parseJsonObject(rawContent)
  const content = parsed && extractPostBody(parsed)?.content
  const nodes = Array.isArray(content) ? content.flat() : []
  return [
    ...new Set(nodes.flatMap((node) => (object(node) && node.tag === 'img' && typeof node.image_key === 'string' && node.image_key ? [node.image_key] : []))),
  ]
}

/**
 * 富文本转成文字，图片在原位置独占一行，images 给出每张图写什么。节点形状见官方文档「接收消息内容」：
 * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
 */
function extractPostText(rawContent: unknown, botOpenId?: string, images?: ReadonlyMap<string, string>): string {
  const parsed = parseJsonObject(rawContent)
  if (!parsed) return ''
  const body = extractPostBody(parsed)
  if (!body) return ''

  const lines: string[] = []
  if (typeof body.title === 'string' && body.title.trim()) {
    lines.push(stripMentionPlaceholders(body.title))
  }
  const paragraphs = Array.isArray(body.content) ? body.content : []
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue
    let line = ''
    const endLine = () => {
      const cleaned = stripMentionPlaceholders(line)
      if (cleaned) lines.push(cleaned)
      line = ''
    }
    for (const node of para) {
      if (!object(node)) continue
      const tag = typeof node.tag === 'string' ? node.tag : ''
      if (tag === 'text' || tag === 'code_block' || tag === 'md') {
        if (typeof node.text === 'string') line += node.text
      } else if (tag === 'a') {
        if (typeof node.text === 'string' && node.text) line += node.text
        else if (typeof node.href === 'string') line += node.href
      } else if (tag === 'at') {
        const uid = typeof node.user_id === 'string' ? node.user_id : typeof node.open_id === 'string' ? node.open_id : ''
        if (botOpenId && uid === botOpenId) continue
        if (typeof node.user_name === 'string' && node.user_name) line += `@${node.user_name}`
        else if (typeof node.text === 'string') line += node.text
      } else if (tag === 'img') {
        endLine()
        lines.push(images?.get(String(node.image_key)) ?? '[图片]')
      } else if (tag === 'media') {
        endLine()
        lines.push('[视频] 暂不支持，未下载')
      }
    }
    endLine()
  }
  return lines.join('\n').trim()
}

function extractPlainTextFromMessage(messageType: string, rawContent: unknown, botOpenId?: string): string {
  if (messageType === 'text') {
    const parsed = parseJsonObject(rawContent)
    const text = parsed && typeof parsed.text === 'string' ? parsed.text : ''
    return stripMentionPlaceholders(text)
  }
  if (messageType === 'post') {
    return extractPostText(rawContent, botOpenId)
  }
  return ''
}

export function createFeishuChannel(config: FeishuChannelConfig, deps: FeishuChannelDeps): AssistantChannel {
  const origin = deps.origin ?? FEISHU_ORIGIN
  const fetchImpl = deps.fetch ?? fetch
  const setTimer = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis)
  const clearTimer = deps.clearTimeout ?? globalThis.clearTimeout.bind(globalThis)
  const channelDir = deps.stateDir // 渠道目录 state/assistant/channels，由装配方创建
  const statePath = join(channelDir, 'feishu.json')
  const deskConfig = { ownerOpenIds: [...config.ownerOpenIds] }

  const tokenProvider = createPlaintextTokenProvider(
    { appId: config.appId, appSecret: config.appSecret },
    { fetch: fetchImpl, now: deps.now, timeoutMs: DEFAULT_TIMEOUT_MS, origin },
  )

  let state: ChannelStatus['state'] = 'stopped'
  let lastInboundAt: number | undefined
  let lastError: string | undefined
  let botOpenId: string | undefined
  let closed = true
  let startupGen = 0
  let alerted = false
  let botInfoTimer: ReturnType<typeof globalThis.setTimeout> | null = null

  const seenSet = new Set<string>()
  const seenOrder: string[] = []
  const pendingHandlers = new Set<Promise<void>>()
  let inboundChain: Promise<void> = Promise.resolve()
  let stateWriteChain: Promise<void> = Promise.resolve()
  /** 连接已关，状态文件可能已由新的实例接管。 */
  let ended = false
  const reactions = new ProcessingReactions({
    appId: config.appId,
    request: (method, path, body) => call(path, body, { method }),
    persist: persistState,
    log: (level, text) => deps.log(level, redactFeishuError(text, secrets())),
    setTimer,
    clearTimer,
  })

  function secrets(): string[] {
    return [config.appSecret, ...tokenProvider.currentSecrets()]
  }

  function redact(err: unknown): string {
    const raw = reasonOf(err)
    return redactFeishuError(raw, secrets())
  }

  function reportError(err: unknown): void {
    const msg = redact(err)
    lastError = msg
    deps.report(new Error(msg))
  }

  function alertOnce(message: string): void {
    if (alerted) return
    alerted = true
    deps.alert(redactFeishuError(message, secrets()))
  }

  function loadState(): void {
    try {
      const raw = readFileSync(statePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!object(parsed)) return
      if (Array.isArray(parsed.seenMessageIds)) {
        const ids = parsed.seenMessageIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        for (const id of ids.slice(-MAX_SEEN_IDS)) {
          if (!seenSet.has(id)) {
            seenSet.add(id)
            seenOrder.push(id)
          }
        }
      }
      if (typeof parsed.lastInboundAt === 'number' && Number.isFinite(parsed.lastInboundAt)) {
        lastInboundAt = parsed.lastInboundAt
      }
      reactions.restore(parsed.reactions)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        reportError(err)
      }
    }
  }

  function persistState(): Promise<void> {
    if (ended) return stateWriteChain
    const pending = reactions.pending()
    const snapshot: PersistedState = {
      seenMessageIds: [...seenOrder],
      ...(lastInboundAt !== undefined ? { lastInboundAt } : {}),
      ...(pending.length ? { reactions: pending } : {}),
    }
    const payload = `${JSON.stringify(snapshot, null, 2)}\n`
    stateWriteChain = stateWriteChain
      .then(async () => {
        await mkdir(deps.stateDir, { recursive: true, mode: 0o700 })
        await chmod(deps.stateDir, 0o700)
        await atomicWrite(statePath, payload, { mode: 0o600 })
      })
      .catch((err) => {
        reportError(err)
      })
    return stateWriteChain
  }

  function markSeen(messageId: string): boolean {
    if (seenSet.has(messageId)) return false
    seenSet.add(messageId)
    seenOrder.push(messageId)
    while (seenOrder.length > MAX_SEEN_IDS) {
      const evicted = seenOrder.shift()
      if (evicted !== undefined) seenSet.delete(evicted)
    }
    return true
  }

  async function fetchBotOpenId(): Promise<{ ok: true; openId: string } | { ok: false; retryable: boolean; error: string }> {
    const token = await tokenProvider.getToken()
    if ('status' in token) {
      return {
        ok: false,
        retryable: token.status === 'unknown',
        error: redactFeishuError(token.error, secrets()),
      }
    }

    const result = await feishuApiRequest({
      method: 'GET',
      path: '/open-apis/bot/v3/info',
      token: token.value,
      secrets: secrets(),
      fetch: fetchImpl,
      origin,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    })
    if (result.status !== 'ok') {
      const authError = result.httpStatus === 401 || result.httpStatus === 403
      return {
        ok: false,
        retryable: !authError && result.status === 'unknown',
        error: redactFeishuError(result.error, secrets()),
      }
    }

    const bot = object(result.body.bot) ? result.body.bot : object(result.body.data) && object(result.body.data.bot) ? result.body.data.bot : null
    const openId = bot && typeof bot.open_id === 'string' ? bot.open_id.trim() : ''
    if (!openId) {
      return { ok: false, retryable: true, error: '飞书 bot/v3/info 响应缺少 open_id' }
    }
    return { ok: true, openId }
  }

  async function fetchQuotedText(parentId: string): Promise<string> {
    const token = await tokenProvider.getToken()
    if ('status' in token) return ''

    const result = await feishuApiRequest({
      method: 'GET',
      path: `/open-apis/im/v1/messages/${encodeURIComponent(parentId)}`,
      token: token.value,
      secrets: secrets(),
      fetch: fetchImpl,
      origin,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    })
    if (result.status !== 'ok') return ''

    const data = object(result.body.data) ? result.body.data : null
    const items = data && Array.isArray(data.items) ? data.items : []
    const first = items[0]
    if (!object(first)) return ''

    const msgType = typeof first.msg_type === 'string' ? first.msg_type : typeof first.message_type === 'string' ? first.message_type : ''
    const rawContent = object(first.body) && typeof first.body.content === 'string' ? first.body.content : first.content
    return extractPlainTextFromMessage(msgType, rawContent, botOpenId)
  }

  // 图片和富文本里的图用 type=image，文件和语音用 type=file。
  // https://open.feishu.cn/document/server-docs/im-v1/message/get-2
  async function fetchResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<FetchedResource> {
    const token = await tokenProvider.getToken()
    if ('status' in token) {
      return { status: 'failed', error: redactFeishuError(token.error, secrets()) }
    }

    const signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS)
    const url = `${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${type}`

    let response: Response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Bearer ${token.value}` },
        signal,
      })
    } catch {
      return { status: 'failed', error: signal.aborted ? '飞书附件下载超时' : '飞书附件下载失败' }
    }

    if (response.status < 200 || response.status >= 300) {
      const text = await response.text().catch(() => '')
      return {
        status: 'failed',
        error: redactFeishuError(text.trim() || `飞书附件下载 HTTP ${response.status}`, secrets()),
      }
    }

    let body: { tooLarge: true } | { tooLarge: false; data: Buffer }
    try {
      body = await readResponseWithLimit(response, MAX_MEDIA_BYTES)
    } catch {
      return { status: 'failed', error: signal.aborted ? '飞书附件下载超时' : '飞书附件读取失败' }
    }
    if (body.tooLarge) return { status: 'too-large' }
    return {
      status: 'ok',
      data: body.data,
      contentType: response.headers.get('content-type'),
      contentDisposition: response.headers.get('content-disposition'),
    }
  }

  async function downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    { name, prefix = '' }: { name?: string; prefix?: string } = {},
  ): Promise<DownloadResult> {
    const body = await fetchResource(messageId, fileKey, type)
    if (body.status !== 'ok') return body

    const safeName =
      type === 'image'
        ? imageFileName(body.contentDisposition, body.contentType)
        : sanitizeFileName(name ?? filenameFromContentDisposition(body.contentDisposition), 'file')
    return { status: 'ok', path: await saveMedia(deps.mediaDir, deps.now(), messageId, `${prefix}${safeName}`, body.data) }
  }

  /** 下载一张图，返回写进正文的那一行；下载成的加进 saved。 */
  async function imageLine(messageId: string, imageKey: string, saved: ChannelFile[], prefix?: string): Promise<string> {
    const downloaded = await downloadResource(messageId, imageKey, 'image', { prefix })
    if (downloaded.status === 'ok') {
      const file: ChannelFile = { kind: 'image', name: `图片${extname(downloaded.path)}`, path: downloaded.path }
      saved.push(file)
      return fileLine(file)
    }
    if (downloaded.status === 'too-large') return '[图片] 超过 30 MB 上限，未下载'
    reportError(new Error(downloaded.error))
    return '[图片] 下载失败'
  }

  /** 语音转成的文字，录音加进 saved；没转成时返回要回给用户的那句话，录音也不留。 */
  async function hear(messageId: string, rawContent: unknown, saved: ChannelFile[]): Promise<{ text: string } | { reply: string }> {
    if (!deps.transcribe) return { reply: VOICE_OFF_REPLY }
    const content = parseJsonObject(rawContent)
    const fileKey = content && typeof content.file_key === 'string' ? content.file_key.trim() : ''
    try {
      if (!fileKey) throw new Error('飞书语音缺少文件标识')
      const audio = await fetchResource(messageId, fileKey, 'file')
      if (audio.status !== 'ok') throw new Error(audio.status === 'too-large' ? '飞书语音超过 30 MB 上限' : audio.error)
      // 飞书语音是 Ogg 封装的 Opus，转写接口按扩展名认格式。
      const text = await deps.transcribe({ data: audio.data, name: 'voice.ogg', type: 'audio/ogg' })
      if (!text) return { reply: VOICE_SILENT_REPLY }
      await keepVoice(messageId, audio.data, Number(content?.duration), saved)
      return { text }
    } catch (err) {
      reportError(err)
      return { reply: VOICE_FAILED_REPLY }
    }
  }

  /** 录音留着给网页听。存不下来不影响这条消息。时长是毫秒：https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content */
  async function keepVoice(messageId: string, data: Buffer, ms: number, saved: ChannelFile[]): Promise<void> {
    try {
      const path = await saveMedia(deps.mediaDir, deps.now(), messageId, 'voice.ogg', data)
      saved.push({ kind: 'audio', name: '语音.ogg', path, ...(ms > 0 ? { seconds: Math.round(ms / 1000) } : {}) })
    } catch (err) {
      reportError(err)
    }
  }

  /** 不经助理，直接回用户一句。 */
  async function answer(to: ChannelRef, text: string): Promise<void> {
    deps.onReply?.(to)
    try {
      await send(to, text)
    } catch (err) {
      reportError(err)
    }
  }

  async function call(
    path: string,
    body: unknown,
    { method = 'POST', timeoutMs = DEFAULT_TIMEOUT_MS }: { method?: 'GET' | 'POST' | 'DELETE'; timeoutMs?: number } = {},
  ): Promise<FeishuApiResult> {
    const token = await tokenProvider.getToken()
    if ('status' in token) return token
    return feishuApiRequest({ method, path, body, token: token.value, secrets: secrets(), fetch: fetchImpl, origin, timeoutMs })
  }

  function accepted(result: FeishuApiResult): Record<string, unknown> {
    if (result.status === 'ok') return result.body
    const msg = redactFeishuError(result.error, secrets())
    lastError = msg
    throw Object.assign(new Error(msg), { notSent: result.status === 'failed' })
  }

  /** 发一条消息：有来源消息就回复它，没有就发到会话。 */
  async function post(to: ChannelRef, body: { msg_type: string; content: string }): Promise<void> {
    accepted(
      to.messageId
        ? await call(`/open-apis/im/v1/messages/${encodeURIComponent(to.messageId)}/reply`, body)
        : await call('/open-apis/im/v1/messages?receive_id_type=chat_id', { receive_id: to.ref, ...body }),
    )
  }

  async function sendFile(to: ChannelRef, path: string): Promise<void> {
    const uploaded = await uploadFile(path, (url, form) => call(url, form, { timeoutMs: UPLOAD_TIMEOUT_MS }))
    if (uploaded.status !== 'ok') return void accepted(uploaded)
    await post(to, uploaded.message)
  }

  async function send(to: ChannelRef, text: string): Promise<void> {
    let begun = false
    for (const chunk of splitFeishuText(text, FEISHU_MAX_TEXT_CHARS)) {
      try {
        await post(to, messageBody(chunk, 'markdown'))
      } catch (error) {
        throw begun ? Object.assign(error as Error, { notSent: false }) : error
      }
      begun = true
    }
  }

  /** 认出要处理的本人消息，其余返回空。不等任何请求，收到时就能判断。 */
  function identify(payload: Buffer, receivedAt: number): Incoming | undefined {
    const parsed: unknown = JSON.parse(payload.toString('utf8'))
    if (!object(parsed)) return

    const header = object(parsed.header) ? parsed.header : null
    if (header?.event_type !== 'im.message.receive_v1') return

    const event = object(parsed.event) ? parsed.event : null
    const message = event && object(event.message) ? event.message : null
    const sender = event && object(event.sender) ? event.sender : null
    const senderId = sender && object(sender.sender_id) ? sender.sender_id : null
    if (!message) return

    const messageId = typeof message.message_id === 'string' ? message.message_id.trim() : ''
    const chatId = typeof message.chat_id === 'string' ? message.chat_id.trim() : ''
    const chatType = typeof message.chat_type === 'string' ? message.chat_type : ''
    const messageType = typeof message.message_type === 'string' ? message.message_type : ''
    const openId = senderId && typeof senderId.open_id === 'string' ? senderId.open_id : undefined
    if (!messageId || !chatId) return

    const mentions = Array.isArray(message.mentions) ? message.mentions : []
    const mentioned = Boolean(botOpenId && mentions.some((entry) => object(entry) && object(entry.id) && entry.id.open_id === botOpenId))

    const filtered = filterInbound(deskConfig, { openId, chatId, chatType, mentioned }, deps.now)
    if (!filtered.accept) {
      // 不通过过滤的消息只报告脱敏元数据，绝不记录消息正文与完整 open_id。
      deps.log('info', `忽略一条消息：${IGNORED[filtered.reason]}（会话 ${chatType || '未知'}，类型 ${messageType || '未知'}）`)
      return
    }

    if (chatType !== 'p2p' && chatId === config.ownerChatId) {
      reportError(new Error('automation.assistant.channels.feishu.ownerChatId 填成了群，须改为本人与机器人的私聊；这个群里的消息不处理'))
      return
    }
    return { message, messageId, chatId, messageType, receivedAt }
  }

  /** 逐条处理。没有交给助理的，在这里结束；交出去的由 finished 结束。 */
  async function processInbound(incoming: Incoming): Promise<void> {
    if (!markSeen(incoming.messageId)) return
    let handed = false
    try {
      lastInboundAt = deps.now()
      await persistState()
      const message = await read(incoming)
      if (!message) return
      deps.onMessage(message)
      handed = true
    } finally {
      if (!handed) reactions.end(incoming.messageId)
    }
  }

  /** 读出正文和附件。不用交给助理的返回空，要回的话已经回了。 */
  async function read({ message, messageId, chatId, messageType, receivedAt }: Incoming): Promise<ChannelMessage | undefined> {
    const channelRef: ChannelRef = { kind: 'feishu', ref: chatId, messageId }
    const saved: ChannelFile[] = []
    let bodyText = ''

    if (messageType === 'text') {
      bodyText = extractPlainTextFromMessage(messageType, message.content, botOpenId)
    } else if (messageType === 'post') {
      const images = new Map<string, string>()
      for (const key of postImageKeys(message.content)) images.set(key, await imageLine(messageId, key, saved, `${images.size + 1}-`))
      bodyText = extractPostText(message.content, botOpenId, images)
      if (!bodyText) return void (await answer(channelRef, UNSUPPORTED_MESSAGE_REPLY))
    } else if (messageType === 'audio') {
      const heard = await hear(messageId, message.content, saved)
      if ('reply' in heard) return void (await answer(channelRef, heard.reply))
      bodyText = voiceText(heard.text)
    } else if (messageType === 'image') {
      const content = parseJsonObject(message.content)
      const imageKey = content && typeof content.image_key === 'string' ? content.image_key.trim() : ''
      bodyText = imageKey ? await imageLine(messageId, imageKey, saved) : '[图片] 缺少图片标识'
    } else if (messageType === 'file') {
      const content = parseJsonObject(message.content)
      const fileKey = content && typeof content.file_key === 'string' ? content.file_key.trim() : ''
      const rawName = content && typeof content.file_name === 'string' ? content.file_name : undefined
      const displayName = sanitizeDisplayName(rawName, '文件')
      if (!fileKey) {
        bodyText = `[文件] ${displayName} 缺少文件标识`
      } else {
        const downloaded = await downloadResource(messageId, fileKey, 'file', { name: rawName })
        if (downloaded.status === 'ok') {
          const file: ChannelFile = { kind: 'file', name: displayName, path: downloaded.path }
          saved.push(file)
          bodyText = fileLine(file)
        } else if (downloaded.status === 'too-large') {
          bodyText = `[文件] ${displayName} 超过 30 MB 上限，未下载`
        } else {
          reportError(new Error(downloaded.error))
          bodyText = `[文件] ${displayName} 下载失败`
        }
      }
    } else {
      return void (await answer(channelRef, UNSUPPORTED_MESSAGE_REPLY))
    }

    const parentId = typeof message.parent_id === 'string' ? message.parent_id.trim() : ''
    let quoteText = ''
    if (parentId) {
      try {
        quoteText = await fetchQuotedText(parentId)
      } catch (err) {
        reportError(err)
      }
    }

    const finalText = quoteText ? (bodyText ? `<quote>${quoteText}</quote>\n${bodyText}` : `<quote>${quoteText}</quote>`) : bodyText
    if (!finalText) return

    return { text: finalText, channel: channelRef, sentAt: sentTime(message.create_time, receivedAt), ...(saved.length ? { files: saved } : {}) }
  }

  const wsClient = new FeishuWsClient({
    appId: config.appId,
    appSecret: config.appSecret,
    origin,
    fetch: fetchImpl,
    WebSocket: deps.WebSocket,
    now: deps.now,
    random: deps.random,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    onData: async (payload) => {
      let incoming: Incoming | undefined
      try {
        incoming = identify(payload, deps.now())
      } catch (err) {
        reportError(err)
      }
      if (!incoming) return
      const { messageId, messageType } = incoming
      // 下载、转写和排队之前就加上。
      if (SUPPORTED.has(messageType) && !seenSet.has(messageId)) reactions.begin(messageId)
      const task = inboundChain.then(() => processInbound(incoming).catch(reportError))
      inboundChain = task
      pendingHandlers.add(task)
      try {
        await task
      } finally {
        pendingHandlers.delete(task)
      }
    },
    onStateChange: (nextState, errMsg) => {
      if (closed && nextState !== 'stopped') return
      state = nextState
      if (nextState === 'connected') {
        lastError = undefined
        alerted = false
        reactions.sweep()
      } else if (errMsg) {
        lastError = redactFeishuError(errMsg, secrets())
      }
    },
    onError: (err, fatal) => {
      reportError(err)
      if (fatal) {
        alertOnce(`飞书长连接异常：${redact(err)}`)
      }
    },
  })

  function clearBotInfoTimer(): void {
    if (botInfoTimer !== null) {
      clearTimer(botInfoTimer)
      botInfoTimer = null
    }
  }

  async function startupLoop(gen: number): Promise<void> {
    if (closed || gen !== startupGen) return
    if (!botOpenId) {
      const info = await fetchBotOpenId()
      if (closed || gen !== startupGen) return
      if (!info.ok) {
        reportError(new Error(info.error))
        if (!info.retryable) {
          state = 'error'
          alertOnce(`飞书机器人身份获取失败：${info.error}`)
          return
        }
        state = 'connecting'
        clearBotInfoTimer()
        botInfoTimer = setTimer(() => {
          botInfoTimer = null
          void startupLoop(gen)
        }, BOT_INFO_RETRY_MS)
        return
      }
      botOpenId = info.openId
    }
    if (closed || gen !== startupGen) return
    wsClient.start()
  }

  loadState()

  return {
    kind: 'feishu',
    start() {
      if (!closed) return
      closed = false
      alerted = false
      state = 'connecting'
      const gen = ++startupGen
      void startupLoop(gen)
    },
    async close() {
      closed = true
      startupGen += 1
      clearBotInfoTimer()
      await wsClient.close()
      await Promise.allSettled([...pendingHandlers])
      await reactions.close()
      ended = true
      await stateWriteChain
      state = 'stopped'
    },
    send,
    finished: (to) => reactions.end(to.messageId),
    sendFile,
    status(): ChannelStatus {
      return {
        kind: 'feishu',
        enabled: true,
        state,
        ...(lastInboundAt !== undefined ? { lastInboundAt } : {}),
        ...(lastError !== undefined ? { lastError } : {}),
      }
    },
  }
}
