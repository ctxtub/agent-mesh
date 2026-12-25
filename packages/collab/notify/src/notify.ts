/** 宿主通知和助理说的话：从节点只转发，主节点先登记通知再外投一次。 */
import { createHmac } from 'node:crypto'
import type { AutomationConfig } from '@agent-mesh/infra/config'
import type { PeerClient } from '@agent-mesh/infra/peer-client'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { INBOX } from './deliver.ts'
import { type DirectPush, NOTICE_TITLE_MAX, type Notice, type Notices, noticeId } from './notices.ts'

export const NOTIFY_RPC = 'mesh.notify.send'
const RECEIPTS_KEY = 'automation.notify.receipts'
/** 从节点等主节点外投完成的时限；长正文分段逐条发送。 */
const FORWARD_TIMEOUT_MS = 60_000
const ARG_KEYS = new Set(['title', 'text', 'urgency', 'format', 'dedupeKey'])
type Receipt = { signature: string }
type Result = { noticeId: string; deliveryId: string; channels: Notice['channels'] }

export interface NotifyPorts {
  store: Store
  config?: AutomationConfig
  notices?: Notices
  /** 外投已写入的一条，回写并返回回执。 */
  deliver(notice: Notice): Promise<Notice['channels']>
  /** 发到哪些渠道，含收件箱。 */
  channels: readonly string[]
  /** 助理已经先推过的聊天渠道的结果。 */
  first?: DirectPush
  audit(record: Record<string, unknown>): void
  now?: () => number
  primary?: string | null
  peer?: Pick<PeerClient, 'rpc'>
}

type Caller = { node: string; agent: unknown; fromPeer?: boolean }
type Args = Record<string, unknown>

// 同一守护内并发重放共享首次调用的回执。进程中断后沿用已落库的 unknown，不补发。
const pending = new WeakMap<Store, Map<string, Promise<Result>>>()

function removeMentions(value: string): string {
  // 重复清理，避免删除内层标签后重新拼出有效的 @ 或 at 标签。
  let clean = value
  do {
    value = clean
    clean = value.replace(/<\/?at\b[^>]*>|@所有人/gi, '')
  } while (value !== clean)
  return clean
}

function message(args: Args) {
  const title = str(args.title, 'title', 2 * NOTICE_TITLE_MAX)
  const text = str(args.text, 'text', 8000)
  ensure([...title].length <= NOTICE_TITLE_MAX && [...text].length <= 4000, 'title must be 1..60 characters and text 1..4000')
  const { urgency = 'normal', format = 'markdown' } = args
  if (urgency !== 'normal' && urgency !== 'urgent') throw new MeshError(-32602, 'urgency must be normal or urgent')
  if (format !== 'plain' && format !== 'markdown') throw new MeshError(-32602, 'format must be plain or markdown')
  const safeTitle = removeMentions(title)
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .trim()
  const safeText = removeMentions(text)
  ensure(safeTitle && safeText.trim(), 'title and text must contain visible content')
  return { title: safeTitle, text: safeText, urgency, format } as const
}

export async function notifyUser(ports: NotifyPorts, origin: Caller, args: Args, signal?: AbortSignal): Promise<unknown> {
  const { store, config, notices, primary, channels, first } = ports
  const now = (ports.now ?? Date.now)()
  const { node, agent } = origin
  const validAgent = typeof agent === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(agent)
  const caller = validAgent ? `${node}/${agent}` : node
  const audit: Args = {
    at: new Date(now).toISOString(),
    method: 'notify.send',
    caller,
    bytes: typeof args?.text === 'string' ? Buffer.byteLength(args.text) : 0,
    result: 'rejected',
  }
  try {
    ensure(validAgent, 'notify.send requires a host identity', -32004)
    ensure(object(args), 'Command arguments must be an object')
    for (const key of Object.keys(args)) ensure(ARG_KEYS.has(key), `Unknown argument ${key}`)
    if (primary) {
      ensure(!origin.fromPeer, 'Notifications are hosted by the primary', -32004)
      const peer = ports.peer
      if (!peer) throw new MeshError(-32004, 'Primary peer client is unavailable')
      const result = (await peer.rpc(primary, NOTIFY_RPC, { agent, args }, signal, undefined, FORWARD_TIMEOUT_MS)) as Result
      Object.assign(audit, { deliveryId: result.deliveryId, result: 'forwarded' })
      return result
    }
    const key = args.dedupeKey === undefined ? uid() : str(args.dedupeKey, 'dedupeKey', 128)
    ensure(/^[A-Za-z0-9._:-]+$/.test(key), 'Invalid dedupeKey')
    const source = `agent:${caller}`
    const deliveryId = `${source}:${key}`
    audit.deliveryId = deliveryId
    if (!config?.enabled || !config.notify || !notices) throw new MeshError(-32004, 'notify is not enabled')
    const content = message(args)
    const id = noticeId(deliveryId)
    // 比较清理前的原文，默认值与显式值等价。签名绑定通知，避免在宿主可读的元数据中泄露正文摘要。
    const signature = createHmac('sha256', store.secret)
      .update(JSON.stringify([id, args.title, args.text, content.urgency, content.format]))
      .digest('hex')
    const receipts = (store.get('system', RECEIPTS_KEY) ?? {}) as Record<string, Receipt>
    const previous = notices.get(id)
    if (previous) {
      const receipt = receipts[id]
      if (!receipt || receipt.signature !== signature) {
        audit.result = 'conflict'
        throw new MeshError(-32602, 'delivery-id conflict')
      }
      audit.result = 'replayed'
      return await (pending.get(store)?.get(id) ?? { noticeId: id, deliveryId, channels: previous.channels })
    }
    const input = { ...content, source, deliveryId }
    // 先推的聊天渠道由助理自己发，这里只落回执：送达记 delivered；失败记 failed 与原因，再按 channels 外投。
    const initial: Notice['channels'] = {
      ...Object.fromEntries(channels.map((c) => [c, c === INBOX ? 'delivered' : 'unknown'])),
      ...(first ? { [first.channel]: first.state } : {}),
    }
    const notice = store.tx(() => {
      const liveReceipts = Object.fromEntries(Object.entries(receipts).filter(([k]) => notices.get(k) !== undefined))
      liveReceipts[id] = { signature }
      store.put('system', RECEIPTS_KEY, liveReceipts)
      return notices.post({ ...input, channels: initial, ...(first?.state === 'failed' ? { pushError: first.error } : {}) })
    })
    const active = pending.get(store) ?? new Map<string, Promise<Result>>()
    pending.set(store, active)
    const delivery = ports.deliver(notice).then((receipt) => ({ noticeId: id, deliveryId, channels: receipt }))
    active.set(id, delivery)
    try {
      const result = await delivery
      const states = Object.entries(result.channels).flatMap(([channel, state]) => (channel === INBOX ? [] : [state]))
      audit.result = states.find((state) => state === 'sent') ?? states[0] ?? result.channels[INBOX] ?? null
      return result
    } finally {
      active.delete(id)
    }
  } finally {
    if (!store.closed) ports.audit(audit)
  }
}
