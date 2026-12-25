// iLink 的引用可能只有消息 ID 或时间。只在当前渠道实例内保留最近的原文。
import { object } from '@agent-mesh/kernel/errors'
import type { extractWeixinReplyReference } from './api.ts'

type Quote = NonNullable<ReturnType<typeof extractWeixinReplyReference>>
export interface RecentMessage {
  dir: 'in' | 'out'
  ids: string[]
  text: string
  at: number
  until?: number
}
export const RECENT_MESSAGE_LIMIT = 200
const RECENT_MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const RECENT_MESSAGE_TEXT_LIMIT = 8000
const QUOTE_MATCH_TOLERANCE_MS = 15_000

const MESSAGE_ID_TIMESTAMP_SHIFT = 22n
const MESSAGE_ID_MIN_TIMESTAMP_MS = Date.UTC(2020, 0, 1)
const MESSAGE_ID_MAX_FUTURE_MS = 24 * 60 * 60 * 1000

const finite = (value: unknown) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null)

/** iLink 64 位消息 ID 的高位是毫秒时间戳；解不出返回 null。 */
export function messageIdTimestampMs(messageId: unknown, now = Date.now()) {
  const value = messageId === undefined || messageId === null ? '' : String(messageId).trim()
  if (!/^\d{16,20}$/u.test(value)) return null
  try {
    const ms = Number(BigInt(value) >> MESSAGE_ID_TIMESTAMP_SHIFT)
    if (!Number.isSafeInteger(ms) || ms < MESSAGE_ID_MIN_TIMESTAMP_MS || ms > now + MESSAGE_ID_MAX_FUTURE_MS) return null
    return ms
  } catch {
    return null
  }
}

/** 被引用消息可用的时间点（毫秒）：msg_id 里解出的、create / update 时间。 */
function quotedTimes(quoted: Quote, now = Date.now()) {
  if (!object(quoted)) return []
  return [messageIdTimestampMs(quoted.messageId, now), finite(quoted.createTimeMs), finite(quoted.updateTimeMs)].filter((value) => value !== null)
}

/** 规整一条最近消息：{ dir: 'in'|'out', ids: string[], text, at, until }；不合法返回 null。 */
function normalizeRecentMessage(raw: RecentMessage) {
  if (!object(raw) || !['in', 'out'].includes(raw.dir)) return null
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, RECENT_MESSAGE_TEXT_LIMIT) : ''
  const at = finite(raw.at)
  if (!text || at === null) return null
  const until = finite(raw.until) ?? at
  const ids = Array.isArray(raw.ids) ? raw.ids.filter((id) => typeof id === 'string' && id).map(String) : []
  return { dir: raw.dir, ids: [...new Set(ids)], text, at, until: Math.max(until, at) }
}

/** 去掉过期、不合法的，只留最近 RECENT_MESSAGE_LIMIT 条。 */
export function pruneRecentMessages(list: RecentMessage[], now = Date.now()) {
  const cutoff = now - RECENT_MESSAGE_TTL_MS
  return (Array.isArray(list) ? list : [])
    .map(normalizeRecentMessage)
    .filter((entry) => entry !== null)
    .filter((entry) => entry.until >= cutoff)
    .slice(-RECENT_MESSAGE_LIMIT)
}

/**
 * 在最近消息记录里找被引用的那条。先按消息 ID 精确匹配，再按时间窗（±15 秒）找唯一一条。
 * 返回 { text, dir, by: 'id'|'time' } 或 null。
 */
export function resolveFromRecent(list: RecentMessage[], quoted: Quote, now = Date.now()) {
  if (!object(quoted)) return null
  const entries = pruneRecentMessages(list, now)
  const id = typeof quoted.messageId === 'string' && quoted.messageId ? quoted.messageId : null
  if (id) {
    const exact = entries.filter((entry) => entry.ids.includes(id))
    if (exact.length === 1) return { text: exact[0].text, dir: exact[0].dir, by: 'id' }
  }
  const times = quotedTimes(quoted, now)
  if (!times.length) return null
  const hits = entries.filter((entry) => times.some((t) => t >= entry.at - QUOTE_MATCH_TOLERANCE_MS && t <= entry.until + QUOTE_MATCH_TOLERANCE_MS))
  // 同一时间窗里既有收也有发（一问一答很快）时，引用多半是助手发的：优先唯一一条「发」
  const out = hits.filter((entry) => entry.dir === 'out')
  const pick = hits.length === 1 ? hits[0] : out.length === 1 ? out[0] : null
  return pick ? { text: pick.text, dir: pick.dir, by: 'time' } : null
}

export function createQuoteCache(now: () => number) {
  let recent: RecentMessage[] = []
  return {
    remember(entry: RecentMessage) {
      recent = pruneRecentMessages([...recent, entry], now())
    },
    format(quoted: Quote | null) {
      if (!quoted) return ''
      const attachment = quoted.attachments?.[0]
      const text = quoted.content ?? (attachment ? undefined : resolveFromRecent(recent, quoted, now())?.text)
      const kind = attachment?.kind
      const fallback =
        kind === 'image' ? '图片' : kind === 'file' ? '文件' : kind === 'video' ? '视频' : kind === 'audio' ? '语音' : '引用了之前的一条消息，原文没拿到'
      const chars = Array.from(text ?? fallback)
      const clipped = chars.length > 300 ? `${chars.slice(0, 300).join('')}…` : chars.join('')
      return `<quote>${clipped.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</quote>`
    },
  }
}
