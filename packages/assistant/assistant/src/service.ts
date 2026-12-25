/** 助理本体：轮次排队与执行、待决策卡投递、主动回复推送和定时巡检。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { BrainFailure } from '@agent-mesh/brain'
import { type ChannelMessage, type ChannelRef, notSent } from '@agent-mesh/contracts/assistant-channel'
import type { Timers } from '@agent-mesh/host'
import { uid } from '@agent-mesh/kernel/crypto'
import { reasonOf } from '@agent-mesh/kernel/errors'
import type { Action } from './actions.ts'
import { ActivityLog } from './activity-log.ts'
import { asksApproval } from './approval.ts'
import { CAPABILITIES_UNREAD, capabilityText } from './capabilities.ts'
import { ChannelQuestions } from './channel-questions.ts'
import { TurnChat } from './chat.ts'
import { beijing, isQuietHours } from './clock.ts'
import { PromptFiles } from './io/prompts.ts'
import { Ledger } from './ledger.ts'
import { parseMessage } from './message.ts'
import { alertIds, Patrol, type Round } from './patrol.ts'
import type { AssistantPorts } from './ports.ts'
import { PROCESS_BUCKET } from './process.ts'
import { ProactivePush } from './push.ts'
import { TurnQueue } from './turn-queue.ts'
import { TurnTracker } from './turn-tracker.ts'
import { type Blocker, type History, type LiveTurn, said, type Turn, turnEvents, turnSource, turnTitle } from './turns.ts'
import { assistantView, type ViewArgs } from './view.ts'
import type { Item, Origin } from './work.ts'

/** 一轮的输入与来由；没有写来源时，带回流条目的算回流，其余算用户。 */
export interface RunRequest {
  id: string
  input: string
  /** 回流条目。 */
  items?: Item[]
  origin?: Origin
  round?: Round
  channel?: ChannelRef
  queuedAt?: number
  /** 本人发出这句话的时间，默认是排队的时间。 */
  arrivedAt?: number
  blockedBy?: Blocker
  /** 本人的话已直接答复了待决策卡，这里是要说的回复。 */
  answered?: string
  live?: LiveTurn
  kind?: 'call'
  cardItems?: { title: string; text: string }[]
  /** 失败且没有产生副作用时不写历史，由调用方稍后重试。 */
  retry?: boolean
}
/** 对话历史里系统通知最多留多少字，全文在收件箱。 */
const NOTICE_CHARS = 4000
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms).unref(), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) }
export class Assistant {
  readonly patrol: Patrol
  readonly ledger: Ledger
  #questions: ChannelQuestions
  #activeChannel?: ChannelRef
  #push: ProactivePush
  /** 正在执行的用户轮次来自哪里；后台动作不在其中。 */
  readonly #userTurnFrom = new AsyncLocalStorage<{ channel?: ChannelRef; open: boolean }>()
  #prompts: PromptFiles
  readonly chat: TurnChat
  #activity: ActivityLog
  #lastPrune = -Infinity
  get memo() {
    return this.ledger.memo
  }
  readonly ready: Promise<void>
  readonly queue: TurnQueue
  #pending = false
  #lastCheck = -Infinity
  #timer?: unknown
  #loop?: Promise<void>
  #timers: Timers
  #patrolRound?: Round
  /** 已补进对话历史的系统通知，和已上报过的大脑故障。 */
  readonly #recalled = new Set<string>()
  #brainFault?: string
  /** 排队或处理中的用户轮次。 */
  live: readonly LiveTurn[] = []
  /** 正在跑的后台轮次标题，空闲或用户轮次时为空。 */
  backgroundTitle?: string
  inCall = false

  /** 在用户轮次里执行：期间直接产生的卡留在这次对话里。channel 为空是网页或通话。 */
  async inUserTurn<T>(channel: ChannelRef | undefined, fn: () => T | Promise<T>): Promise<T> {
    const turn = { channel, open: true }
    try {
      return await this.#userTurnFrom.run(turn, fn)
    } finally {
      // 这一步里起的后台动作还带着这个上下文，之后产生的卡不再算这次对话的。
      turn.open = false
    }
  }

