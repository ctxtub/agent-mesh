import { type AssistantChannel, type ChannelDeps, type ChannelFile, type ChannelRef, fileLine, sentTime } from '@agent-mesh/contracts/assistant-channel'
import { createWeixinApi, extractWeixinReplyReference, extractWeixinText, normalizeWeixinApiBaseUrl, WeixinApiError, type WeixinMessage } from './api.ts'
import { createWechatLink, type WechatConfig } from './link.ts'
import { readAttachment, saveAttachment } from './media.ts'
import { createQuoteCache } from './quote.ts'
import { createWechatStore } from './store.ts'

const TEXT_LIMIT = 1800
const TYPING_RENEW_MS = 5000

export function createWechatChannel(config: WechatConfig, deps: ChannelDeps): AssistantChannel {
  const { ownerUserId, token } = config
  if (!ownerUserId?.trim() || !token?.trim()) throw new TypeError('微信账号或令牌未配置。')
  const baseUrl = normalizeWeixinApiBaseUrl(config.baseUrl)
  const api = createWeixinApi({ fetchImpl: deps.fetch })
  const store = createWechatStore(deps.stateDir, (error) => deps.report(error))
  const quotes = createQuoteCache(() => deps.now())
  const link = createWechatLink(config, deps, api, store, prepare)
  const target = () => ({ baseUrl, token, toUserId: ownerUserId, contextToken: store.state.contextToken, signal: link.signal })

  function checkOwner(to: ChannelRef) {
    if (to.kind !== 'wechat' || to.ref !== ownerUserId) throw new Error('微信只允许回复本人。')
  }

  // 同类消息串行发送，大文件上传不阻塞文字。失败后不补发剩余分段。
  const lanes = { text: Promise.resolve(), media: Promise.resolve() }
  function enqueue(lane: keyof typeof lanes, action: () => Promise<void>) {
    const signal = link.signal
    const task = lanes[lane].then(async () => {
      signal?.throwIfAborted()
      try {
        await action()
        link.sent()
      } catch (error) {
        if (error instanceof WeixinApiError) {
          if (!signal?.aborted) link.failed(error)
          throw error
        }
        throw new Error(lane === 'media' ? '微信文件读取或发送失败。' : '微信文字发送失败。')
      }
    })
    lanes[lane] = task.catch(() => {})
    return task
  }

  async function send(to: ChannelRef, text: string) {
    checkOwner(to)
    const chars = Array.from(text.trim())
    if (!chars.length) return
    await enqueue('text', async () => {
      for (let i = 0; i < chars.length; i += TEXT_LIMIT) {
        const part = chars.slice(i, i + TEXT_LIMIT).join('')
        if (!part.trim()) continue
        const at = deps.now()
        const result = await api.sendText({ ...target(), text: part })
        quotes.remember({ dir: 'out', ids: result.providerMessageIds, text: part, at, until: deps.now() })
      }
    })
  }

  async function prepare(message: WeixinMessage, messageId: string, signal: AbortSignal, receivedAt: number) {
    const channel = { kind: 'wechat' as const, ref: ownerUserId, messageId }
    const text = extractWeixinText(message)
    const entries = [...api.inboundImages(message).map((item) => ({ item, image: true })), ...api.inboundFiles(message).map((item) => ({ item, image: false }))]
    const reply = (content: string) => {
      deps.onReply?.(channel)
      void send(channel, content).catch(link.report)
    }
    if (!text && !entries.length) {
      return () => reply('这类消息暂时收不了，可以发文字、图片或文件')
    }
    const now = deps.now()
    const lines = text ? [text] : []
    const files: ChannelFile[] = []
    let oversized = false
    let failed = false
    for (const { item, image } of entries) {
      try {
        const saved = await saveAttachment(item, deps.mediaDir, now, messageId, signal)
        const file: ChannelFile = { kind: image ? 'image' : 'file', ...saved }
        files.push(file)
        lines.push(fileLine(file))
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof WeixinApiError && error.code === 'media-too-large') oversized = true
        else {
          failed = true
          link.report(error)
        }
      }
    }
    return () => {
      if (oversized) reply('文件太大，没收下，单个附件上限为 30 MB。')
      if (failed) reply('文件没收下，请重新发送。')
      if (!lines.length) return
      const quote = quotes.format(extractWeixinReplyReference(message))
      if (quote) lines.unshift(quote)
      if (text) quotes.remember({ dir: 'in', ids: [messageId], text, at: Number(message.create_time_ms) || now })
      deps.onMessage({ text: lines.join('\n'), channel, sentAt: sentTime(message.create_time_ms, receivedAt), ...(files.length ? { files } : {}) })
    }
  }

  interface Typing {
    refs: number
    ticket?: string
    timer?: NodeJS.Timeout
  }
  let active: Typing | undefined

  function typingFailed(error: unknown) {
    if (!link.expired(error)) link.report(error)
  }
  async function stopTyping() {
    const handle = active
    if (!handle) return
    active = undefined
    clearTimeout(handle.timer)
    if (handle.ticket) {
      await api.sendTyping({ ...target(), signal: undefined, typingTicket: handle.ticket, status: 2 }).catch(typingFailed)
    }
  }

  async function typing(to: ChannelRef, on: boolean) {
    checkOwner(to)
    if (!on) {
      if (active && --active.refs === 0) await stopTyping()
      return
    }
    if (active) {
      active.refs++
      return
    }
    const handle: Typing = { refs: 1 }
    active = handle
    try {
      const { typingTicket } = await api.getConfig(target())
      if (!typingTicket || active !== handle) return
      handle.ticket = typingTicket
      const tick = async () => {
        if (active !== handle || link.signal?.aborted) return
        await api.sendTyping({ ...target(), typingTicket, status: 1 }).catch(typingFailed)
        if (active === handle && !link.signal?.aborted) handle.timer = setTimeout(tick, TYPING_RENEW_MS)
      }
      await tick()
    } catch (error) {
      typingFailed(error)
    }
  }

  return {
    kind: 'wechat',
    start: link.start,
    status: link.status,
    send,
    typing,
    async sendFile(to, path) {
      checkOwner(to)
      await enqueue('media', async () => {
        const { image, file } = await readAttachment(path, link.signal)
        await (image ? api.sendImage : api.sendFile)({ ...target(), file })
      })
    },
    async close() {
      await Promise.all([stopTyping(), link.close()])
      await Promise.all(Object.values(lanes))
    },
  }
}
