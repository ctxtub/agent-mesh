import { type ChannelRef, notSent } from '@agent-mesh/contracts/assistant-channel'
import type { InputQuestion } from '@agent-mesh/contracts/commands'
import { digest } from '@agent-mesh/kernel/crypto'
import type { Action } from './actions.ts'
import { APPROVAL, asksApproval, beforeDelivery, CODED_REPLY, cardCode, isApprovalCard, isNumberOnly, judgeAnswer, labels, parseAnswer } from './approval.ts'
import { isQuietHours } from './clock.ts'
import { APPROVAL_CLOSED, type Ledger } from './ledger.ts'

interface Pending {
  id: string
  answers: Record<string, unknown>
  /** 当前这一题送达的时间；还没送达时为空。 */
  sentAt?: number
  /** 推送之后又在本会话说过别的话。 */
  spoke?: boolean
}

/** 最近一次在会话里列出的卡。spoke 表示列出之后又说过别的话。 */
interface Focus {
  ids: string[]
  at: number
  spoke?: boolean
}

function prompt(q: InputQuestion) {
  if (q.kind === 'text') return `${q.prompt}\n可直接回复文字`
  const lines = [q.prompt, ...labels(q).map((label, i) => `${i + 1}. ${label}`)]
  if (q.kind === 'multi') lines.push('可回多个编号，用逗号分隔')
  return lines.join('\n')
}

const same = (a: ChannelRef | undefined, b: ChannelRef) => a?.kind === b.kind && a.ref === b.ref

/** 卡片只在助理串行队列中读写，每次都重新查未答卡，控制台可以先行消费。插话随时会来，都是同步写入。 */
export class ChannelQuestions {
  /** 正在往会话里发的插话条数，和插话开始、结束的累计次数。 */
  readonly #sending = new Map<string, number>()
  readonly #moments = new Map<string, number>()
  constructor(private ledger: Ledger) {}

  visible(a: Action, to?: ChannelRef) {
    if (!to) return true
    if (a.channel) return same(a.channel, to)
    // 无来源卡只给本人私聊：渠道须声明 ownerRef 且已启用。
    const { config, declarations } = this.ledger.p
    const settings = config.channels?.[to.kind]
    return settings?.enabled === true && declarations?.find((d) => d.id === to.kind)?.ownerRef?.(settings) === to.ref
  }

  /** 本会话已推送、正轮到作答的那一题。 */
  pushed(to?: ChannelRef) {
    if (!to) return
    const pending = this.ledger.p.store.get('assistant-conversations', this.questionKey(to)) as Pending | undefined
    if (!pending?.sentAt) return
    const card = this.ledger.actions().find((a) => a.id === pending.id && same(a.channel, to))
    if (!card) return
    const index = Object.keys(pending.answers).length
    return { card, index, q: card.questions[index], sentAt: pending.sentAt }
  }

  /**
   * 记下当前这一题的答案。末题返回整卡答案交给账本提交；否则保存进度等下一题推送，返回 undefined。
   * 检查和写入之间没有 await，同一题不会记两次。
   */
  advance(to: ChannelRef, value: unknown): Record<string, unknown> | undefined {
    const active = this.pushed(to)
    if (!active) return
    const { store } = this.ledger.p
    const key = this.questionKey(to)
    const answers = { ...(store.get('assistant-conversations', key) as Pending).answers, [active.q.id]: value }
    if (Object.keys(answers).length === active.card.questions.length) {
      store.del('assistant-conversations', key)
      return answers
    }
    store.put('assistant-conversations', key, { id: active.card.id, answers })
  }

  /** 大脑不可用时告诉本人怎么直接答已推送的文字题。 */
  textHint(to: ChannelRef) {
    const active = this.pushed(to)
    if (active?.q.kind !== 'text') return ''
    const { card } = active
    return card.questions.length === 1
      ? `决策卡可回复「答复 ${cardCode(card)} 答案」直接作答。`
      : `决策卡可回复「答复 ${cardCode(card)} 第一题答案」并换行续写全部 ${card.questions.length} 题直接作答。`
  }

