/**
 * 派发、续派与重启对账。
 *
 * 每次发送前先把带操作键的派发意图写进台账（state 为 dispatching），成功后再写回委派引用。
 * 中途崩溃时，重启对账按操作键查委派：找到就接着跟进；能证明没派出的标为未派发；其余保持待核对，不自动重发。
 */

import type { ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import { DELEGATION_RETENTION_MS } from '@agent-mesh/contracts/retention'
import { digest, uid } from '@agent-mesh/kernel/crypto'
import { MeshError } from '@agent-mesh/kernel/errors'
import { executionRules } from './defaults/rules.ts'
import type { Ledger } from './ledger.ts'
import type { Envelope, OperationLookup } from './ports.ts'
import type { ToolContext } from './tool-table.ts'
import {
  DISPATCH_PENDING_CONCLUSION,
  DISPATCH_UNWRITTEN_CONCLUSION,
  type DispatchMeta,
  type DispatchStatus,
  hasDelegationRef,
  isDispatching,
  type Origin,
  type PublicWork,
  publicWork,
  RECEIPT_UNKNOWN_CONCLUSION,
  type Work,
} from './work.ts'

/** 重启对账保留期安全余量：离委派保留期截止至少留出这段时间，避免与清理竞态。 */
export const DISPATCH_RECONCILE_SAFETY_MS = 3600000
const RECONCILE_UNWRITTEN_TIMELINE = '确认任务没有派出，可以重新提交'
const RECONCILE_FOUND_TIMELINE = '已找回之前派出的任务，继续跟进'
const RECONCILE_UNVERIFIED_TIMELINE = '尚未确认任务是否已派发，系统没有自动重发，请勿重复提交'
const MAX_ATTEMPTS = 512

// delegations.send 在写入委派记录前只抛 MeshError 的校验、冲突或调度失败；写库后的存储/传输异常
// 多为原始异常或已被委派层转成 envelope，无法仅凭错误证明未提交时按待核对处理。
function dispatchFailureUnwritten(error: unknown): boolean {
  if (!(error instanceof MeshError)) return false
  if (error.reason !== undefined) return error.reason === 'OPERATION_KEY_CONFLICT'
  return error.code === -32602 || error.code === -32004 || error.code === -32603
}
function dispatchErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return '委派失败'
}

type Failure = { error: string }
interface NewWork {
  title: string
  brief: string
  user: boolean
  origin: Origin
  note?: string
  channel?: ChannelRef
  target?: string
  todoId?: string
}
interface Continuation {
  operation: 'work_continue' | 'work_recheck'
  operationKey: string
  channel?: ChannelRef
  /** 用户亲自续派，连续复查次数重新计。 */
  resetRechecks?: boolean
  /** 看结果时让它补一次。 */
  supplement?: boolean
  signal?: AbortSignal
}

export class WorkDispatch {
  readonly #ledger: Ledger
  /** 本进程仍在发送中的记录；对账不得触碰它们，避免用时间猜测代替事实。 */
  readonly #inFlight = new Set<string>()
  /** 本进程最近发起的派发尝试键（有界），用于可证未写失败后判断是否真的尝试过派发。 */
  readonly #attempts = new Set<string>()

