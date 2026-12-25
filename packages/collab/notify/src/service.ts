/**
 * 用户通知：写进通知收件箱，并发到群。其他模块要告诉用户任何事都经过这里。
 * 个人对话只有两种消息：助理自己说的话（speak），和紧急通知的兜底（见 escalation.ts）。别的模块拿不到往那里发的入口。
 */
import type { NoticeMessage, NoticeResult, NoticeSend } from '@agent-mesh/host'
import type { AutomationConfig } from '@agent-mesh/infra/config'
import type { PeerClient } from '@agent-mesh/infra/peer-client'
import { digest } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { clipError, type DeliverOutcome, DIRECT, deliver, INBOX, PUSH_ERROR_MAX, type Senders, sendOnce } from './deliver.ts'
import { Escalations } from './escalation.ts'
import { fallbackMessage, groupMessage, SYSTEM_SOURCE, sourceName } from './message.ts'
import { AUTOMATION_DISABLED_MESSAGE, type DirectPush, type Notice, type NoticeInput, Notices } from './notices.ts'
import { type NotifyPorts, notifyUser } from './notify.ts'

type Loose = Record<string, any>

/** 发给用户的一条系统通知：不得带令牌、密钥或邮件内容。 */
export type UserNotice = { source: string; title: string; text: string; urgency: 'normal' | 'urgent' }

/** 一处外投对应的聊天会话。 */
export interface NoticeChat {
  kind: string
  ref: string
}
/** 往聊天会话里发通知的开始和结束。结束时 state 是发送结果。 */
export interface SendEvent {
  to: NoticeChat
  state: 'sending' | 'sent' | 'failed' | 'unknown'
  /** 发的是助理对话历史里的一轮回复。 */
  inHistory: boolean
}

/** 助理主动说的一句话。 */
export interface Speech {
  text: string
  urgency: 'normal' | 'urgent'
  dedupeKey: string
  /** 先推的聊天渠道的结果；送达了就不再外投。 */
  direct?: DirectPush
  /** 个人对话明确失败时退到群里发一次。 */
  backup?: boolean
}

export interface NotifyServicePorts {
  store: Store
  /** 未启用自动化的节点没有收件箱，只能把宿主通知转给主节点。 */
  config: AutomationConfig | undefined
  /** 各渠道的群。 */
  senders: Senders
  /** 各个群对应的聊天会话，键与 senders 相同。 */
  chats?: ReadonlyMap<string, NoticeChat>
  /** 用户的个人对话。 */
  direct?: { send: NoticeSend; chat?: NoticeChat }
  /** 节点和宿主给用户看的名字。 */
  names?: Parameters<typeof sourceName>[1]
  primary: string | null
  peer: Pick<PeerClient, 'rpc'>
  audit(record: Record<string, unknown>): void
  report?(error: unknown): void
  now?: () => number
}

export class NotifyService {
  readonly #p: NotifyServicePorts
  readonly #now: () => number
  /** 本节点的通知收件箱；未启用自动化时为 null。 */
  readonly inbox: Notices | null
  /** 紧急通知送到个人对话的进度；与 inbox 同时存在。 */
  readonly escalations: Escalations | null
  /** 本节点配置好的群。 */
  readonly outward: readonly string[]
  /** 可以点名的全部渠道：群和收件箱。 */
  readonly channels: readonly string[]
  /** 个人对话是哪个会话；没有配置时为空。 */
  readonly direct: NoticeChat | undefined
  /** 群是哪个会话；没有配置时为空。 */
  readonly group: NoticeChat | undefined
  readonly #watchers = new Set<(event: SendEvent) => void>()
  readonly #pending = new Map<string, Promise<Notice['channels']>>()