  decisions(to?: ChannelRef) {
    const current = this.pushed(to)
    return this.ledger
      .actions()
      .filter((a) => this.visible(a, to))
      .map((a) => ({
        code: cardCode(a),
        title: a.title,
        approval: isApprovalCard(a),
        questions: a.questions.map(prompt),
        ...(current?.card.id === a.id ? { current: current.index + 1 } : {}),
      }))
  }

  private id(to?: ChannelRef) {
    return digest(to ? [to.kind, to.ref] : ['web'])
  }

  private focusKey(to?: ChannelRef) {
    return `decision:${this.id(to)}`
  }

  private deliveredKey(to?: ChannelRef) {
    return `delivered:${this.id(to)}`
  }

  private blurKey(to: ChannelRef) {
    return `blurred:${this.id(to)}`
  }

  private questionKey(to: ChannelRef) {
    return `question:${this.id(to)}`
  }

  // 每张卡在每个入口只记首次送达时间，顺带清掉已答卡。
  private delivered(ids: string[], to?: ChannelRef) {
    const { store } = this.ledger.p
    const key = this.deliveredKey(to)
    const old = (store.get('assistant-conversations', key) ?? {}) as Record<string, number>
    const open = new Set(this.ledger.actions().map((a) => a.id))
    const next = Object.fromEntries(Object.entries(old).filter(([id]) => open.has(id)))
    for (const id of ids) next[id] ??= this.ledger.p.now()
    store.put('assistant-conversations', key, next)
  }

  /** 用户在本会话看到过、还没答的卡。推送的和列出来的都算，只认送达记录，不从当前推送的是哪张去猜。 */
  private seen(to: ChannelRef) {
    const known = (this.ledger.p.store.get('assistant-conversations', this.deliveredKey(to)) ?? {}) as Record<string, number>
    return this.ledger.actions().filter((a) => known[a.id] !== undefined && this.visible(a, to))
  }

  /** 除了这张，本会话还有看到过、没答的审批：不带卡号的同意、拒绝分不清答哪张。 */
  otherApproval(id: string, to?: ChannelRef) {
    return !!to && this.seen(to).some((a) => a.id !== id && asksApproval(a))
  }

  /** 卡片在本入口的送达时间；本应送到本入口却还没送到时返回 undefined。 */
  deliveredAt(a: Action, to?: ChannelRef): number | undefined {
    const { store } = this.ledger.p
    const known = (store.get('assistant-conversations', this.deliveredKey(to)) as Record<string, number> | undefined)?.[a.id]
    if (known !== undefined) return known
    if (to) return same(a.channel, to) ? undefined : a.createdAt
    const reminded = (store.get('assistant-conversations', 'main') as { turns: { id: string; at: number }[] } | undefined)?.turns.find(
      (t) => t.id === `decision-${a.id}`,
    )
    // 网页只对审批卡另发提醒，其他卡建好就显示在页面上。
    return reminded?.at ?? (a.channel || !asksApproval(a) ? a.createdAt : undefined)
  }

  // 会话里说了别的话，之后的短句不再直接当作对已推送或已列出的审批卡的答复。
  spoke(to: ChannelRef) {
    const { store } = this.ledger.p
    const key = this.questionKey(to)
    const pending = store.get('assistant-conversations', key) as Pending | undefined
    if (pending?.sentAt && !pending.spoke) store.put('assistant-conversations', key, { ...pending, spoke: true })
    const focusKey = this.focusKey(to)
    const focus = store.get('assistant-conversations', focusKey) as Focus | undefined
    if (focus && !focus.spoke) store.put('assistant-conversations', focusKey, { ...focus, spoke: true })
  }

