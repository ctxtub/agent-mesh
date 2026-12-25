/**
 * 紧急通知送到个人对话：先交给助理说，三分钟内没说成，由系统把原文直接发过去。同一条只由一方说。
 * 进度记在通知自己的 escalation 上，和通知同一条记录落盘，重启后接着算；没有这个字段的通知不提级也不兜底。
 */
import type { NoticeResult } from '@agent-mesh/host'
import { DIRECT, INBOX } from './deliver.ts'
import { SYSTEM_SOURCE } from './message.ts'
import type { Notice, Notices } from './notices.ts'

/** 从通知产生起，助理有多久来说这件事。 */
const FALLBACK_MS = 3 * 60_000
/** 同一件事告诉过用户之后，多久内不再单独说。 */
const REPEAT_MS = 6 * 3600_000
/** 一天还没送到的不再单独说。 */
const STALE_MS = 24 * 3600_000
/** 发群最多用多久，过后回执仍不确定的不再等。 */
const GROUP_SEND_MS = 60_000
const ASSISTANT_RETRY_MS = 15_000
const SYSTEM_RETRY_MS = 30_000
const RETRY_MAX_MS = 10 * 60_000

export interface Escalation {
  /**
   * waiting 等着告诉用户，sending 正在发，told 已告诉。其余都不再单独说，留给例行巡查：
   * unsure 发了但不确定有没有送到，quiet 助理决定先不打扰，repeat 是刚说过的同一件事，left 放得太久或群里已有。
   */
  state: 'waiting' | 'sending' | 'told' | 'unsure' | 'quiet' | 'repeat' | 'left'
  /** 由谁说。兜底接手后助理不再说。 */
  by?: 'assistant' | 'system'
  /** 进入当前状态的时间。 */
  at: string
  failures?: number
  retryAt?: string
}

/** 助理登记自己：现在能不能说话，以及有新的急事或兜底发出时怎么叫它。 */
export interface Attendant {
  able(): boolean
  wake(): void
}

export interface EscalationPorts {
  notices: Notices
  /** 把原文发进个人对话；没有配置个人对话的节点为空，不兜底。 */
  fallback?(notice: Notice): Promise<NoticeResult>
  now(): number
  closed(): boolean
  report(error: unknown): void
}

/** 同一件事：来源和标题都相同。 */
const keyOf = ({ source, title }: Notice) => JSON.stringify([source, title])
const iso = (ms: number) => new Date(ms).toISOString()
const backoff = (base: number, failures: number) => Math.min(base * 2 ** (failures - 1), RETRY_MAX_MS)

export class Escalations {
  readonly #p: EscalationPorts
  /** 还没有结果的通知编号。 */
  readonly #open = new Set<string>()
  /** 每件事最近一次告诉用户的时间。 */
  readonly #told = new Map<string, number>()
  /** 系统直接发出的通知编号。 */
  readonly #bySystem = new Set<string>()
  #attendant?: Attendant
  #started = false
  #sweeping = false

  constructor(ports: EscalationPorts) {
    this.#p = ports
    for (const n of ports.notices.records({ urgent: true })) {
      if (!n.escalation) continue
      // 发到一半重启的，用户可能已经收到，不重发。
      if (n.escalation.state === 'sending') n.escalation = this.#move(n, { ...n.escalation, state: 'told' })
      if (n.escalation.state === 'waiting') this.#open.add(n.id)
      this.#remember(n, Date.parse(n.escalation.at))
    }
  }

