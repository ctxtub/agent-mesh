import { basename } from 'node:path'
import type { ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import { type InputQuestion, inputQuestions } from '@agent-mesh/contracts/commands'
import { replyOf, S, textOf } from '@agent-mesh/kernel/a2a'
import { digest, uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, str } from '@agent-mesh/kernel/errors'
import { type Action, answerText } from './actions.ts'
import { formatLocal } from './clock.ts'
import { AssistantInbox } from './inbox.ts'
import { Memo } from './memo.ts'
import type { DecisionContext, Envelope, Ports, Receipt } from './ports.ts'
import { parseRecheck, RECHECK_LIMIT, type Recheck } from './recheck.ts'
import type { ToolContext } from './tool-table.ts'
import {
  DISPATCH_PENDING_CONCLUSION,
  type EndedState,
  hasDelegationRef,
  type Item,
  isDispatching,
  isTerminalWorkState,
  type Origin,
  type PublicWork,
  RECEIPT_UNKNOWN_CONCLUSION,
  WORK_RESULTS,
  type Work,
} from './work.ts'
import { WorkDispatch } from './work-dispatch.ts'
import { type SentFiles, workTools } from './work-tools.ts'

export const APPROVAL_CLOSED = '审批已过期或已关闭，本次没有提交'
function conclusion(raw: string) {
  const lines = raw
    .trim()
    .split(/\r?\n/)
    .filter((line) => !/^\s*复查\s*[：:]/.test(line))
  // 有的执行方会把这一行加粗，写成「**结论：** …」。
  const said = lines.findLast((line) => /^[\s*#>-]*结论[\s*]*[：:]/.test(line))?.replace(/^[\s*#>-]*结论[\s*]*[：:][\s*]*|\*+\s*$/g, '')
  return (said || lines[0] || '无回复').slice(0, 120)
}
/** 执行方写的依据：从最后一个依据行到结论或复查行为止。 */
function evidence(raw: string) {
  const lines = raw.trim().split(/\r?\n/)
  const from = lines.findLastIndex((line) => /^[\s*#>-]*依据[\s*]*[：:]/.test(line))
  if (from < 0) return '没有写依据'
  const rest = lines.slice(from)
  const to = rest.findIndex((line) => /^[\s*#>-]*(结论|复查)[\s*]*[：:]/.test(line))
  return rest
    .slice(0, to < 0 ? undefined : to)
    .join('\n')
    .replace(/^[\s*#>-]*依据[\s*]*[：:][\s*]*/, '')
    .trim()
    .slice(0, 1000)
}
/** 助理的任务与决策卡台账：接收委派结果、管理卡片，派发和对账交给 WorkDispatch。 */
export class Ledger {
  readonly notices: AssistantInbox
  readonly memo: Memo
  readonly dispatcher: WorkDispatch
  constructor(
    readonly p: Ports,
    private channelChanged?: (to: ChannelRef) => void,
    private routeCard?: (a: Action) => ChannelRef | undefined,
  ) {
    this.notices = new AssistantInbox(p)
    this.dispatcher = new WorkDispatch(this)
    this.memo = new Memo({
      store: p.store,
      now: () => p.now(),
      env: () => {
        const { timeZone: tz, times: slots, quietHours } = p.config.patrol
        return { tz, slots, quietHours }
      },
    })
  }
  all() {
    return (this.p.store.all('assistant-works') as Work[]).sort((a, b) => b.updatedAt - a.updatedAt)
  }
  work(id: string) {
    const w = this.p.store.get('assistant-works', id) as Work | undefined
    if (!w) throw new MeshError(-32001, '任务不属于助理')
    return w
  }
  /** 这几条里有没有用户亲自派的活有了结果。 */
  answersUser(items: readonly Item[]) {
    return items.some((i) => i.userResult && this.#record(i.workId)?.origin === 'user')
  }
  #record(id: string) {
    return this.p.store.get('assistant-works', id) as Work | undefined
  }
  /** 记下文件已经发给用户，再汇报时助理看得到。 */
  fileSent(items: readonly Item[], path: string) {
    for (const id of new Set(items.map((i) => i.workId))) {
      const w = this.#record(id)
      if (!w) continue
      w.sentFiles = [...(w.sentFiles ?? []), path].slice(-20)
      this.save(w, `已把 ${basename(path)} 发给用户`)
    }
  }
  /** notify 为真时回报给用户；detail 只进回报，不进时间线。 */
  save(w: Work, text?: string, notify = false, detail?: string) {
    if (text) {
      w.updatedAt = this.p.now()
      w.timeline.push({ at: w.updatedAt, text })
      if (notify) {
        // 记录产生回流时的状态，排队期间原任务可能已被续派。
        w.events.push({
          userResult: (w.origin === 'user' || !!w.todoId) && ['done', 'failed', 'canceled', 'unknown'].includes(w.state),
          eventId: uid(),
          workId: w.id,
          title: w.title,
          text: [w.answer, text, detail].filter(Boolean).join('\n'),
          ...(w.state === 'done' ? { evidence: evidence(w.conclusion ?? '') } : {}),
        })
        delete w.answer
        const label = WORK_RESULTS[w.state]
        this.p.log?.(['failed', 'unknown'].includes(w.state) ? 'warn' : 'info', '派发任务', `「${w.title}」${label ?? text.slice(0, 100)}`)
      }
    }
    this.p.store.put('assistant-works', w.id, w)
  }
  /** 结果待核对的派发：还没拿到委派引用，又不在本进程发送中。 */
  pendingVerification(): PublicWork[] {
    return this.all()
      .filter((w) => isDispatching(w) && !this.dispatcher.sending(w.id))
      .map((w) => this.dispatcher.view(w))
  }
  /** outcome 先筛再分页，不填列出全部已结束的。 */
  board(page = 1, outcome?: EndedState) {
    const works = this.all().map((w) => this.dispatcher.view(w))
    const done = works.filter((w) => isTerminalWorkState(w.state))
    const of = (state: EndedState) => done.filter((w) => w.state === state)
    const list = outcome ? of(outcome) : done
    return {
      pending: works.filter((w) => ['waiting', 'unknown'].includes(w.state)),
      running: works.filter((w) => w.state === 'running' || w.state === 'rechecking'),
      done: {
        items: list.slice((page - 1) * 10, page * 10),
        page,
        pages: Math.ceil(list.length / 10),
        total: list.length,
        counts: { done: of('done').length, failed: of('failed').length, canceled: of('canceled').length },
      },
    }
  }
  summary() {
    const { pending, running, done } = this.board()
    const brief = ({ id, title, state, conclusion: raw, dispatchStatus, recheck }: PublicWork) => ({
      id,
      title,
      state,
      ...(recheck ? { recheck: `${formatLocal(recheck.at)} ${recheck.text.slice(0, 120)}` } : {}),
      conclusion: raw && conclusion(raw),
      ...(dispatchStatus ? { dispatchStatus } : {}),
    })
    return {
      pending: pending.map(brief),
      running: running.map(brief),
      recentDone: done.items
        .filter((w) => w.updatedAt >= this.p.now() - 86400000)
        .slice(0, 5)
        .map(brief),
    }
  }
  actions() {
    return (this.p.store.all('assistant-actions') as Action[]).filter((a) => a.answeredAt == null && !a.answers)
  }
  // 卡片建好即呈现给用户，不经任何模型代答。
  create(a: Action) {
    if (this.p.store.get('assistant-actions', a.id)) return
    if (this.routeCard) a.channel = this.routeCard(a)
    this.p.store.put('assistant-actions', a.id, a)
    if (a.channel) this.channelChanged?.(a.channel)
  }
  /** 确定没有提交：退役卡片，仍在执行的任务不记失败。 */
  #closeApproval(a: Action, w: Work | undefined): never {
    this.p.store.put('assistant-actions', a.id, { ...a, answeredAt: this.p.now(), failure: APPROVAL_CLOSED })
    if (w) {
      delete w.pendingId
      w.state = 'running'
      this.save(w, APPROVAL_CLOSED)
    }
    if (a.channel) this.channelChanged?.(a.channel)
    throw new MeshError(-32004, APPROVAL_CLOSED)
  }
  async answer(actionId: unknown, answers: unknown) {
    const id = str(actionId, 'actionId', 256)
    const a = this.p.store.get('assistant-actions', id) as Action | undefined
    if (!a || a.answeredAt != null || a.answers) throw new MeshError(-32004, '卡片已答或不存在')
    const text = answerText(a, answers)
    const values = answers as Record<string, unknown>
    const w = a.workId ? this.work(a.workId) : undefined
    if (w)
      ensure(
        a.kind === 'recovery'
          ? w.state === 'unknown' && w.delegationRef === a.delegationRef
          : w.state === 'waiting' && w.pendingId === id && w.delegationRef === a.delegationRef,
        '任务已变化',
        -32004,
      )
    // 本机能判定已经关闭的就不提交；远端审批以执行节点返回的错误原因为准。
    if (a.kind === 'approval' && a.approvalId && this.p.approvalClosed(a.approvalId)) this.#closeApproval(a, w)
    const unanswered = { ...a },
      priorAnswer = w?.answer
    // 不跨 await 做检查和消费。调用失败或守护在调用中退出均不得自动重放。
    a.answers = values
    a.answeredAt = this.p.now()
    a.answeredBy = 'user'
    this.p.store.put('assistant-actions', id, a)
    if (a.channel) this.channelChanged?.(a.channel)
    const note = `用户答复：${text}`
    if (w) {
      delete w.pendingId
      w.answer = w.answer ? `${w.answer}\n${note}` : note
      this.save(w, note)
    }
    try {
      if (a.kind === 'proposal') {
        if (values.decision === '去办') {
          const sent = await this.dispatch(a.title, a.brief, undefined, true, note, undefined, a.channel, undefined, {
            operationKey: digest(['assistant-action', a.id]),
          })
          // 无法证明没派出时留待核对，不当作明确失败再建一条记录。
          if ('error' in sent && sent.error !== DISPATCH_PENDING_CONCLUSION) throw new Error(sent.error)
        }
      } else if (w && a.kind === 'recovery') {
        if (values.decision === '继续') {
          ensure(w.conversation && w.to, '缺少原执行会话')
          const sent = await this.dispatch(w.title, '上次被中断，请先核对已做的部分再继续', w, true, undefined, 'user', a.channel, undefined, {
            operationKey: digest(['assistant-action', a.id]),
          })
          if ('error' in sent && sent.error !== DISPATCH_PENDING_CONCLUSION) throw new Error(sent.error)
        } else {
          w.state = 'canceled'
          this.save(w, '已放弃')
        }
      } else if (w) {
        let env: Envelope | undefined
        if (a.kind === 'approval') {
          const decision = values[a.questions[0].id] as { approve: boolean }
          await this.p.approve(w.delegationRef, str(a.approvalId), decision.approve ? 'approve' : 'decline')
        } else env = await this.p.input(w.delegationRef, text, a.timestamp)
        const current = this.work(w.id)
        if (current.state !== 'waiting' || current.pendingId || current.delegationRef !== w.delegationRef) return { ok: true }
        w.state = 'running'
        w.wakeCount = 0
        delete w.stalledAt
        w.activity = this.p.now()
        this.save(w)
        if (env) this.observe(w, env)
      }
    } catch (error) {
      if (a.kind === 'approval' && (error as MeshError).reason === 'APPROVAL_CLOSED') {
        const current = w ? this.work(w.id) : undefined
        const open = current?.state === 'waiting' && !current.pendingId && current.delegationRef === w!.delegationRef
        if (open) current.answer = priorAnswer
        this.#closeApproval(unanswered, open ? current : undefined)
      }
      a.failure = '答复执行失败，未自动重试'
      this.p.store.put('assistant-actions', id, a)
      if (w) {
        const current = this.work(w.id)
        if (current.state === w.state && !current.pendingId && current.delegationRef === w.delegationRef) {
          current.state = 'failed'
          this.save(current, a.failure, true)
        }
      } else
        this.save(
          {
            id: uid(),
            title: a.title,
            brief: a.brief,
            createdAt: this.p.now(),
            updatedAt: this.p.now(),
            timeline: [{ at: this.p.now(), text: note }],
            events: [],
            origin: 'user',
            state: 'failed',
            conclusion: a.failure,
            wakeCount: 0,
            delegationRef: '',
            to: '',
            conversation: '',
          },
          a.failure,
          true,
        )
      throw new MeshError(-32004, a.failure)
    }
    return { ok: true }
  }
  wait(w: Work, r: Partial<Receipt>, task?: Envelope['task']) {
    if (!['running', 'waiting', 'unknown'].includes(w.state)) return
    const stamp = task?.status?.timestamp ?? r.id ?? ''
    const id = digest([w.delegationRef, stamp])
    if (this.p.store.get('assistant-actions', id)) return
    const approval = task?.metadata?.approval ?? r.approval
    const auth = r.taskState === S.AUTH_REQUIRED || r.disposition === 'auth-required'
    const prompt = String(approval?.message || (task?.status?.message && textOf(task.status.message)) || r.text || '请补充信息')
    let questions: InputQuestion[] = [{ id: 'question', kind: 'text', prompt }]
    if (auth) {
      if (!approval?.id) return
      questions = [{ id: 'approval', kind: 'approval', prompt }]
    } else if (task?.metadata?.mesh?.questions) {
      try {
        questions = inputQuestions({ questions: task.metadata.mesh.questions })
      } catch {
        /* 无效的远端结构只当作纯文本，不代答。 */
      }
    }
    if (w.pendingId) this.retire(w)
    this.#retireRecovery(w)
    w.state = 'waiting'
    w.pendingId = id
    const at = task?.status?.timestamp
    if (at) w.receipt = { state: 'waiting', at }
    else if (w.receipt) w.receipt = { ...w.receipt, state: 'waiting' }
    this.save(w, '等待用户答复')
    this.create({
      id,
      workId: w.id,
      kind: auth ? 'approval' : 'question',
      channel: w.channel,
      approvalId: approval?.id,
      title: w.title,
      brief: w.brief,
      questions,
      createdAt: this.p.now(),
      delegationRef: w.delegationRef,
      timestamp: task?.status?.timestamp,
    })
  }
  retire(w: Work) {
    if (!w.pendingId) return
    const a = this.p.store.get('assistant-actions', w.pendingId) as Action | undefined
    if (a && a.answeredAt == null) this.p.store.put('assistant-actions', a.id, { ...a, answeredAt: this.p.now(), failure: '任务状态已变化' })
    delete w.pendingId
    if (a?.channel) this.channelChanged?.(a.channel)
  }
  action(kind: 'proposal' | 'recovery', title: string, brief: string, workId?: string) {
    const work = workId ? this.work(workId) : undefined
    const delegationRef = work?.delegationRef
    const id = workId ? digest([workId, delegationRef, 'recovery']) : uid()
    const options = kind === 'proposal' ? ['去办', '不办'] : ['继续', '放弃']
    const action: Action = {
      channel: work?.channel,
      delegationRef,
      id,
      workId,
      kind,
      title,
      brief,
      createdAt: this.p.now(),
      questions: [{ id: 'decision', kind: 'single', prompt: brief, options: options.map((label) => ({ id: label, label })) }],
    }
    this.create(action)
    return action
  }
  async stop(id: string) {
    const w = this.work(id)
    if (w.state === 'rechecking') {
      delete w.recheck
      w.state = 'canceled'
      this.save(w, '已停止，不再复查')
      return { ok: true }
    }
    ensure(['running', 'waiting'].includes(w.state), '任务已结束')
    const result = await this.p.cancel(w.delegationRef)
    const current = this.work(id)
    if (current.delegationRef === w.delegationRef && current.state === w.state) {
      this.save(current, '已请求停止')
      if (result) this.observe(current, result as Envelope)
    }
    return { ok: true }
  }
  /** 给出 previous 时在原会话续派，否则新建任务。 */
  dispatch(
    title: string,
    brief: string,
    previous?: Work,
    user = true,
    note?: string,
    origin: Origin = user ? 'user' : 'backflow',
    channel?: ChannelRef,
    target?: string,
    context?: ToolContext,
    todoId?: string,
  ) {
    if (previous)
      return this.dispatcher.continue(previous, brief, {
        operation: 'work_continue',
        operationKey: context?.operationKey ?? uid(),
        channel: user ? channel : previous.channel,
        resetRechecks: user,
        supplement: origin === 'backflow',
        signal: context?.signal,
      })
    return this.dispatcher.create({ title, brief, user, note, origin, channel, target, todoId }, context)
  }
  tools(
    user: boolean,
    quiet: (reason: string) => void,
    origin: Origin = user ? 'user' : 'backflow',
    canStayQuiet = !user,
    channel?: ChannelRef,
    decision?: DecisionContext,
    files?: SentFiles,
  ) {
    return workTools(this, { quiet, origin, canStayQuiet, channel, decision, files })
  }
  awaitRecheck(w: Work, recheck: Recheck) {
    w.state = 'rechecking'
    w.recheck = recheck
    w.recheckCount = (w.recheckCount ?? 0) + 1
    this.save(w, `${formatLocal(recheck.at).slice(5)} 复查：${recheck.text}`)
  }
  /** 按委派任务状态时间戳忽略迟到回执；同一时间戳允许补充信息，终态由 finish 守卫。 */
  #olderReceipt(w: Work, at: string | undefined): boolean {
    if (!at || !w.receipt?.at) return false
    const next = Date.parse(at)
    const prev = Date.parse(w.receipt.at)
    return Number.isFinite(next) && Number.isFinite(prev) && next < prev
  }
  /** 结果待核对推进到确定状态时，退役尚未答复的恢复卡；卡片仍保留在库中可定位。 */
  #retireRecovery(w: Work) {
    if (w.state !== 'unknown') return
    const id = digest([w.id, w.delegationRef, 'recovery'])
    const a = this.p.store.get('assistant-actions', id) as Action | undefined
    if (a && a.answeredAt == null) {
      this.p.store.put('assistant-actions', a.id, { ...a, answeredAt: this.p.now(), failure: '任务状态已变化' })
      if (a.channel) this.channelChanged?.(a.channel)
    }
  }
  finish(w: Work, state: Work['state'], raw: string, at?: string) {
    if (isTerminalWorkState(w.state) || w.state === 'dispatching') return
    if (!['running', 'waiting', 'unknown'].includes(w.state)) return
    // 结果待核对只能被明确的确定状态推进一次，不能重复进入 unknown 或退回等待。
    if (w.state === 'unknown' && !isTerminalWorkState(state)) return
    this.#retireRecovery(w)
    this.retire(w)
    w.state = state
    if (at !== undefined) w.receipt = { state, at }
    else if (w.receipt) w.receipt = { ...w.receipt, state }
    if (state === 'unknown') this.action('recovery', w.title, '结果未知，是否继续？', w.id)
    w.conclusion = raw
    const recheck = state === 'done' && w.conversation && (w.recheckCount ?? 0) < RECHECK_LIMIT ? parseRecheck(raw, this.p.now()) : undefined
    if (recheck) {
      // 这一轮活已经干完，先把结果告诉用户；之后的连续复查没有新结论就不打扰。
      this.save(w, conclusion(raw), !w.recheckCount, `${formatLocal(recheck.at).slice(5)} 会自动复查：${recheck.text}`)
      this.awaitRecheck(w, recheck)
      return
    }
    if (state === 'done') w.recheckCount = 0
    this.save(w, conclusion(raw), true)
  }
  observe(w: Work, env: Envelope) {
    if (isTerminalWorkState(w.state) || w.state === 'dispatching') return
    if (env.delegationRef && hasDelegationRef(w) && env.delegationRef !== w.delegationRef) return
    if (this.#olderReceipt(w, env.task?.status?.timestamp)) return
    if (env.task?.id && w.taskId !== env.task.id) {
      w.taskId = env.task.id
      this.save(w)
    }
    if (!env.disposition || env.disposition === 'pending') return
    const raw = env.task ? replyOf(env.task) : env.message ? textOf(env.message) : typeof env.error === 'string' ? env.error : env.error?.message
    this.receipt(w, { disposition: env.disposition, taskState: env.task?.status?.state, text: raw }, env.task)
  }
  receipt(w: Work, r: Partial<Receipt>, task?: Envelope['task']) {
    if (isTerminalWorkState(w.state) || w.state === 'dispatching') return
    if (this.#olderReceipt(w, task?.status?.timestamp)) return
    const s = r.taskState,
      d = r.disposition
    const state =
      d === 'uncertain' || r.observationError
        ? 'unknown'
        : s === S.COMPLETED || d === 'completed'
          ? 'done'
          : s === S.CANCELED || d === 'canceled'
            ? 'canceled'
            : [S.INPUT_REQUIRED, S.AUTH_REQUIRED].includes(s ?? '') || ['input-required', 'auth-required'].includes(d ?? '')
              ? 'waiting'
              : 'failed'
    if (state === 'waiting') {
      this.wait(w, r, task)
      return
    }
    // 结果待核对给用户中文定论，不透出委派层内部英文错误。
    const raw = state === 'unknown' ? RECEIPT_UNKNOWN_CONCLUSION : String(r.text || d || s || '结果未知')
    this.finish(w, state, raw, task?.status?.timestamp)
  }
  inbox() {
    const works = this.all()
    const byRef = new Map(works.filter((w) => hasDelegationRef(w)).map((w) => [w.delegationRef, w]))
    // 有待派记录时保留未匹配的回执：新委派的引用写回台账前，它的回执可能已经到了。
    const keepUnmatched = works.some((w) => isDispatching(w))
    for (const r of this.p.receipts()) {
      const w = byRef.get(`delegation:${r.delegationId}`)
      if (!w) {
        if (!keepUnmatched) this.p.ack(r.id)
        continue
      }
      if (isTerminalWorkState(w.state) || isDispatching(w)) {
        this.p.ack(r.id)
        continue
      }
      const { task } = r
      if (task?.id) w.taskId = task.id
      if (!task || !r.taskState || task.status?.state === r.taskState || r.observationError) this.receipt(w, r, task)
      this.p.ack(r.id)
    }
  }
  reset(w: Work) {
    w.wakeCount = 0
    delete w.stalledAt
    this.save(w)
  }
  async check(recover: boolean) {
    const works = this.all()
    if (recover) await this.dispatcher.recover(works)
    await this.dispatcher.resumeRechecks()
    for (const old of works) {
      if (old.state === 'waiting') {
        if (!recover && !old.pendingId) continue
        // 宿主审批可能过期或在别处关闭，恢复时不重放任何已答的操作。
        const status = await this.p.get(old.delegationRef).catch(() => null)
        const latest = this.work(old.id)
        if (!status || latest.state !== 'waiting' || latest.pendingId !== old.pendingId || latest.delegationRef !== old.delegationRef) continue
        if (status.disposition === 'pending') {
          this.retire(latest)
          latest.state = 'running'
          this.save(latest, '执行任务已恢复')
        } else if (recover && ['input-required', 'auth-required'].includes(status.disposition ?? '') && status.task?.status?.timestamp) {
          const key = digest([old.delegationRef, status.task.status.timestamp])
          const existing = this.p.store.get('assistant-actions', key) as Action | undefined
          if (existing?.answeredAt != null) {
            this.finish(latest, 'failed', '上次答复未确认送达，未自动重试')
          } else this.observe(latest, status)
        } else this.observe(latest, status)
        continue
      }
      if (old.state !== 'running') continue
      const env = await this.p.get(old.delegationRef).catch(() => null)
      const w = this.work(old.id)
      if (w.state !== 'running' || w.delegationRef !== old.delegationRef) continue
      if (!env) {
        if (recover) this.finish(w, 'unknown', '查不到执行任务，结果未知')
        continue
      }
      this.observe(w, env)
      if (w.state !== 'running') continue
      const ref = w.delegationRef
      // 委派的 lastActivityAt 只随状态事件前进；T3 等宿主执行中不发状态事件，最近一步转录才是真实进展。
      const step = await Promise.resolve()
        .then(() => this.p.steps(ref, 1))
        .then((r) => (r as { steps?: { ts?: unknown }[] }).steps?.at(-1)?.ts)
        .catch(() => undefined)
      // 等待转录期间可能有回执或续派改写记录，重新读取后再更新活动时间与卡住提醒。
      const current = this.work(old.id)
      if (current.state !== 'running' || current.delegationRef !== ref) continue
      const activity = Math.max(env.progress?.lastActivityAt ?? current.activity ?? current.createdAt, typeof step === 'number' ? step : 0)
      if (activity !== current.activity) {
        const changed = current.activity !== undefined
        current.activity = activity
        if (changed) this.reset(current)
        else this.save(current)
      }
      const minutes = Math.floor((this.p.now() - activity) / 60000)
      if (!recover && this.p.now() - activity > this.p.config.stallMinutes * 60000 && current.wakeCount < 2) {
        current.wakeCount++
        current.stalledAt = this.p.now()
        this.save(current, `${minutes} 分钟没有新进展`, true)
      }
    }
  }
}