  /** 卡片送到哪里。用户轮次直接产生的留在那次对话，其余的发个人对话；空表示只在网页。 */
  private cardChannel(card: Action): ChannelRef | undefined {
    const { direct, channels } = this.p
    if (direct && channels?.get(direct.kind)) {
      const turn = this.#userTurnFrom.getStore()
      return turn?.open ? turn.channel : { kind: direct.kind, ref: direct.ref }
    }
    return asksApproval(card) ? this.approvalChannel(card.channel) : card.channel
  }

  /** 会话里有别处发来的消息。 */
  interjected(...args: Parameters<ChannelQuestions['interjected']>) {
    this.#questions.interjected(...args)
  }

  /** 没有配置个人对话时，审批卡送到最近一次说话的渠道。 */
  private approvalChannel(fallback?: ChannelRef) {
    const last = this.p.store.get('assistant-conversations', 'last-contact') as { channel?: ChannelRef } | undefined
    const to = last ? last.channel : fallback
    return !this.inCall && to && this.p.channels?.get(to.kind) ? to : undefined
  }

  private webApproval(id: string) {
    const card = this.ledger.actions().find((a) => a.id === id)
    const h = this.history()
    if (!card || h.turns.some((t) => t.id === `decision-${id}`)) return
    // 中间没有别的回复时，连续提醒的卡一起算作呈现过，短句不默认指最后一张。
    const last = h.turns.findLast((t) => !t.channel && !t.quiet && t.reply.trim())
    const earlier = last?.id.startsWith('decision-') ? this.#questions.focused() : []
    const reply = this.#questions.show(undefined, (ids) => this.#questions.shown([...earlier, ...ids]), id)
    h.turns.push({ id: `decision-${id}`, origin: 'backflow', kind: 'decision', at: this.p.now(), input: '', reply, quiet: false })
    this.save(h)
  }