  constructor(ledger: Ledger) {
    this.#ledger = ledger
  }
  get #p() {
    return this.#ledger.p
  }
  /** 占用并发名额的任务数，待派记录也算。 */
  #active() {
    return this.#ledger.all().filter((w) => w.state === 'running' || isDispatching(w)).length
  }
  #cancelled(signal?: AbortSignal) {
    return Boolean(this.#p.signal?.aborted || signal?.aborted)
  }
  sending(id: string): boolean {
    return this.#inFlight.has(id)
  }

  /** 公开派发状态：仅依落盘记录与本进程在途发送计算，不写库、不调用下游。 */
  status(w: Work): DispatchStatus | undefined {
    if (isDispatching(w)) return this.sending(w.id) ? 'dispatching' : 'verifying'
    if (w.state === 'failed' && w.reconcile === 'unwritten') return 'not-submitted'
    // 只有未结束且已回填委派引用的记录标为已受理；终态由 state（done/failed/canceled）表达完成与否。
    // 结果未知（回执丢失、查不到任务）不能说已受理，按结果待核对呈现。
    if (hasDelegationRef(w) && w.state === 'unknown') return 'verifying'
    if (hasDelegationRef(w) && ['running', 'waiting'].includes(w.state)) return 'accepted'
    return undefined
  }
  view(w: Work): PublicWork {
    return publicWork(w, this.status(w))
  }
  /** 按内部操作键查明本次派发的公开定位信息（不暴露键值本身）。 */
  operationWork(operationKey: string): { id: string; status?: DispatchStatus } | undefined {
    const w = this.#byKey(operationKey)
    return w && { id: w.id, status: this.status(w) }
  }
  /** 该内部操作键是否在本进程实际发起过新建派发尝试（含可证未写而删除占位的失败）。 */
  attemptedOperation(operationKey: string): boolean {
    return this.#attempts.has(operationKey)
  }
  #rememberAttempt(key: string) {
    if (this.#attempts.size >= MAX_ATTEMPTS) {
      const oldest = this.#attempts.values().next().value
      if (oldest !== undefined) this.#attempts.delete(oldest)
    }
    this.#attempts.add(key)
  }
  #byKey(operationKey: string) {
    return (this.#p.store.all('assistant-works') as Work[]).find((w) => w.dispatch?.key === operationKey)
  }
  #reuse(operationKey: string, title: string, brief: string, target: string): PublicWork | Failure | undefined {
    const existing = this.#byKey(operationKey)
    if (!existing) return undefined
    if (existing.title !== title || existing.brief !== brief || (existing.dispatch?.target ?? existing.to) !== target) return { error: '同一操作参数不一致' }
    return this.view(existing)
  }

  /** 新建任务并派发。 */
  async create({ title, brief, user, origin, note, channel, target, todoId }: NewWork, context?: ToolContext): Promise<PublicWork | Failure> {
    if (this.#cancelled(context?.signal)) return { error: '操作已取消' }
    const operationKey = context?.operationKey ?? uid()
    const to = user && target ? target : this.#p.config.executor
    const reused = this.#reuse(operationKey, title, brief, to)
    if (reused) return reused
    const before = this.#active()
    if (before >= this.#p.config.maxRunning) return { error: `已有 ${before} 件在跑` }
    if (user && target !== undefined) {
      if (!/^[\w.-]+\/[\w.-]+$/.test(target)) return { error: '目标格式无效，应为 <节点>/<Agent>' }
      if (this.#p.agents) {
        const list = await this.#p.agents()
        const found = list.find((a) => a.id === target)
        if (!found) return { error: `目标 ${target} 不存在` }
        if (!found.online) return { error: `目标 ${target} 当前离线` }
      }
    }
    // 同步段：从取消/容量终检到待派记录落库期间不得有 await。
    if (this.#cancelled(context?.signal)) return { error: '操作已取消' }
    const now = this.#p.now()
    const raced = this.#reuse(operationKey, title, brief, to)
    if (raced) return raced
    const active = this.#active()
    if (active >= this.#p.config.maxRunning) return { error: `已有 ${active} 件在跑` }
    const w: Work = {
      id: uid(),
      createdAt: now,
      updatedAt: now,
      timeline: note ? [{ at: now, text: note }] : [],
      answer: note,
      events: [],
      origin,
      title,
      brief,
      channel: user ? channel : undefined,
      ...(todoId ? { todoId } : {}),
      state: 'dispatching',
      delegationRef: '',
      conversation: '',
      to,
      wakeCount: 0,
      dispatch: this.#intent('work_create', to, now, operationKey),
    }
    this.#ledger.save(w)
    this.#rememberAttempt(operationKey)
    const sent = await this.#send(w, { to, text: `${this.instructions()}\n${brief}${this.mediaNote(brief)}`, waitMs: 0 })
    if ('unwritten' in sent) {
      // 能证明未写入委派记录：移除待派占位并释放名额，返回原有错误文案。
      this.#p.store.del('assistant-works', w.id)
      return { error: dispatchErrorMessage(sent.unwritten) }
    }
    if ('error' in sent) return sent
    const current = this.#ledger.work(w.id)
    this.#accept(current, sent.env, '已派发')
    this.#p.log?.('info', '派发任务', `「${current.title}」已派发给 ${current.to}`)
    this.#ledger.observe(current, sent.env)
    return this.view(current)
  }

  /**
   * 在原会话续派，沿用原记录和时间线。确定没派出时恢复原记录并抛出原错误；
   * 无法证明时保留待核对的意图并返回错误文案。
   */
  async continue(previous: Work, brief: string, options: Continuation): Promise<PublicWork | Failure> {
    if (this.#cancelled(options.signal)) return { error: '操作已取消' }
    const active = this.#active()
    if (active >= this.#p.config.maxRunning) return { error: `已有 ${active} 件在跑` }
    const { to, conversation } = previous
    const w: Work = {
      ...previous,
      timeline: [...previous.timeline],
      channel: options.channel,
      ...(options.resetRechecks ? { recheckCount: 0, supplemented: false, sentFiles: undefined } : {}),
      // 补来的结果要照常回报，之前的复查次数不算在内。
      ...(options.supplement ? { recheckCount: 0, supplemented: true } : {}),
      state: 'dispatching',
      wakeCount: 0,
      dispatch: this.#intent(options.operation, to, this.#p.now(), options.operationKey),
    }
    // 上一轮的结论、回执与对账标记不带入新一轮；委派引用留到新引用写回时再换，失败后仍能查到上一轮。
    for (const key of ['receipt', 'recheck', 'reconcile', 'conclusion', 'stalledAt'] as const) delete w[key]
    this.#ledger.save(w, `续派：${brief}`)
    const sent = await this.#send(w, { to, text: brief + this.mediaNote(brief), waitMs: 0, conversation })
    // 发送期间回流可能已取走原有事件，以库里的为准。
    const current = this.#ledger.work(w.id)
    if ('unwritten' in sent) {
      this.#p.store.put('assistant-works', w.id, { ...previous, events: current.events })
      throw sent.unwritten
    }
    if ('error' in sent) return sent
    this.#accept(current, sent.env)
    this.#ledger.observe(current, sent.env)
    return this.view(current)
  }

  #intent(operation: DispatchMeta['operation'], target: string, at: number, key: string): DispatchMeta {
    return { key, operation, target, at, scope: this.#p.scope }
  }
  /** 发送已落库的派发意图。error 表示无法证明没派出，记录已标为待核对。 */
  async #send(w: Work, args: Record<string, unknown>): Promise<{ env: Envelope } | { unwritten: unknown } | Failure> {
    this.#inFlight.add(w.id)
    try {
      const env = await this.#p.send(args, { operationKey: w.dispatch!.key })
      if (env.delegationRef) return { env }
    } catch (error) {
      if (dispatchFailureUnwritten(error)) return { unwritten: error }
    } finally {
      this.#inFlight.delete(w.id)
    }
    // 传输失败、超时和没有委派引用的响应都无法证明未提交：保留占位，不自动重派。
    const current = this.#ledger.work(w.id)
    current.conclusion = DISPATCH_PENDING_CONCLUSION
    this.#ledger.save(current, DISPATCH_PENDING_CONCLUSION)
    return { error: DISPATCH_PENDING_CONCLUSION }
  }
  /** 委派已受理：写回引用，开始跟进。 */
  #accept(w: Work, env: Envelope, note?: string) {
    w.updatedAt = this.#p.now()
    w.state = 'running'
    w.delegationRef = env.delegationRef
    w.conversation = env.conversation
    w.taskId = env.task?.id
    if (env.target) w.to = `${env.target.nodeId}/${env.target.agentId}`
    w.activity = env.progress?.lastActivityAt ?? w.updatedAt
    delete w.stalledAt
    delete w.conclusion
    this.#ledger.save(w, note)
  }

  /** 执行规则加上本机的回传位置。 */
  instructions() {
    const { media } = this.#p
    if (!media) return executionRules
    const outbox = `要交给用户的文件放到主节点 ${media.node} 的 ${media.outbox()}/ 下，不在该节点就用 agent_mesh_shell_transfer 传过去；你没有这个工具，就用 agent_mesh_task_send 派给同一台机器上的其他 Agent 传，等它传完。结论里写主节点上的路径。`
    return executionRules.replace(/\n(?=\[助手交办\]$)/, `\n${outbox}\n`)
  }
  /** 正文引用了主节点附件时，附上取回方法。 */
  mediaNote(brief: string) {
    const { media } = this.#p
    if (!media || !brief.includes(media.dir)) return ''
    return `\n（上面 ${media.dir} 下的附件在节点 ${media.node} 上。你不在该节点时，先用 agent_mesh_shell_transfer 取到本机再看。）`
  }

  /** 到点在原会话续派。并发已满时留到下一次检查；发送结果不确定时出恢复卡，不自动重发。 */
  async resumeRechecks() {
    for (const { id } of this.#ledger.all().filter((w) => w.state === 'rechecking')) {
      const w = this.#ledger.work(id)
      if (w.state !== 'rechecking' || !w.recheck || w.recheck.at > this.#p.now()) continue
      if (this.#active() >= this.#p.config.maxRunning) return
      const brief = `复查：${w.recheck.text}\n还没有结果时照旧写复查行；有结果就按原来的要求交付。`
      try {
        const sent = await this.continue(w, brief, {
          operation: 'work_recheck',
          operationKey: digest(['assistant-recheck', w.id, w.delegationRef, w.recheck.at]),
          channel: w.channel,
        })
        if ('error' in sent && sent.error === DISPATCH_PENDING_CONCLUSION) this.#uncertainRecheck(this.#ledger.work(id))
      } catch (error) {
        const current = this.#ledger.work(id)
        delete current.recheck
        current.state = 'failed'
        current.conclusion = `复查没有派出：${dispatchErrorMessage(error)}`
        this.#ledger.save(current, current.conclusion, true)
      }
    }
  }
  #uncertainRecheck(w: Work) {
    w.state = 'unknown'
    w.conclusion = RECEIPT_UNKNOWN_CONCLUSION
    this.#ledger.action('recovery', w.title, '复查没有确认派出，是否继续？', w.id)
    this.#ledger.save(w, RECEIPT_UNKNOWN_CONCLUSION, true)
  }

  /**
   * 委派里查不到这次派发时，说明为什么仍不能断定没派出；能断定时返回空。
   * 只有派发意图还在委派保留期的安全窗口内、作用域一致，查不到才等于没派出。
   */
  #unprovable({ at, scope }: DispatchMeta): string | undefined {
    const age = this.#p.now() - at
    if (age < 0) return '派发时间晚于当前时间'
    if (age >= DELEGATION_RETENTION_MS) return '超出委派保留期'
    if (age >= DELEGATION_RETENTION_MS - DISPATCH_RECONCILE_SAFETY_MS) return '接近委派保留期上限'
    if (scope !== this.#p.scope) return '派发作用域与当前作用域不一致'
    return undefined
  }
  /**
   * 查不清有没有派出。复查没有用户在等，出恢复卡交给用户决定；其余只报告、不改状态：
   * 原因进诊断记录，同一原因只报一次，时间线文案相同时不重复追加。
   */
  #unverified(id: string, code: string) {
    const w = this.#p.store.get('assistant-works', id) as Work | undefined
    if (!w || !isDispatching(w) || this.sending(id)) return
    if (w.dispatch?.operation === 'work_recheck') return this.#uncertainRecheck(w)
    if (w.reconcile === code) return
    w.reconcile = code
    this.#ledger.save(w, w.timeline.at(-1)?.text === RECONCILE_UNVERIFIED_TIMELINE ? undefined : RECONCILE_UNVERIFIED_TIMELINE)
    this.#p.report?.(new Error(`助理派发对账待核对：任务 ${id}，原因 ${code}`), '派发任务')
  }
  /** 重启后按操作键核对上次进程留下的派发意图。 */
  async recover(works: Work[]) {
    for (const candidate of works) {
      if (!isDispatching(candidate) || this.sending(candidate.id)) continue
      const { key } = candidate.dispatch!
      let result: OperationLookup
      try {
        result = await this.#p.lookup(key)
      } catch {
        // 查询端口异常时保持原状，等下次对账再试。
        continue
      }
      if (this.sending(candidate.id)) continue
      const current = this.#p.store.get('assistant-works', candidate.id) as Work | undefined
      if (!current || !isDispatching(current)) continue
      if (result.status === 'found' && result.envelope.delegationRef) {
        current.reconcile = 'found'
        this.#accept(current, result.envelope, RECONCILE_FOUND_TIMELINE)
        this.#ledger.observe(current, result.envelope)
      } else if (result.status === 'absent') {
        const reason = this.#unprovable(current.dispatch!)
        if (reason) {
          this.#unverified(current.id, `absent:${reason}`)
          continue
        }
        current.state = 'failed'
        current.conclusion = DISPATCH_UNWRITTEN_CONCLUSION
        current.reconcile = 'unwritten'
        // 复查是系统到点自己发起的，没派出要告诉用户。
        this.#ledger.save(current, RECONCILE_UNWRITTEN_TIMELINE, current.dispatch!.operation === 'work_recheck')
      } else this.#unverified(current.id, 'missing')
    }
  }
}