  /**
   * 别处往会话里发了消息：主动推送、系统提醒、任务失败等。只影响这一个会话。
   * 发送途中也算插话，因为用户可能先看到消息、发送结果后到。inHistory 表示这句话在对话历史里。
   */
  interjected(to: ChannelRef, state: 'sending' | 'sent' | 'failed' | 'unknown', inHistory = false) {
    const id = this.id(to)
    this.#moments.set(id, this.moment(to) + 1)
    if (state === 'sending') {
      this.#sending.set(id, (this.#sending.get(id) ?? 0) + 1)
      return
    }
    const left = (this.#sending.get(id) ?? 0) - 1
    if (left > 0) this.#sending.set(id, left)
    else this.#sending.delete(id)
    if (state === 'failed') return
    this.spoke(to)
    if (!inHistory) this.ledger.p.store.put('assistant-conversations', `interjected:${id}`, { at: this.ledger.p.now() })
  }

  /**
   * 用户最后看到的，可能是一张没有确认送达的卡。这时短句和编号不知道在答哪张，之前的卡都不再直接收，
   * 等下一张卡确认送达才恢复。
   */
  blur(to: ChannelRef) {
    const { store, now } = this.ledger.p
    store.del('assistant-conversations', this.focusKey(to))
    store.put('assistant-conversations', this.blurKey(to), { at: now() })
  }

  blurred(to?: ChannelRef) {
    return !!to && this.ledger.p.store.get('assistant-conversations', this.blurKey(to)) !== undefined
  }

  /** 发卡前取一次，发完用 disturbed 看期间有没有插话。 */
  moment(to: ChannelRef) {
    return this.#moments.get(this.id(to)) ?? 0
  }

  private disturbed(to: ChannelRef, since = this.moment(to)) {
    return this.#sending.has(this.id(to)) || this.moment(to) !== since
  }

  /** at 之后，会话里有没有发过对话历史里没有的消息。 */
  interjectedSince(to: ChannelRef | undefined, at: number) {
    if (!to) return false
    const last = this.ledger.p.store.get('assistant-conversations', `interjected:${this.id(to)}`) as { at: number } | undefined
    return this.blurred(to) || this.disturbed(to) || (last !== undefined && last.at >= at)
  }

  /** 助理在本会话最后呈现的就是这张卡，之后没说过别的。 */
  lastShown(id: string, to?: ChannelRef) {
    if (to && (this.blurred(to) || this.disturbed(to))) return false
    const pending = to && (this.ledger.p.store.get('assistant-conversations', this.questionKey(to)) as Pending | undefined)
    return this.focused(to).includes(id) || (pending?.id === id && !!pending.sentAt && !pending.spoke)
  }

  focused(to?: ChannelRef) {
    const focus = this.ledger.p.store.get('assistant-conversations', this.focusKey(to)) as Focus | undefined
    return focus && !focus.spoke ? focus.ids : []
  }

  // 在渠道确认送达后才关联，保存完整 ID，避免迟到的数字答到新卡上。since 是发送前的 moment。
  shown(ids: string[], to?: ChannelRef, since?: number) {
    const key = this.focusKey(to)
    const store = this.ledger.p.store
    // 单独一张文字题不留焦点：任何话都能当答案，不走短句直答。单独一张多题卡也不留，按推送的题逐题答。
    const only = ids.length === 1 ? (this.ledger.p.store.get('assistant-actions', ids[0]) as Action | undefined) : undefined
    if (ids.length && only?.questions[0].kind !== 'text' && !(only && only.questions.length > 1)) {
      const spoke = to !== undefined && this.disturbed(to, since)
      store.put('assistant-conversations', key, { ids, at: this.ledger.p.now(), ...(spoke ? { spoke } : {}) } satisfies Focus)
    } else store.del('assistant-conversations', key)
    if (!ids.length) return
    this.delivered(ids, to)
    if (to) store.del('assistant-conversations', this.blurKey(to))
  }

  show(to: ChannelRef | undefined, displayed: (ids: string[]) => void, code?: string) {
    const cards = this.ledger.actions().filter((a) => this.visible(a, to) && (!code || a.id.startsWith(code)))
    if (!cards.length) return '当前没有待决策项。'
    displayed(cards.map((a) => a.id))
    return cards
      .map((card) => {
        const kind = cards.length === 1 && card.questions.length === 1 ? card.questions[0].kind : undefined
        const hint =
          kind === 'approval' && this.otherApproval(card.id, to)
            ? '还有别的审批没答，请'
            : kind === 'approval'
              ? '可直接回复 1、2，或说同意、拒绝。也可'
              : kind === 'single'
                ? '可直接回复编号或选项文字。也可'
                : kind === 'multi'
                  ? '可直接回复编号或选项文字，多个编号用逗号分隔。也可'
                  : '请指定卡片，多题每行一答。'
        return [card.title, ...card.questions.map(prompt), `${hint}回复「答复 ${card.id.slice(0, 10)} 答案」。`].join('\n')
      })
      .join('\n\n')
  }

  async dialog(text: string, to?: ChannelRef, displayed: (ids: string[]) => void = () => {}, arrivedAt = this.ledger.p.now()) {
    const raw = text.trim()
    if (/^(?:目前|现在|当前)?(?:查看|列出|有哪些|有啥|有什么|有没有|有)?待(?:决策|审批)(?:项|事项|的内容|的)?(?:吗|么|呢)?[？?]?$/.test(raw)) {
      return this.show(to, displayed)
    }
    const focus = this.ledger.p.store.get('assistant-conversations', this.focusKey(to)) as Focus | undefined
    if (focus && !raw.startsWith('答复 ')) {
      const cards = this.ledger.actions().filter((a) => focus.ids.includes(a.id) && this.visible(a, to))
      // 只呈现过一张单选或多选卡时，编号和选项文字按它的题目解析。
      const only = focus.ids.length === 1 ? cards[0] : undefined
      const q = only?.questions.length === 1 && (only.questions[0].kind === 'single' || only.questions[0].kind === 'multi') ? only.questions[0] : undefined
      const option = q ? parseAnswer(q, raw) : undefined
      const answer = option === undefined ? (parseAnswer(APPROVAL, raw) as { approve: boolean } | undefined) : undefined
      if (option !== undefined || answer !== undefined) {
        // 早于卡片送达的短句不在这里处理，按普通消息交给模型。
        if (cards.some((a) => beforeDelivery(arrivedAt, this.deliveredAt(a, to)))) return
        if (this.ledger.p.now() - focus.at > 15 * 60_000 || !cards.length) return '上一张卡已处理或对话已过期，请重新查看待决策。'
        if (focus.ids.length !== 1) return '有多张待决策卡，请说明是哪一项，或带卡号答复。'
        const card = cards[0]
        if (q && option !== undefined) return this.submit(card, { [q.id]: option })
        // 列出之后又有别的话插进来，或者还看到过别的审批，「同意」未必是在答这张卡，交给模型判断。
        if (isApprovalCard(card) && (focus.spoke || this.otherApproval(card.id, to) || (to && this.disturbed(to)))) return
        if (answer && isApprovalCard(card)) {
          const judged = judgeAnswer({
            card,
            said: raw,
            choices: [answer.approve ? '同意' : '拒绝'],
            candidates: cards,
            codes: [],
            arrivedAt,
            deliveredAt: (a) => this.deliveredAt(a, to),
          })
          if ('value' in judged) return this.submit(card, { [card.questions[0].id]: judged.value })
        }
      }
    }
    const match = CODED_REPLY.exec(raw)
    if (!match?.[1]) return
    const [, , code, body] = match
    const cards = this.ledger.actions().filter((a) => a.id.startsWith(code) && this.visible(a, to))
    if (!cards.length) {
      const handled = (this.ledger.p.store.all('assistant-actions') as Action[]).some(
        (a) => a.id.startsWith(code) && a.answeredAt != null && this.visible(a, to),
      )
      if (handled) return '这张卡已处理，本次答复没有提交。可查看任务状态了解结果。'
    }
    if (cards.length !== 1) return '未找到唯一有效的卡片，请重新查看待决策。'
    const card = cards[0]
    if (beforeDelivery(arrivedAt, this.deliveredAt(card, to) ?? card.createdAt)) return
    const lines = card.questions.length === 1 ? [body] : body.split(/\r?\n/)
    if (lines.length !== card.questions.length) return '请按题目顺序每行答一题。'
    const answers: Record<string, unknown> = Object.create(null)
    for (const [i, q] of card.questions.entries()) {
      const value = parseAnswer(q, lines[i])
      if (value === undefined) return `答案无效，请核对选项。\n${prompt(q)}`
      answers[q.id] = value
    }
    return this.submit(card, answers)
  }

  private async submit(card: Action, answers: Record<string, unknown>) {
    try {
      await this.ledger.answer(card.id, answers)
      return `已提交答复：${card.title}`
    } catch (error) {
      if ((error as Error).message === APPROVAL_CLOSED) return `${APPROVAL_CLOSED}：${card.title}`
      return '答复未确认成功，请查看任务状态，系统不会自动重试。'
    }
  }

  private current(to: ChannelRef) {
    const { store } = this.ledger.p
    const key = this.questionKey(to)
    const pending = store.get('assistant-conversations', key) as Pending | undefined
    const cards = this.ledger.actions().filter((a) => same(a.channel, to))
    if (pending) {
      const card = cards.find((a) => a.id === pending.id)
      if (card) return { key, card, pending }
      // 失效的审批卡留着记录，等本人迟到的答复。
      if (!this.lapsed(pending)) store.del('assistant-conversations', key)
    }
    const card = cards.sort((a, b) => a.createdAt - b.createdAt)[0]
    if (card) return { key, card, pending: { id: card.id, answers: {} } as Pending }
  }

  /**
   * 下一张要推送的卡。会话里有用户看到过、还没答的审批时，先不推别的，免得「同意」答到新卡上。
   * 一般会话一次一张，答完再发下一张。个人对话里后台的卡多，一张没答的建议不能挡住后面的：每张只推一次，审批优先，安静时段不推建议。
   */
  private next(to: ChannelRef) {
    const active = this.current(to)
    if (!active) return
    const { direct, config, now } = this.ledger.p
    const personal = !!direct && same(direct, to)
    const { key, card, pending } = active
    if (pending.sentAt && !personal) return
    if (Object.keys(pending.answers).length) return pending.sentAt ? undefined : active
    // 一般会话里推送失败、只列出过的卡还要补推它自己。
    if (this.seen(to).some((a) => asksApproval(a) && (personal || a.id !== card.id))) return
    if (!personal) return active
    const seen = this.seen(to).map((a) => a.id)
    const { quietHours, timeZone } = config.patrol
    const quiet = isQuietHours(now(), quietHours, timeZone)
    const later = (a: Action) => Number(!asksApproval(a))
    const [found] = this.ledger
      .actions()
      .filter((a) => same(a.channel, to) && !seen.includes(a.id) && !(quiet && a.kind === 'proposal'))
      .sort((a, b) => later(a) - later(b) || a.createdAt - b.createdAt)
    if (found) return { key, card: found, pending: { id: found.id, answers: {} } as Pending }
  }

  /** 已推送、没等到本人答复就失效的审批卡。 */
  private lapsed(pending: Pending) {
    if (!pending.sentAt) return
    const card = this.ledger.p.store.get('assistant-actions', pending.id) as Action | undefined
    if (card && asksApproval(card) && card.answeredAt != null && card.failure && !card.answeredBy) return card
  }

  /** 推送的审批卡失效后，迟到的短句明确回未提交，不交给模型去猜。 */
  private closed(to: ChannelRef, text: string) {
    const { store } = this.ledger.p
    const key = this.questionKey(to)
    const pending = store.get('assistant-conversations', key) as Pending | undefined
    const card = pending && this.lapsed(pending)
    if (!card || pending.spoke || this.disturbed(to) || parseAnswer(APPROVAL, text) === undefined) return
    store.del('assistant-conversations', key)
    return `${APPROVAL_CLOSED}：${card.title}`
  }

  /** 推送卡的逐题作答。false 表示本条按普通消息处理；返回文字时直接回给本人。 */
  async answer(to: ChannelRef, text: string, arrivedAt = this.ledger.p.now()): Promise<boolean | string> {
    if (this.ledger.p.store.get('assistant-conversations', this.focusKey(to)) || /^答复\s/.test(text.trim())) return false
    if (this.blurred(to)) return false
    const late = this.closed(to, text)
    if (late) return late
    const active = this.current(to)
    const sentAt = active?.pending.sentAt
    if (!active || !sentAt) return false
    const { card, pending } = active
    const q = card.questions[Object.keys(pending.answers).length]
    // 文字题任何话都能当答案，是不是在回答由模型判断。
    if (q.kind === 'text') return false
    const value = parseAnswer(q, text)
    if (value === undefined) return false
    if (beforeDelivery(arrivedAt, sentAt)) return false
    // 还看到过别的卡，单回一个编号分不清答哪张。
    if ((q.kind !== 'approval' || isNumberOnly(text)) && this.seen(to).some((a) => a.id !== card.id)) return false
    if (q.kind === 'approval') {
      if (pending.spoke || this.otherApproval(card.id, to) || this.disturbed(to)) return false
      const { approve } = value as { approve: boolean }
      // 多题卡里的审批题按题作答，不适用整卡的单题判定。
      if (
        isApprovalCard(card) &&
        'refusal' in
          judgeAnswer({ card, said: text, choices: [approve ? '同意' : '拒绝'], candidates: [card], codes: [], arrivedAt, deliveredAt: () => sentAt })
      )
        return false
    }
    const answers = this.advance(to, value)
    if (answers) {
      try {
        await this.ledger.answer(card.id, answers)
      } catch (error) {
        this.ledger.p.report?.(error, '等你决定')
        if ((error as Error).message === APPROVAL_CLOSED) return `${APPROVAL_CLOSED}：${card.title}`
        return (this.ledger.p.store.get('assistant-actions', card.id) as Action | undefined)?.answeredBy
          ? `已收到你的答复，但执行方未确认接受，系统不会自动重试。请查看任务状态：${card.title}`
          : `任务状态已变化，本次答复没有提交，请重新查看待决策：${card.title}`
      }
    }
    return true
  }

  async present(to: ChannelRef) {
    const active = this.next(to)
    if (!active) return
    const { key, card, pending } = active
    const { store, channels } = this.ledger.p
    const channel = channels?.get(to.kind)
    if (!card.channel) return
    if (!channel) throw new Error('决策卡渠道暂不可用')
    const since = this.moment(to)
    try {
      const text = prompt(card.questions[Object.keys(pending.answers).length])
      // 审批题常常一样，带上任务名才分得清是哪一张。
      await channel.send(card.channel, asksApproval(card) ? `${card.title}\n${text}` : text)
    } catch (error) {
      if (!notSent(error)) this.blur(to)
      throw error
    }
    this.shown([], to)
    const latest = store.get('assistant-actions', card.id) as Action | undefined
    // 发送途中卡已失效：用户看到了它，短句不能算到之前的卡上。
    if (latest?.answeredAt != null) return this.blur(to)
    this.delivered([card.id], to)
    store.del('assistant-conversations', this.blurKey(to))
    store.put('assistant-conversations', key, { ...pending, sentAt: this.ledger.p.now(), ...(this.disturbed(to, since) ? { spoke: true } : {}) })
  }
}