  private async present(to: ChannelRef) {
    try {
      await this.#questions.present(to)
    } catch (error) {
      for (const a of this.ledger.actions()) {
        if (a.channel?.kind === to.kind && a.channel.ref === to.ref && asksApproval(a)) this.webApproval(a.id)
      }
      this.p.report(error, this.#activity.source(to))
    }
  }

  constructor(readonly p: AssistantPorts) {
    this.queue = new TurnQueue((e) => p.report(e))
    this.#prompts = new PromptFiles(p.stateDir)
    this.#activity = new ActivityLog(p)
    this.ledger = new Ledger(
      p,
      (to) => {
        // 同轮产生的卡在回复之后发。迟到的回执和控制台作答也走同一队列。
        if (this.#activeChannel?.kind === to.kind && this.#activeChannel.ref === to.ref) return
        this.enqueue(() => this.present(to))
      },
      (card) => {
        const to = this.cardChannel(card)
        if (!to && asksApproval(card)) this.enqueue(async () => this.webApproval(card.id))
        return to
      },
    )
    this.#questions = new ChannelQuestions(this.ledger)
    this.patrol = new Patrol(this.ledger)
    this.#push = new ProactivePush(p, this.#questions)
    this.chat = new TurnChat({
      p,
      ledger: this.ledger,
      questions: this.#questions,
      patrol: this.patrol,
      settings: (key) => this.settings(key),
      pushRule: () => this.#push.rule(),
      inCall: () => this.inCall,
      inUserTurn: (channel, fn) => this.inUserTurn(channel, fn),
      capabilities: () => this.capabilities(),
    })
    this.#timers = p.timers ?? realTimers
    this.ready = this.#prompts.init()
    void this.ready.catch((e) => p.report(e))
  }
  /** 每轮现取，读不到只少这份清单，不影响回复。 */
  async capabilities() {
    if (!this.p.library) return ''
    try {
      return capabilityText(await this.p.library())
    } catch (error) {
      this.p.log?.('warn', '能力清单', reasonOf(error))
      return CAPABILITIES_UNREAD
    }
  }
  path(key: string) {
    return this.#prompts.path(key)
  }
  async settings(key: string) {
    await this.ready
    return this.#prompts.read(key)
  }
  view(args: ViewArgs = {}) {
    return assistantView(this, args)
  }
  /** 轮次来自哪个渠道，附显示名；网页对话为空。 */
  originOf(channel?: ChannelRef) {
    const channelName = channel && this.p.declarations?.find((d) => d.id === channel.kind)?.name
    return { ...(channel ? { channel } : {}), ...(channelName ? { channelName } : {}) }
  }
  history(): History {
    return (this.p.store.get('assistant-conversations', 'main') as History | undefined) ?? { turns: [], updatedAt: 0 }
  }
  save(h: History) {
    h.updatedAt = this.p.now()
    this.p.store.put('assistant-conversations', 'main', h)
  }
  start() {
    const run = (recover = false) => {
      if (this.p.signal.aborted) return
      this.#loop = this.tick(recover)
        .catch((e) => this.p.report(e))
        .finally(() => {
          if (!this.p.signal.aborted) this.#timer = this.#timers.set(() => run(), this.p.config.tickMs)
        })
    }
    run(true)
  }
  async close() {
    if (this.#timer !== undefined) this.#timers.clear(this.#timer)
    await this.ready.catch(() => {})
    await this.#loop
    await this.idle()
    await this.p.memory?.idle()
    await this.idle()
  }
  idle() {
    return this.queue.idle()
  }
  enqueue(fn: () => Promise<void>, foreground = false, kind: Blocker = 'other') {
    this.queue.add(fn, foreground, kind)
  }
  fromChannel(message: ChannelMessage) {
    return this.turn(message)
  }
  turn(input: unknown) {
    const { text, channel, files, sentAt } = parseMessage(input, this.p)
    const turnId = uid()
    const queuedAt = this.p.now()
    const arrivedAt = Math.min(sentAt ?? queuedAt, queuedAt)
    const blockedBy = this.queue.running
    const live: LiveTurn = {
      id: turnId,
      input: text,
      at: queuedAt,
      state: 'queued',
      controller: new AbortController(),
      // 渠道消息没有附件也写空清单，和没有清单的旧记录分开。
      ...(files.length || channel ? { files } : {}),
      ...(channel ? { channel } : {}),
    }
    this.live = [...this.live, live]
    this.p.store.put('assistant-conversations', 'last-contact', { channel })
    this.enqueue(
      async () => {
        try {
          await this.#userTurn(live, { queuedAt, arrivedAt, blockedBy })
        } finally {
          this.#settle(live)
        }
      },
      true,
      'user',
    )
    return { turnId }
  }
  #settle(live: LiveTurn) {
    this.live = this.live.filter((t) => t !== live)
  }
  /** 只作用于在途列表里的这一条；排队中的轮到时按已停止落历史，保持先后顺序。 */
  stopTurn(turnId: unknown) {
    const live = this.live.find((t) => t.id === turnId)
    if (!live || live.locked || live.state === 'stopped') return { stopped: false }
    live.state = 'stopped'
    delete live.partial
    live.controller.abort()
    return { stopped: true }
  }
  async #userTurn(live: LiveTurn, times: Pick<RunRequest, 'queuedAt' | 'arrivedAt' | 'blockedBy'>) {
    const { id, input, channel } = live
    if (live.state === 'queued') live.state = 'running'
    const resetWakes = () => {
      for (const w of this.ledger.all()) if (w.state === 'running' && w.wakeCount) this.ledger.reset(w)
    }
    if (!channel) {
      resetWakes()
      return void (await this.run({ id, input, origin: 'user', ...times, live }))
    }
    const client = this.p.channels?.get(channel.kind)
    const typing = async (on: boolean) => {
      try {
        await client?.typing?.(channel, on)
      } catch (error) {
        this.p.report(error, this.#activity.source(channel))
      }
    }
    await typing(true)
    this.#activeChannel = channel
    try {
      resetWakes()
      let answered: string | boolean | undefined
      if (live.state !== 'stopped') {
        live.locked = true
        try {
          answered = await this.inUserTurn(channel, () => this.#questions.answer(channel, input, times.arrivedAt))
        } finally {
          live.locked = false
        }
      }
      if (answered !== true) await this.run({ id, input, origin: 'user', channel, ...times, answered: answered || undefined, live })
    } finally {
      this.#activeChannel = undefined
      await typing(false)
      client?.finished?.(channel)
      await this.present(channel)
    }
  }
  schedule({ jobId, title, text, runId }: { jobId: string; title: string; text: string; runId: string }) {
    const turnId = uid()
    const attr = (s: string) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
    this.enqueue(async () => {
      await this.run({
        id: turnId,
        input: `<schedule id="${attr(jobId)}" title="${attr(title)}">${text}</schedule>`,
        origin: 'schedule',
        cardItems: [{ title, text: '' }],
      })
    })
    return { turnId, runId }
  }
  /** 现在能不能替用户盯急事：巡查没启用或大脑起不来时肯定说不了，急事由系统直接发。 */
  canAlert() {
    return this.p.config.patrol.enabled && this.p.brain.status().state !== 'error'
  }
  /** 有新的急事，或系统刚直接发出一条：不等下一次定时检查。 */
  wake() {
    if (this.p.signal.aborted) return
    try {
      this.#patrol()
    } catch (error) {
      this.p.report(error)
    }
  }
  #patrol() {
    this.#recall()
    const alerts = this.p.brain.status().state === 'ready' ? this.p.escalations.due() : []
    const round = this.patrol.tick(this.p.now(), () => this.history().turns.findLast((t) => t.origin === 'user')?.at, alerts)
    if (this.#patrolRound && this.patrol.flight !== this.#patrolRound) {
      void this.p.brain.abort().catch(() => {})
    }
    if (round)
      this.enqueue(async () => {
        if (this.patrol.flight !== round) return
        if (this.p.escalations.lost(alertIds(round))) return this.patrol.drop(round)
        try {
          await this.run({
            id: round.id,
            input: round.text,
            origin: 'patrol',
            round,
            cardItems: round.items.map(({ title, text }) => ({ title, text: [...text].slice(0, 200).join('') })),
          })
        } finally {
          this.patrol.finish(round)
        }
      })
  }
  /** 系统直接发进个人对话的原文补进对话历史，送到了的标为已看，助理才知道用户看到过什么。 */
  #recall() {
    const fresh = this.p.escalations.bySystem().filter((n) => !this.#recalled.has(n.id))
    if (!fresh.length) return
    const h = this.history()
    for (const { id, title, text, source, escalation } of fresh) {
      const turnId = `notice-${id}`
      const at = escalation?.at ?? new Date(this.p.now()).toISOString()
      if (!h.turns.some((t) => t.id === turnId))
        h.turns.push({
          id: turnId,
          origin: 'patrol',
          kind: 'notice',
          at: Date.parse(at),
          input: '',
          reply: [...`${title}\n${text}`].slice(0, NOTICE_CHARS).join(''),
          quiet: false,
          pushedTo: this.p.direct,
          ...(escalation?.state === 'unsure' ? { unsure: true } : {}),
          notices: [{ id, title, source: this.p.sourceName(source) }],
        })
      // 不确定有没有送到的，留给例行巡查再提一次。
      if (escalation?.state !== 'unsure') this.ledger.notices.finish([id], at, turnId, [])
      this.#recalled.add(id)
    }
    this.save(h)
  }
  /** 同一原因一天只报一次。 */
  #brainDown(reason = '') {
    const fault = `${beijing(this.p.now()).day} ${reason}`
    if (this.#brainFault === fault) return
    this.#brainFault = fault
    this.p.brainDown?.(reason.trim() || '未知原因')
  }
  async tick(recover = false) {
    await this.ready
    this.#activity.states()
    this.ledger.inbox()
    const now = this.p.now()
    if (now - this.#lastPrune >= 3600000) {
      this.memo.prune(now)
      this.ledger.notices.prune()
      this.#lastPrune = now
    }
    if (recover || now - this.#lastCheck >= 60000) {
      this.#lastCheck = now
      await this.ledger.check(recover)
      // 重启时补齐未投递卡；渠道按会话和题号去重，网页按卡号去重。
      for (const card of this.ledger.actions()) {
        if (!asksApproval(card) && !card.channel) continue
        if (recover && !card.channel && !this.history().turns.some((t) => t.id === `decision-${card.id}`)) {
          const target = this.cardChannel(card)
          if (target) {
            card.channel = target
            this.p.store.put('assistant-actions', card.id, card)
          }
        }
        const to = card.channel
        if (to) this.enqueue(() => this.present(to))
        else if (recover) this.enqueue(async () => this.webApproval(card.id))
      }
    }
    if (this.p.signal.aborted) return
    const brainStatus = this.p.brain.status()
    if (brainStatus.state === 'error') this.#brainDown(brainStatus.reason)
    if (!this.#pending && this.ledger.all().some((w) => w.events.length)) {
      this.#pending = true
      this.enqueue(async () => {
        this.#pending = false
        const items = this.ledger.all().flatMap((w) => w.events)
        // 轮次先落库，之后才清待投递项。崩溃在两步之间时按事件编号对账。
        const seen = new Set(this.history().turns.flatMap((t) => turnEvents(t).map((i) => i.eventId)))
        const fresh = items.filter((i) => !seen.has(i.eventId))
        if (fresh.length) await this.run({ id: uid(), input: fresh.map((i) => `${i.title}：${i.text}`).join('\n'), items: fresh })
        const ids = new Set(items.map((i) => i.eventId))
        for (const w of this.ledger.all())
          if (w.events.some((i) => ids.has(i.eventId))) {
            w.events = w.events.filter((i) => !ids.has(i.eventId))
            this.ledger.save(w)
          }
      })
    }
    this.#patrol()
    const { day, minute } = beijing(now)
    if (!this.queue.busy && minute >= '04:30' && minute <= '05:30' && beijing(this.history().compactAttemptAt ?? 0).day !== day) {
      this.enqueue(
        async () => {
          if (this.p.brain.status().state !== 'ready') return
          // 一天只试一次：失败只报告，不在 04:30–05:30 之间每分钟重试。
          const compactAttemptAt = this.p.now()
          let compactedAt: number | undefined
          try {
            const changed = await this.p.brain.compact()
            if (changed !== false) compactedAt = this.p.now()
          } catch (e) {
            this.p.report(e, '模型')
          }
          // 压缩期间历史可能多了系统通知，写之前重新读。
          this.save({ ...this.history(), compactAttemptAt, ...(compactedAt ? { compactedAt } : {}) })
        },
        false,
        'compact',
      )
    }
  }
  async run(request: RunRequest): Promise<{ failed: boolean; held?: boolean }> {
    const { id, input, items, round, channel, queuedAt = this.p.now(), arrivedAt = queuedAt, blockedBy, answered, live, kind, cardItems } = request
    const origin = request.origin ?? (items ? 'backflow' : 'user')
    const stopped = () => live?.state === 'stopped'
    // 队列任务的种类以实际轮次来源为准（定时、回流、巡查、通话记录都经这里）。
    this.queue.relabel(origin)
    this.#recall()
    let h = this.history()
    const alerts = round ? alertIds(round) : []
    const noticed = (round?.items ?? []).flatMap(({ kind, key, title, source = '' }) => (kind === 'inbox' ? [{ id: key, title, source }] : []))
    const turn: Turn = {
      id,
      input,
      at: this.p.now(),
      origin,
      ...(origin === 'user' && channel ? { channel } : {}),
      ...(live?.files ? { files: live.files } : {}),
      ...(kind ? { kind } : {}),
      quiet: false,
      reply: '',
      ...(items ? { card: { title: '任务进展', items } } : {}),
      ...(noticed.length ? { notices: noticed } : {}),
    }
    let displayed: string[] = []
    const markDisplayed = (ids: string[]) => {
      displayed = ids
    }
    let completed = false
    const tracker = new TurnTracker()
    if (live) live.process = tracker.process
    if (origin !== 'user') this.backgroundTitle = turnTitle(turn)
    try {
      await this.ready
      let direct = answered
      if (direct === undefined && origin === 'user' && !stopped()) {
        if (live) live.locked = true
        try {
          direct = await this.inUserTurn(channel, () => this.#questions.dialog(input, channel, markDisplayed, arrivedAt))
        } finally {
          if (live) live.locked = false
        }
      }
      if (direct !== undefined) {
        turn.direct = true
        turn.reply = direct
      } else if (stopped()) {
        turn.reply = '已停止。'
      } else {
        const brainStatus = this.p.brain.status()
        if (brainStatus.state !== 'ready') {
          if (brainStatus.state === 'error') this.#brainDown(brainStatus.reason)
          throw new Error(brainStatus.reason || '助理大脑未就绪')
        }
        if (round) this.#patrolRound = round
        try {
          turn.reply = await this.chat.reply({ history: h, turn, round, live, tracker, arrivedAt, markDisplayed })
        } finally {
          if (this.#patrolRound === round) this.#patrolRound = undefined
        }
        if (alerts.length && this.patrol.flight === round && !turn.quiet && !turn.reply.trim()) throw new Error('急事没有得到回复')
      }
      if (!turn.direct && stopped()) turn.stopped = true
      else completed = true
    } catch (err) {
      turn.failed = true
      this.p.report(err, turnSource(turn))
      const dispatch = tracker.dispatchReply(this.ledger)
      const explain = origin === 'user' ? (err as BrainFailure | undefined)?.explain : undefined
      if (origin === 'backflow' && items?.length) {
        const titles = items.slice(0, 10).map((i) => i.title.slice(0, 100))
        turn.reply = [dispatch, '任务进展（自动摘要失败，请查看任务详情）', ...titles].filter(Boolean).join('\n')
        completed = true
      } else if (turn.channel && this.p.leaveMessage) {
        // 本轮已有派发动作时消息已处理，不再写成未处理留言；无派发则保留原留言与失败文案。
        if (dispatch) turn.reply = [explain, dispatch].filter(Boolean).join('\n')
        else {
          this.p.leaveMessage({ text: input, channel: turn.channel })
          turn.reply = `${explain ?? '本轮处理失败，'}消息已保存。请查看任务状态，系统不会自动重放操作。`
        }
      } else if (kind === 'call') {
        if (request.retry && !tracker.effects) return { failed: true, held: true }
        turn.reply = tracker.effects ? '通话记录处理到一半出错，已经做过的操作照旧有效，请查看任务进展。' : '通话记录没有处理成功，还没办的事请再说一遍。'
      } else turn.reply = [explain, dispatch].filter(Boolean).join('\n') || '助理暂时不可用，请先查看任务进展。'
      const hint = origin === 'user' && turn.channel ? this.#questions.textHint(turn.channel) : ''
      if (hint) turn.reply += `\n${hint}`
    } finally {
      this.backgroundTitle = undefined
    }
    if (round && tracker.touched) round.acted = true
    if (round && this.patrol.flight !== round) {
      // 有一条已由系统说了，整轮作废；这一轮做过事，其余的也不重来。
      if (round.acted) this.p.escalations.handOver(alerts)
      return { failed: true }
    }
    if (alerts.length && round) {
      // 没说成又没做过别的事，不留下一条失败的回复，稍后重试。
      if (!completed && !round.acted) {
        this.patrol.finish(round)
        return { failed: true }
      }
      if (completed && !turn.quiet && !this.p.escalations.claim(alerts)) {
        this.patrol.drop(round)
        if (round.acted) this.p.escalations.handOver(alerts)
        return { failed: true }
      }
    }
    // 正文写完才挂条目：处理期间按来源判断，不受展示内容影响。
    if (!turn.card && cardItems) turn.card = { title: turnTitle(turn), items: cardItems }
    h = this.history()
    if (origin === 'user' && !turn.direct && !turn.stopped) {
      if (turn.failed) {
        h.lastFailureAt = this.p.now()
        h.failures = (h.failures ?? 0) + 1
      } else {
        h.lastSuccessAt = this.p.now()
        h.failures = 0
      }
    }
    const urgent = round?.items.some((i) => i.urgency === 'urgent')
    if (completed && origin !== 'user') {
      const { quietHours, timeZone } = this.p.config.patrol
      // 没有推送的回复在轮次上标明原因；安静时段照推紧急提级和用户亲自派的活的结果，其余的不推。先标记再落库。
      if (turn.quiet) turn.notPushed = 'quiet'
      else if (turn.reply.trim() && !urgent && !this.ledger.answersUser(items ?? []) && isQuietHours(this.p.now(), quietHours, timeZone))
        turn.notPushed = 'quiet-hours'
    }
    turn.elapsedMs = Math.max(0, this.p.now() - turn.at)
    if (origin === 'user') {
      turn.queueMs = Math.max(0, turn.at - queuedAt)
      if (blockedBy) turn.blockedBy = blockedBy
    }
    const process = tracker.process.finish(turn.at, this.p.now(), turn.reply, turn.stopped ? 'CANCELED' : turn.failed ? 'FAILED' : 'COMPLETED')
    if (process) {
      turn.steps = tracker.process.steps
      this.p.store.put(PROCESS_BUCKET, id, process)
    }
    h.turns.push(turn)
    this.save(h)
    this.#activity.turn(turn)
    if (live) this.#settle(live)
    const pushing = completed && origin !== 'user' && !!turn.reply.trim() && !turn.notPushed
    // 急事推送成功才算说过，其余轮次说完就算。
    const pending = pushing && alerts.length > 0
    if (round && !pending) this.patrol.finish(round, completed ? turn : undefined)
    if (pushing) {
      const { to, failed, unsure } = await this.#push.send({ turnId: id, reply: turn.reply, urgent: !!urgent, alert: pending })
      if (to) turn.pushedTo = to
      if (failed && pending) turn.notPushed = 'failed'
      if (unsure) turn.unsure = true
      if (to || turn.notPushed || unsure) {
        const latest = this.history()
        const at = latest.turns.findIndex((t) => t.id === id)
        if (at >= 0) latest.turns[at] = turn
        this.save(latest)
      }
      if (round && pending) this.patrol.finish(round, failed ? undefined : turn)
    }
    if (turn.origin === 'user' && !turn.quiet && turn.reply.trim()) {
      if (turn.channel) {
        try {
          const client = this.p.channels?.get(turn.channel.kind)
          if (!client) throw new Error('渠道不可用')
          this.#questions.spoke(turn.channel)
          const since = this.#questions.moment(turn.channel)
          await client.send(turn.channel, turn.reply)
          this.#questions.shown(displayed, turn.channel, since)
        } catch (error) {
          // 用户可能已经看到这条回复；里面列了卡的，不知道看到的是哪张。
          if (!notSent(error)) displayed.length ? this.#questions.blur(turn.channel) : this.#questions.shown([], turn.channel)
          this.p.report(error, this.#activity.source(turn.channel))
        }
      }
      if (!turn.channel) this.#questions.shown(displayed)
      if (completed) this.p.memory?.retain(beijing(turn.at).day, said(turn), turn.reply)
    }
    return { failed: turn.failed === true }
  }
}