  constructor(ports: NotifyServicePorts) {
    this.#p = ports
    this.#now = ports.now ?? Date.now
    this.direct = ports.direct?.chat
    this.outward = [...ports.senders.keys()]
    this.group = ports.chats?.get(this.outward[0])
    this.channels = [...this.outward, INBOX]
    this.inbox = ports.config?.enabled ? new Notices(ports.store, this.#now, (notice) => this.escalations!.mark(notice)) : null
    this.escalations =
      this.inbox &&
      new Escalations({
        notices: this.inbox,
        ...(ports.direct ? { fallback: (notice: Notice) => this.#toDirect(fallbackMessage(notice, this.#from(notice)), false) } : {}),
        now: this.#now,
        closed: () => ports.store.closed,
        report: (error) => ports.report?.(error),
      })
  }

  requireInbox(): Notices {
    if (!this.inbox) throw new MeshError(-32004, AUTOMATION_DISABLED_MESSAGE)
    return this.inbox
  }

  /** 来源给用户看的名字，控制台、助理和聊天消息都用它。 */
  sourceName(source: string): string {
    return this.#p.names ? sourceName(source, this.#p.names) : source
  }

  #from({ source, jobId }: Pick<Notice, 'source' | 'jobId'>): string {
    return jobId ? '定时任务' : this.sourceName(source)
  }

  /** 每次往聊天会话里发通知，开始和结束各回调一次。返回取消函数。 */
  watch(listener: (event: SendEvent) => void): () => void {
    this.#watchers.add(listener)
    return () => this.#watchers.delete(listener)
  }

  /** 发群一次，不重试。 */
  #deliver(channels: readonly string[], message: NoticeMessage, inHistory = false): Promise<DeliverOutcome> {
    const watched = [...this.#p.senders].map(([id, send]): [string, NoticeSend] => [id, this.#watched(send, this.#p.chats?.get(id), inHistory)])
    return deliver(new Map(watched), channels, message)
  }

  #toDirect(message: NoticeMessage, inHistory: boolean): Promise<NoticeResult> {
    const { send, chat } = this.#p.direct ?? {}
    return sendOnce(send && this.#watched(send, chat, inHistory), message, DIRECT)
  }

  #watched(send: NoticeSend, to: NoticeChat | undefined, inHistory: boolean): NoticeSend {
    if (!to || !this.#watchers.size) return send
    return async (message) => {
      const tell = (state: SendEvent['state']) => {
        for (const listener of this.#watchers) listener({ to, state, inHistory })
      }
      tell('sending')
      let state: SendEvent['state'] = 'unknown'
      try {
        const result = await send(message)
        state = result.status
        return result
      } finally {
        tell(state)
      }
    }
  }

  /** 紧急的只要对外发，就一律进收件箱，由助理或兜底送到个人对话。 */
  #places(channels: readonly string[], urgency: unknown): readonly string[] {
    return urgency === 'urgent' && channels.length && !channels.includes(INBOX) ? [...channels, INBOX] : channels
  }

  /**
   * 定时任务的结果：写通知并发群。channels 为空时只留记录，delivery 为空。
   * verbatim 是任务的正常结果，正文原样发；其余带标题和来源。写入失败时抛错，发送失败写在结果里。
   */
  publish(
    input: Omit<NoticeInput, 'channels' | 'pushError'>,
    { channels: chosen, verbatim = false }: { channels: readonly string[]; verbatim?: boolean },
  ): { id: string; delivery?: Promise<DeliverOutcome> } {
    const inbox = this.requireInbox()
    const channels = this.#places(chosen, input.urgency)
    const notice = inbox.post({
      ...input,
      channels: channels.length ? Object.fromEntries(channels.map((id) => [id, id === INBOX ? 'delivered' : 'unknown'])) : { [INBOX]: 'not_requested' },
    })
    if (!channels.length) return { id: notice.id }
    const message = verbatim
      ? { text: input.text, format: input.format, ...(input.files ? { files: input.files } : {}) }
      : groupMessage(notice, this.#from(notice))
    const delivery = this.#deliver(channels, message).then((outcome) => {
      inbox.setChannels(notice.id, outcome.channels)
      return outcome
    })
    return { id: notice.id, delivery }
  }

  /**
   * 系统通知：写进收件箱并发群，发送在后台进行。
   * 同一天同来源同标题的内容变化时另起一条，内容相同的不重发。返回是否写入了本节点的收件箱。
   */
  tell(notice: UserNotice): boolean {
    if (!this.inbox) return false
    const day = new Date(this.#now()).toISOString().slice(0, 10)
    const base = `mesh-user:${notice.source}:${notice.title}:${day}`
    const prefix = base.length <= 500 ? base : `mesh-user:${digest([notice.source, notice.title]).slice(0, 32)}:${day}`
    for (let seq = 1; ; seq++)
      try {
        const { id, created } = this.inbox.submit(
          { source: SYSTEM_SOURCE, title: notice.title, text: notice.text, urgency: notice.urgency, deliveryId: seq === 1 ? prefix : `${prefix}:${seq}` },
          this.channels,
        )
        if (created) void this.#sendOut(id, this.channels)
        return true
      } catch (error) {
        if (error instanceof MeshError && error.code === -32602 && error.message === 'delivery-id conflict') continue
        throw error
      }
  }

  /** 把已写入的一条发到群里，回写并返回回执。 */
  async #sendOut(id: string, channels: readonly string[]): Promise<Notice['channels']> {
    const notice = this.inbox?.get(id)
    if (!notice || channels.every((channel) => channel === INBOX)) return notice?.channels ?? {}
    const outcome = await this.#deliver(channels, groupMessage(notice, this.#from(notice)))
    const receipt = { ...notice.channels, ...outcome.channels }
    return this.#p.store.closed ? receipt : (this.inbox?.setChannels(id, outcome.channels)?.channels ?? receipt)
  }

  #hostPorts(): Omit<NotifyPorts, 'channels' | 'deliver'> {
    const { store, config, primary, peer, audit } = this.#p
    return { store, config, primary, peer, audit, notices: this.inbox ?? undefined, now: this.#now }
  }

  /** 宿主发给用户的通知：进收件箱并发群；从节点转给主节点。 */
  send(origin: { node: string; agent: unknown; fromPeer?: boolean }, args: Loose, signal?: AbortSignal): Promise<unknown> {
    const { channels } = this
    return notifyUser({ ...this.#hostPorts(), channels, deliver: (notice) => this.#sendOut(notice.id, channels) }, origin, args, signal)
  }

  /**
   * 助理主动说的话，只有正文。发到个人对话；没有配置个人对话的节点发群。
   * 只留发送记录，不进收件箱，免得又回到巡查里。返回各处的回执。
   */
  async speak(origin: { node: string }, { text, urgency, dedupeKey, direct: first, backup = true }: Speech): Promise<Notice['channels']> {
    const direct = Boolean(this.#p.direct)
    const channels = first?.state === 'delivered' ? [] : direct ? [DIRECT] : this.outward
    // 用记录里的正文，提醒所有人的标签已经清掉。
    const deliver = async ({ id, text, format }: Notice) => {
      const message: NoticeMessage = { text, format }
      let sent: Notice['channels'] = {}
      let error: string | undefined
      if (channels.length && direct) {
        const result = await this.#toDirect(message, true)
        sent = { [DIRECT]: result.status }
        if (result.status === 'failed') {
          error = clipError(result.error, PUSH_ERROR_MAX) || '发送失败'
          const [group] = this.outward
          if (backup && group) Object.assign(sent, (await this.#deliver([group], message, true)).channels)
        }
      } else if (channels.length) sent = (await this.#deliver(channels, message, true)).channels
      return this.inbox?.setChannels(id, sent, error)?.channels ?? sent
    }
    const ports = { ...this.#hostPorts(), channels, deliver, first }
    const { channels: receipt } = (await notifyUser(ports, { ...origin, agent: 'assistant' }, { title: '助理', text, urgency, dedupeKey })) as {
      channels: Notice['channels']
    }
    return receipt
  }

  /** notice.post 的渠道：缺省只进收件箱，也可以逐个点名，"all" 是群和收件箱。 */
  #requested(value: unknown): readonly string[] {
    if (value === undefined) return [INBOX]
    if (value === 'all') return this.channels
    ensure(Array.isArray(value) && value.length > 0, 'channels must be "all" or a non-empty array')
    for (const id of value as unknown[]) ensure(this.channels.includes(id as string), `Notice channel is not configured on this node: ${id}`)
    return this.channels.filter((id) => (value as unknown[]).includes(id))
  }

  /** notice.post：写入通知，点了群就立即发一次；同 deliveryId 同内容不重发。 */
  async post({ channels: requested, ...params }: Loose = {}): Promise<{ id: string; deliveryId: string; created: boolean; channels: Notice['channels'] }> {
    const channels = this.#places(this.#requested(requested), params.urgency)
    const result = this.requireInbox().submit(params, channels)
    if (!result.created) {
      const running = this.#pending.get(result.id)
      return running ? { ...result, channels: await running } : result
    }
    const work = this.#sendOut(result.id, channels)
    this.#pending.set(result.id, work)
    try {
      return { ...result, channels: await work }
    } finally {
      this.#pending.delete(result.id)
    }
  }
}