  /** 新通知要不要提级；由收件箱在写入时调用，结果随通知一起落盘。 */
  mark(notice: Notice): Notice {
    if (notice.urgency !== 'urgent' || notice.channels[INBOX] !== 'delivered' || !(this.#p.fallback || this.#attendant)) return notice
    this.#open.add(notice.id)
    queueMicrotask(() => this.#kick())
    return { ...notice, escalation: { state: 'waiting', at: notice.created } }
  }

  /** 助理启动时登记；没有登记过的节点直接兜底。 */
  attend(attendant: Attendant) {
    this.#attendant = attendant
  }

  start() {
    this.#started = true
    this.#kick()
  }

  /** 助理现在该说的急事，旧到新。都还在等下次重试时为空。 */
  due(): Notice[] {
    const now = this.#p.now()
    const waiting = this.#waiting(now).filter((n) => n.escalation?.by !== 'system' && !(this.#p.fallback && now - Date.parse(n.created) >= FALLBACK_MS))
    return waiting.some((n) => this.#ready(n, now)) ? waiting : []
  }

  /** 这些里有没有已经由系统接手的；有的话正在跑的那轮作废，剩下的另起一轮。 */
  lost(ids: readonly string[]): boolean {
    return ids.some((id) => this.#p.notices.get(id)?.escalation?.by === 'system')
  }

  /** 助理发出之前占住这几条。有一条已经由别处说了就返回 false，一条也不占。 */
  claim(ids: readonly string[]): boolean {
    const now = this.#p.now()
    const notices = ids.flatMap((id) => this.#p.notices.get(id) ?? [])
    if (notices.some((n) => n.escalation?.state !== 'waiting' || n.escalation.by === 'system' || this.#blocked(n, now))) return false
    for (const n of notices) this.#move(n, { ...n.escalation, state: 'sending', by: 'assistant', at: iso(now) })
    return true
  }

  /** 助理这一轮的结果：说了、不确定有没有送到、决定先不打扰，或没说成。 */
  settle(ids: readonly string[], result: 'told' | 'unsure' | 'quiet' | 'failed') {
    const now = this.#p.now()
    for (const id of ids) {
      const n = this.#p.notices.get(id)
      if (!n?.escalation || n.escalation.by === 'system' || !['waiting', 'sending'].includes(n.escalation.state)) continue
      if (result === 'failed') this.#retry(n, ASSISTANT_RETRY_MS)
      else this.#move(n, { state: result, by: 'assistant', at: iso(now) })
    }
  }

  /** 助理没说成又不能重来一遍：不等三分钟，由系统直接发原文。没有个人对话的节点留给例行巡查。 */
  handOver(ids: readonly string[]) {
    if (!ids.length) return
    const at = iso(this.#p.now())
    for (const id of ids) {
      const n = this.#p.notices.get(id)
      if (!n?.escalation || n.escalation.by === 'system' || !['waiting', 'sending'].includes(n.escalation.state)) continue
      this.#move(n, this.#p.fallback ? { state: 'waiting', by: 'system', at } : { state: 'left', at })
    }
    void this.sweep().catch(this.#p.report)
  }

  /** 系统直接发进个人对话的通知，含不确定有没有送到的，助理据此知道用户看到过什么。 */
  bySystem(): Notice[] {
    return [...this.#bySystem].flatMap((id) => this.#p.notices.get(id) ?? [])
  }

  /** 兜底：助理没能按时说，或肯定说不了的，把原文直接发进个人对话。明确失败的隔一会儿再试。 */
  async sweep(): Promise<void> {
    const { fallback, notices, now, closed } = this.#p
    if (!fallback || !this.#started || this.#sweeping || closed()) return
    this.#sweeping = true
    try {
      for (const { id } of this.#waiting(now())) {
        // 前一条发送期间情况会变，逐条重新看。
        const n = this.#waiting(now()).find((x) => x.id === id)
        if (!n?.escalation) continue
        const overdue = !this.#attendant?.able() || now() - Date.parse(n.created) >= FALLBACK_MS
        if (n.escalation.by === 'system' ? !this.#ready(n, now()) : !overdue) continue
        const { failures } = n.escalation.by === 'system' ? n.escalation : {}
        const sending = { state: 'sending' as const, by: 'system' as const, at: iso(now()), ...(failures ? { failures } : {}) }
        this.#move(n, sending, { status: 'unknown' })
        const result = await fallback(n)
        if (closed()) return
        const latest = notices.get(id)
        if (!latest) continue
        if (result.status === 'failed') this.#retry(latest, SYSTEM_RETRY_MS, result)
        else {
          this.#move(latest, { state: result.status === 'sent' ? 'told' : 'unsure', by: 'system', at: iso(now()) }, result)
          this.#attendant?.wake()
        }
      }
    } finally {
      this.#sweeping = false
    }
  }

  #kick() {
    if (!this.#started || this.#p.closed()) return
    if (this.#attendant?.able()) this.#attendant.wake()
    else void this.sweep().catch(this.#p.report)
  }

  /** 等着告诉用户的，旧到新；说过的同一件事和放得太久的在这里挑出去。 */
  #waiting(now: number): Notice[] {
    const waiting: Notice[] = []
    for (const id of this.#open) {
      const n = this.#p.notices.get(id)
      if (!n) this.#open.delete(id)
      if (n?.escalation?.state !== 'waiting') continue
      if (this.#toldRecently(n, now)) this.#move(n, { state: 'repeat', at: iso(now) })
      else if (now - Date.parse(n.created) >= STALE_MS || this.#inGroup(n, now)) this.#move(n, { state: 'left', at: iso(now) })
      else if (!this.#blocked(n, now) && !this.#groupPending(n, now)) waiting.push(n)
    }
    return waiting.sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
  }

  #ready = ({ escalation }: Notice, now: number) => !escalation?.retryAt || Date.parse(escalation.retryAt) <= now

  #toldRecently = (n: Notice, now: number) => now - (this.#told.get(keyOf(n)) ?? Number.NEGATIVE_INFINITY) < REPEAT_MS

  /** 同一件事刚说过，或正在说。 */
  #blocked(n: Notice, now: number): boolean {
    const key = keyOf(n)
    const sending = [...this.#open].some((id) => {
      const other = id === n.id ? undefined : this.#p.notices.get(id)
      return other?.escalation?.state === 'sending' && keyOf(other) === key
    })
    return sending || this.#toldRecently(n, now)
  }

  /** 没有个人对话时，助理的话也发群。Agent 通知和系统提醒要先看群里有没有原文，有就不再说一遍。 */
  #groupStates({ source, channels }: Notice): string[] {
    if (this.#p.fallback || !(source.startsWith('agent:') || source === SYSTEM_SOURCE)) return []
    return Object.entries(channels).flatMap(([id, state]) => (id === INBOX ? [] : [state as string]))
  }
  #groupPending = (n: Notice, now: number) => this.#groupStates(n).includes('unknown') && now - Date.parse(n.created) < GROUP_SEND_MS
  /** 结果一直不确定的，Agent 通知当作收到，系统提醒由助理补告。 */
  #inGroup(n: Notice, now: number): boolean {
    const states = this.#groupStates(n)
    return states.includes('sent') || (states.includes('unknown') && n.source !== SYSTEM_SOURCE && !this.#groupPending(n, now))
  }

  #retry(n: Notice, base: number, result?: NoticeResult) {
    const { by, failures: before = 0 } = n.escalation as Escalation
    const failures = before + 1
    const now = this.#p.now()
    this.#move(n, { state: 'waiting', ...(result ? { by } : {}), at: iso(now), failures, retryAt: iso(now + backoff(base, failures)) }, result)
  }

  /** 记下说过的事。不确定有没有送到的不算说过，不挡之后的同一件事。 */
  #remember(n: Notice, at: number) {
    const { state, by } = n.escalation ?? {}
    if (state === 'told') this.#told.set(keyOf(n), Math.max(at, this.#told.get(keyOf(n)) ?? 0))
    if (by === 'system' && (state === 'told' || state === 'unsure')) this.#bySystem.add(n.id)
  }

  /** direct 是兜底在个人对话里的发送结果，记进渠道回执。 */
  #move(n: Notice, escalation: Escalation, direct?: { status: 'sent' | 'failed' | 'unknown'; error?: string }): Escalation {
    this.#p.notices.progress(n.id, escalation, direct && { [DIRECT]: direct.status }, direct?.status === 'failed' ? direct.error : undefined)
    const open = escalation.state === 'waiting' || escalation.state === 'sending'
    if (open) this.#open.add(n.id)
    else this.#open.delete(n.id)
    this.#remember({ ...n, escalation }, Date.parse(escalation.at))
    return escalation
  }
}
