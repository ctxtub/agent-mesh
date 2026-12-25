/**
 * 本机任务引擎：接收（幂等去重、来源绑定、模型校验）、排队、调度、等待、取消与会话内控制。
 * 单次执行在 execution.ts，启动恢复与不确定执行的对账在 recovery.ts。
 * 状态更新在事务内提交，同一任务内 seq 单调。
 */
import type { InputQuestion } from '@agent-mesh/contracts/commands'
import {
  type DispatchReceipt,
  type DriverSteerResult,
  type ReconcileTranscriptBatch,
  requestedModel,
  requireCapability,
  validateDriver,
} from '@agent-mesh/contracts/driver'
import { bindSource, resolveSource } from '@agent-mesh/contracts/source'
import { TRANSCRIPT_DEFAULTS, type TranscriptCaps } from '@agent-mesh/contracts/transcript'
import { message, S, settled, terminal, textOf, validateMessage } from '@agent-mesh/kernel/a2a'
import { digest, now, sleep, uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import { sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'
import type { Store } from '@agent-mesh/store'
import { Approvals } from './approvals.ts'
import { currentDispatch, type DispatchAttempt, saveDispatchReceipt } from './dispatch.ts'
import { ExecutionRunner } from './execution.ts'
import type { TranscriptLog } from './io/transcript-log.ts'
import { Recovery } from './recovery.ts'

export type Loose = Record<string, any>

/** 宿主清单里影响派单的声明。 */
export interface RuntimePolicy {
  modelProvider?: 'forbidden'
}

/** 任务表的一行；value 为已解析的任务 JSON。 */
export interface TaskRow {
  id: string
  agent: string
  owner: string
  context: string
  binding: string
  state: string
  updated: number
  value: any
}

/** active 表项：一次在途执行的驱动面（agent/attempt/controller/promise）。 */
export interface ActiveEntry {
  agent: string
  attempt: Loose
  controller: AbortController
  promise?: Promise<void>
}

/** 每个非转录事件写库后同步调用；发布方在事务里时，处理也在同一事务内。 */
export type EngineEventListener = (taskId: string, event: Loose, sequence: number) => void

export interface EngineDeps {
  policyOf?: (agent: string) => RuntimePolicy
  /** 转录文件；缺省不记转录。 */
  transcriptLog?: TranscriptLog | null
  /** 对账查询超时（毫秒）；缺省 10 秒。 */
  recoveryQueryMs?: number
  /** 单个任务的转录上限，覆盖默认值。 */
  transcriptCaps?: Partial<TranscriptCaps>
  /** 去掉已登记的密钥；缺省只遮蔽通用形态的令牌。 */
  safe?: (value: unknown) => string
  diagnose?: (error: unknown) => void
  onEvent?: EngineEventListener
  /** 执行中的宿主调用 Mesh 命令。 */
  tools?: (scope: Loose, method: string, args: Loose) => Promise<unknown>
  /** 停机信号：先于 close 发出，让正在等待宿主确认的追加输入和取消立即返回。 */
  signal?: AbortSignal
}

const FINISHED: Record<string, 'completed' | 'failed' | 'canceled'> = { [S.COMPLETED]: 'completed', [S.FAILED]: 'failed', [S.CANCELED]: 'canceled' }
/** 事件是否表示任务运行结束；REJECTED 没有真正运行，不算。 */
export const finishedState = (event: Loose) => FINISHED[event.statusUpdate?.status?.state ?? event.task?.status?.state]

/** Host-independent lifecycle. A Task may span multiple runtime turns. */
export class Engine {
  c: Loose
  store: Store
  drivers: Map<string, any>
  active: Map<string, ActiveEntry>
  bindingsBusy: Set<string>
  scheduled?: boolean
  approvals: Approvals
  readonly transcriptCaps: TranscriptCaps
  readonly safe: (value: unknown) => string
  readonly diagnose: (error: unknown) => void
  readonly tools: (scope: Loose, method: string, args: Loose) => Promise<unknown>
  #onEvent: EngineEventListener
  #policyOf: (agent: string) => RuntimePolicy
  #exec: ExecutionRunner
  #transcriptLog: TranscriptLog | null
  #recovery: Recovery
  #steering = new Map<string, { hash: string; result: Promise<Loose> }>()
  #steeringByTask = new Map<string, Promise<Loose>>()
  #stop = new AbortController()
  #stopSignal: AbortSignal

  constructor(config: Loose, store: Store, drivers: Map<string, any>, deps: EngineDeps = {}) {
    this.c = config
    this.store = store
    this.drivers = drivers
    for (const driver of drivers.values()) validateDriver(driver)
    this.active = new Map()
    this.bindingsBusy = new Set()
    this.approvals = new Approvals(this)
    this.transcriptCaps = { ...TRANSCRIPT_DEFAULTS, ...deps.transcriptCaps }
    this.#transcriptLog = deps.transcriptLog ?? null
    this.safe = deps.safe ?? ((value) => sanitize(value))
    this.diagnose = deps.diagnose ?? (() => {})
    this.tools =
      deps.tools ??
      (async () => {
        throw new Error('Tools not attached')
      })
    this.#onEvent = deps.onEvent ?? (() => {})
    this.#stopSignal = deps.signal ? AbortSignal.any([this.#stop.signal, deps.signal]) : this.#stop.signal
    this.#policyOf = deps.policyOf ?? (() => ({}))
    this.#exec = new ExecutionRunner(this)
    this.#recovery = new Recovery(this, { queryTimeoutMs: deps.recoveryQueryMs, signal: this.#stopSignal })
  }
  /** 停机信号一发出就不再接任务、派发和对账。 */
  get stopping(): boolean {
    return this.#stopSignal.aborted
  }
  policy(agent: string): RuntimePolicy {
    return this.#policyOf(agent)
  }
  owned(agent: string, owner: string, id: string): TaskRow {
    str(id, 'task id', 256)
    return this.store.owned(agent, owner, id) as TaskRow
  }
  publish(id: string, event: Loose): number | null {
    // 转录只写文件，不触发 onEvent：否则每条节流快照都会向 outbox 写一份完整任务。
    if (event.transcript !== undefined) return this.#transcriptLog?.append(id, event.transcript) ?? null
    const sequence = this.store.event(id, event)
    this.#onEvent(id, event, sequence)
    return sequence
  }
  /** 转录只读查询；没有文件时返回空集合。 */
  transcriptCount(id: string): number {
    return this.#transcriptLog ? this.#transcriptLog.count(id) : 0
  }
  transcriptTail(id: string, params: Loose = {}) {
    return this.#transcriptLog ? this.#transcriptLog.tail(id, params) : { events: [] }
  }
  transcriptForward(id: string, after: number, limit = 500) {
    return this.#transcriptLog ? this.#transcriptLog.after(id, after, limit) : { events: [], scannedTo: after }
  }
  mark(id: string, state: string, text = '', metadata: Loose = {}) {
    return this.store.tx(() => {
      const row = this.store.task(id) as TaskRow | undefined
      if (!row || terminal(row.state)) return row?.value
      const task = row.value
      const timestamp = new Date(Math.max(Date.now(), Date.parse(task.status.timestamp) + 1)).toISOString()
      task.status = { state, timestamp, ...(text ? { message: message(text, row.context, id) } : {}) }
      if (Object.keys(metadata).length) task.metadata = { ...task.metadata, ...metadata }
      this.store.saveTask(task)
      if (state === S.INPUT_REQUIRED && metadata.mesh?.questions) this.publish(id, { task })
      this.publish(id, { statusUpdate: { taskId: id, contextId: row.context, status: task.status } })
      return task
    })
  }
  /** 给任务补记元信息，不改变状态；任务已被清理时不写。 */
  annotate(id: string, metadata: Loose): void {
    const task = (this.store.task(id) as TaskRow | undefined)?.value
    if (task) this.store.saveTask({ ...task, metadata: { ...task.metadata, ...metadata } })
  }
  accept(agent: string, owner: string, params: Loose, source?: Loose, onAccepted?: (task: Loose) => void) {
    ensure(!this.stopping, 'Mesh is stopping', -32004)
    ensure(object(params) && !params.tenant, 'Tenant routing is not configured', -32004)
    const definition = this.c.agents[agent],
      driver = this.drivers.get(agent)
    ensure(definition && driver, 'Unknown agent', -32004)
    const original = validateMessage(params.message) as Loose,
      hash = digest({ message: original, metadata: params.metadata ?? {} })
    source ??= resolveSource(this.c as any, owner, original.metadata?.mesh?.source)
    const requested = requestedModel(driver, original.metadata?.mesh?.model, this.policy(agent))
    // Current execution adapters are text-only. Preserve the general protocol model and reject unsupported execution.
    ensure(
      original.parts.every((p: Loose) => typeof p.text === 'string' && (!p.mediaType || p.mediaType === 'text/plain')),
      'Unsupported input mode',
      -32005,
    )
    const m = { ...original, metadata: { ...original.metadata, mesh: { ...original.metadata?.mesh, source: { ...source, receivedAt: now() } } } } as Loose
    const previous = this.store.remembered(agent, owner, m.messageId)
    if (previous) {
      ensure(previous.hash === hash, 'messageId reused with different content')
      const task = this.owned(agent, owner, previous.task).value
      if (onAccepted) this.store.tx(() => onAccepted(task))
      return structuredClone(task)
    }
    const key = digest([agent, owner, m.messageId])
    const pending = this.#steering.get(key)
    if (pending) {
      ensure(pending.hash === hash, 'messageId reused with different content')
      return pending.result.then(() => {
        const task = this.owned(agent, owner, m.taskId).value
        if (onAccepted) this.store.tx(() => onAccepted(task))
        return structuredClone(task)
      })
    }
    const existing = m.taskId ? this.owned(agent, owner, m.taskId) : null
    const context = m.contextId ?? existing?.context ?? uid()
    if (existing) {
      bindSource(existing.value.metadata?.mesh?.source, source)
      if (requested) ensure(digest(requested) === digest(existing.value.metadata?.mesh?.requestedModel ?? null), 'Model cannot change within a task')
      ensure(existing.context === context, 'taskId/contextId mismatch')
      if (existing.state === S.WORKING) {
        ensure(existing.value.metadata?.executionObservation !== 'uncertain', 'Task execution is unconfirmed', -32004)
        requireCapability(driver, 'steer')
        const prior = this.#steeringByTask.get(existing.id)
        const result = (prior ? prior.catch(() => {}) : Promise.resolve())
          .then(() => this.#steer(existing, m, hash, driver, onAccepted))
          .finally(() => {
            this.#steering.delete(key)
            if (this.#steeringByTask.get(existing.id) === result) this.#steeringByTask.delete(existing.id)
          })
        this.#steeringByTask.set(existing.id, result)
        this.#steering.set(key, { hash, result })
        return result
      }
      ensure(!terminal(existing.state), 'Task has ended; send a new task in the same conversation', -32004)
      ensure(existing.state === S.INPUT_REQUIRED, 'Task is not ready to accept input; retry once it is running', -32004)
      requireCapability(driver, 'input')
    }
    ensure(driver.online !== false, 'Agent runtime is offline', -32004, 'AGENT_OFFLINE')
    let result: Loose | undefined
    this.store.tx(() => {
      let row = existing
      const bindingId = digest([this.c.nodeId, agent, owner, context])
      let binding = this.store.get('bindings', bindingId) as Loose | undefined
      if (binding?.turns && !row) requireCapability(driver, 'resume')
      if (binding) bindSource(binding.source, source)
      if (!binding)
        binding = {
          source,
          id: bindingId,
          agentId: agent,
          owner,
          context,
          runtimeSessionId: null,
          cwd: definition.cwd,
          mode: 'managed',
          deliveryMode: 'manual-inbox',
          turns: 0,
          epoch: 0,
        }
      this.store.put('bindings', bindingId, binding)
      if (!row) {
        const id = uid(),
          task = {
            id,
            contextId: context,
            status: { state: S.SUBMITTED, timestamp: now() },
            history: [{ ...m, taskId: id, contextId: context }],
            artifacts: [],
            metadata: { mesh: { source: m.metadata.mesh.source, ...(requested ? { requestedModel: requested } : {}) } },
          }
        this.store.createTask({ task, agent, owner, binding: bindingId })
        row = this.store.task(id) as TaskRow
        this.publish(id, { task })
      } else {
        this.store.del('input-holds', row.id)
        if (row.value.metadata?.mesh) delete row.value.metadata.mesh.questions
        row.value.history.push({ ...m, taskId: row.id, contextId: context })
        this.store.saveTask(row.value)
        this.mark(row.id, S.SUBMITTED, 'Input accepted')
      }
      this.store.remember(agent, owner, m.messageId, hash, row.id)
      const inputText = textOf(m)
      const enqueued = this.enqueue(row.id, inputText, 'peer', Boolean(existing))
      this.#publishUserMessage(row.id, enqueued.epoch, inputText)
      result = (this.store.task(row.id) as TaskRow).value
      onAccepted?.(result!)
    })
    this.kick()
    return structuredClone(result!)
  }
  async #steer(row: TaskRow, m: Loose, hash: string, driver: Loose, onAccepted?: (task: Loose) => void) {
    ensure(!this.stopping, 'Mesh is stopping', -32004)
    const before = this.owned(row.agent, row.owner, row.id)
    ensure(!terminal(before.state), 'Task has ended; send a new task in the same conversation', -32004)
    ensure(before.state === S.WORKING && before.value.metadata?.executionObservation !== 'uncertain', 'Task is not ready to accept running input', -32004)
    const binding = this.store.get('bindings', before.binding) as Loose | undefined
    const attempt = binding?.activeExecutionId ? (this.store.get('attempts', binding.activeExecutionId) as DispatchAttempt | undefined) : undefined
    const retryHint = 'Host has not acknowledged this task yet; retry once accepted'
    const current = ensure(attempt?.taskId === row.id ? currentDispatch(this.store, attempt) : undefined, retryHint, -32004)!
    ensure(!current.attempt.cancelIntent, 'Task cancellation is already in progress', -32004)
    const receipt = ensure(current.attempt.receipt, retryHint, -32004)!
    ensure(receipt.runtimeSessionId, retryHint, -32004)
    ensure(driver.online !== false, 'Agent runtime is offline', -32004, 'AGENT_OFFLINE')
    const text = textOf(m)
    const result: DriverSteerResult = await driver.steer({
      taskId: row.id,
      executionId: current.attempt.id,
      epoch: current.attempt.epoch,
      binding: current.binding,
      receipt,
      text,
      requestKey: `steer:${current.attempt.id}:${m.messageId}`,
      signal: this.#stopSignal,
    })
    const accepted = this.store.tx(() => {
      const latest = ensure(currentDispatch(this.store, current.attempt), 'Task execution ended while input was being delivered', -32004)!
      if (result.receipt) saveDispatchReceipt(this.store, latest, result.receipt)
      const task = latest.row.value
      task.history.push({ ...m, taskId: row.id, contextId: row.context, metadata: { ...m.metadata, mesh: { ...m.metadata.mesh, steer: true } } })
      this.store.saveTask(task)
      this.store.remember(row.agent, row.owner, m.messageId, hash, row.id)
      this.#publishUserMessage(row.id, current.attempt.epoch, text)
      this.publish(row.id, { task })
      return task
    })
    // An inline push subscription can fail after the host has already accepted the message.
    if (onAccepted) this.store.tx(() => onAccepted(accepted))
    return structuredClone(accepted)
  }
  #publishUserMessage(id: string, turn: number, text: string) {
    // The engine owns user/message even when the host echoes its input.
    const cut = truncateUtf8(this.safe(text), this.transcriptCaps.textBytes)
    this.publish(id, {
      transcript: {
        type: 'user/message',
        display: { cat: 'user', text: cut.text },
        ts: Date.now(),
        turn,
        data: { content: [{ type: 'text', text: cut.text }] },
        ...(cut.truncated ? { truncated: true } : {}),
      },
    })
  }
  enqueue(taskId: string, text: string, source: string, inputContinuation = false) {
    const row = this.store.task(taskId) as TaskRow,
      binding = this.store.get('bindings', row.binding) as Loose
    binding.turns++
    binding.epoch++
    const attempt = {
      id: uid(),
      taskId,
      bindingId: binding.id,
      epoch: binding.epoch,
      phase: 'queued',
      text,
      source,
      ...(inputContinuation ? { inputContinuation: true } : {}),
      created: Date.now(),
    }
    this.store.put('bindings', binding.id, binding)
    this.store.put('attempts', attempt.id, attempt)
    return attempt
  }
  kick() {
    if (this.scheduled || this.stopping) return
    this.scheduled = true
    setImmediate(() => {
      this.scheduled = false
      try {
        this.drain()
      } catch (e) {
        this.diagnose(e)
      }
    })
  }
  drain() {
    if (this.stopping) return
    for (const a of (this.store.inPhase('attempts', ['queued']) as Loose[]).sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))) {
      const row = this.store.task(a.taskId) as TaskRow | undefined,
        binding = this.store.get('bindings', a.bindingId) as Loose
      if (a.source === 'child-result') {
        this.store.put('attempts', a.id, { ...a, phase: 'discarded' })
        if (row) this.mark(row.id, S.FAILED, 'Prior automatic continuation was not executed; submit a new task to continue.', { failureCode: 'INTERRUPTED' })
        continue
      }
      if (!row || terminal(row.state)) {
        this.store.put('attempts', a.id, { ...a, phase: 'discarded' })
        continue
      }
      const driver = this.drivers.get(row.agent)
      if (!driver || driver.online === false) continue
      // This is session consistency, not an Agent/mesh concurrency budget.
      // Independent sessions, including those with the same cwd, are host-controlled.
      // 「检查」与「占用」之间不得出现 await：现靠单线程 + 同步存储保证两者不交错，
      // 换实现（含换存储）必须保持——这是会话一致性约束，不是并发预算。
      if (this.bindingsBusy.has(binding.id) || binding.activeExecutionId) continue
      const controller = new AbortController()
      a.phase = 'starting'
      if (typeof driver.reconcile === 'function') {
        a.reconcilable = true
        this.store.tx(() => {
          this.store.put('attempts', a.id, a)
          this.store.put('bindings', binding.id, { ...binding, activeExecutionId: a.id })
        })
      } else {
        delete a.reconcilable
        this.store.put('attempts', a.id, a)
      }
      this.bindingsBusy.add(binding.id)
      const entry: ActiveEntry = { agent: row.agent, attempt: a, controller }
      this.active.set(row.id, entry)
      entry.promise = Promise.resolve()
        .then(() => this.execute(a, controller))
        .catch(this.diagnose)
        .finally(() => {
          this.active.delete(row.id)
          this.bindingsBusy.delete(binding.id)
          if (a.reconcilable) void this.#recovery.reconcile(row.agent, false, a.id).catch(this.diagnose)
          this.kick()
        })
    }
  }
  execute(attempt: Loose, controller: AbortController): Promise<void> {
    return this.#exec.run(attempt, controller)
  }
  async wait(agent: string, owner: string, id: string, signal?: AbortSignal, timeoutMs = Infinity) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      signal?.throwIfAborted()
      const t = this.owned(agent, owner, id).value
      if (settled(t.status.state) || t.metadata?.executionObservation === 'uncertain' || Date.now() >= deadline) return t
      await sleep(20, signal)
    }
  }
  async cancel(agent: string, owner: string, id: string) {
    const row = this.owned(agent, owner, id)
    ensure(row.state === S.CANCELED || !terminal(row.state), 'Task is not cancelable', -32002)
    if (row.state === S.CANCELED) return row.value
    const active = this.active.get(id)
    const binding = this.store.get('bindings', row.binding) as Loose | undefined
    const executionId = binding?.activeExecutionId
    const dispatch = executionId ? (this.store.get('attempts', executionId) as DispatchAttempt | undefined) : undefined
    if (dispatch?.taskId === id) return this.#cancelDispatch(dispatch, row, active)
    if (active) {
      requireCapability(this.drivers.get(agent), 'cancel')
      active.controller.abort('cancel')
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          active.promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new MeshError(-32002, 'Runtime stop is not confirmed', 'EXECUTION_UNKNOWN')), this.c.cancelMs)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    } else {
      ensure(row.value.metadata?.executionObservation !== 'uncertain', 'Runtime stop is unconfirmed', -32002, 'EXECUTION_UNKNOWN')
      this.mark(id, S.CANCELED, 'Canceled before next turn')
    }
    const result = this.owned(agent, owner, id).value
    ensure(result.status.state === S.CANCELED, 'Task did not enter canceled state', -32002)
    return result
  }
  async #cancelDispatch(dispatch: DispatchAttempt, row: TaskRow, active?: ActiveEntry) {
    requireCapability(this.drivers.get(row.agent), 'cancel')
    const recorded = this.store.tx(() => {
      const current = currentDispatch(this.store, dispatch)
      if (!current) throw new MeshError(-32002, 'Task is not cancelable')
      if (current.attempt.cancelIntent) return false
      this.store.put('attempts', dispatch.id, { ...current.attempt, cancelIntent: { requestedAt: Date.now() } })
      return true
    })
    active?.controller.abort('cancel')
    void this.#recovery.reconcile(row.agent, recorded, dispatch.id).catch(this.diagnose)
    const deadline = Date.now() + this.c.cancelMs
    for (;;) {
      ensure(!this.#stopSignal.aborted, 'Runtime stop is not confirmed', -32002, 'EXECUTION_UNKNOWN')
      const task = this.owned(row.agent, row.owner, row.id).value
      if (task.status.state === S.CANCELED) return task
      ensure(!terminal(task.status.state), 'Task did not enter canceled state', -32002)
      ensure(Date.now() < deadline, 'Runtime stop is not confirmed', -32002, 'EXECUTION_UNKNOWN')
      await sleep(20)
    }
  }
  requestInput(
    scope: Loose,
    prompt: string | undefined,
    questions: InputQuestion[] = [{ id: 'question', kind: 'text', prompt: str(prompt, 'question', 8192) }],
  ) {
    const question = prompt ?? questions.map((q) => [q.prompt, ...('options' in q ? q.options.map((o) => `${o.id} ${o.label}`) : [])].join('\n')).join('\n\n')
    const active = this.active.get(scope.parentTaskId)
    if (!active || active.attempt.id !== scope.executionId || active.attempt.epoch !== scope.epoch || active.controller.signal.aborted)
      throw new MeshError(-32004, 'Lifecycle control requires the active inbound turn')
    requireCapability(this.drivers.get(active.agent), 'input')
    ensure(!this.store.get('controls', scope.executionId), 'Input already requested', -32004)
    this.store.put('controls', scope.executionId, { question, questions })
    return { status: 'recorded', instruction: 'End this turn. The task pauses only after the runtime is quiescent.' }
  }
  recover() {
    this.#recovery.recover()
  }
  /** 周期查证结果不确定的执行。 */
  sweep(): Promise<void> {
    return this.#recovery.reconcile()
  }
  /** Driver notification after reconnecting or changing credential generation. */
  reconcile(agent: string): void {
    for (const active of this.active.values()) if (active.agent === agent && active.attempt.reconcilable) active.controller.abort('reconcile')
    void this.#recovery.reconcile(agent, true).catch(this.diagnose)
    this.kick()
  }
  settleDispatch(attempt: DispatchAttempt, result: Loose, receipt?: DispatchReceipt, evidence?: string, transcript?: ReconcileTranscriptBatch): boolean {
    return this.#exec.settle(attempt, result, undefined, receipt, evidence, transcript)
  }
  appendDispatchTranscript(row: TaskRow, turn: number, batch: ReconcileTranscriptBatch): boolean {
    return this.#exec.appendProcess(row, turn, batch)
  }
  readDispatchTranscript(id: string, turn: number): readonly unknown[] {
    return this.transcriptForward(id, 0, 5000)
      .events.filter(({ event }) => event.turn === turn)
      .map(({ event }) => event)
  }
  async close() {
    this.#stop.abort('shutdown')
    for (const a of this.active.values()) a.controller.abort('shutdown')
    await Promise.allSettled([...this.active.values()].map((a) => a.promise).concat([...this.#steering.values()].map((item) => item.result.then(() => {}))))
    await Promise.allSettled([...this.drivers.values()].map((d) => d.close?.()))
  }
}
