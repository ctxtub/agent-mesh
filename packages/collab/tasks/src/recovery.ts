/**
 * 重启后恢复持久派发，并周期对账结果不确定的宿主执行。
 * 驱动实现了 reconcile 的，由驱动向宿主查证，期间保留 binding 占用；没有实现的，中断后直接按失败结束。
 */
import { addAbortListener } from 'node:events'
import type { DispatchReceipt, Reconcile, ReconcileObservation, ReconcileTranscriptBatch } from '@agent-mesh/contracts/driver'
import { writeDiagnostic } from '@agent-mesh/infra/diagnostics'
import { S } from '@agent-mesh/kernel/a2a'
import { now } from '@agent-mesh/kernel/crypto'
import { str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { currentDispatch, type DispatchAttempt, releaseDispatch, saveDispatchReceipt } from './dispatch.ts'
import type { ActiveEntry, Loose, TaskRow } from './engine.ts'

const QUERY_TIMEOUT_MS = 10_000
const ACTIVE_POLL_MS = 5_000
export interface RecoveryOptions {
  /** 对账查询的超时；生产缺省 10 秒，测试注入小值。 */
  queryTimeoutMs?: number
  /** 停机信号：放弃在途的查询和等待中的重试。 */
  signal?: AbortSignal
}
const MAX_BACKOFF_MS = 60_000

interface Probe {
  controller: AbortController
  again: boolean
  finished: Promise<void>
}

interface Retry {
  failures: number
  continuation?: unknown
  timer: NodeJS.Timeout
}

/** 引擎提供给恢复过程的成员。 */
export interface RecoveryHost {
  readonly stopping: boolean
  store: Store
  active: Map<string, ActiveEntry>
  drivers: Map<string, { reconcile?: Reconcile }>
  settleDispatch(attempt: DispatchAttempt, result: Loose, receipt?: DispatchReceipt, evidence?: string, transcript?: ReconcileTranscriptBatch): boolean
  appendDispatchTranscript(row: TaskRow, turn: number, batch: ReconcileTranscriptBatch): boolean
  readDispatchTranscript(id: string, turn: number): readonly unknown[]
  readonly safe: (value: unknown) => string
  readonly diagnose: (error: unknown) => void
  approvals: { recover(): void }
  mark(id: string, state: string, text?: string, metadata?: Loose): unknown
  kick(): void
}

export class Recovery {
  #host: RecoveryHost
  #probes = new Map<string, Probe>()
  #retries = new Map<string, Retry>()
  #queryTimeoutMs: number
  constructor(host: RecoveryHost, { queryTimeoutMs = QUERY_TIMEOUT_MS, signal }: RecoveryOptions = {}) {
    this.#host = host
    this.#queryTimeoutMs = queryTimeoutMs
    signal?.addEventListener('abort', () => this.#stop(), { once: true })
  }
  /** 过期审批，恢复残留 attempt，之后唤醒对账与排队。 */
  recover(): void {
    const host = this.#host
    host.approvals.recover()
    const canceled: DispatchAttempt[] = []
    host.store.tx(() => {
      for (const a of host.store.inPhase('attempts', ['starting', 'running']) as Loose[]) {
        if (a.reconcilable) {
          const current = currentDispatch(host.store, a as DispatchAttempt)
          if (!current) continue
          const { attempt, binding, row } = current
          if (attempt.operation) {
            host.store.put('attempts', attempt.id, { ...attempt, phase: 'unknown' })
            host.mark(row.id, S.WORKING, 'Prior runtime execution outcome is unconfirmed.', { executionObservation: 'uncertain' })
          } else if (attempt.cancelIntent) {
            canceled.push(attempt)
          } else {
            host.store.put('attempts', attempt.id, { ...attempt, phase: 'queued' })
            releaseDispatch(host.store, binding)
            if (row.state !== S.SUBMITTED) host.mark(row.id, S.SUBMITTED, 'Queued before dispatch')
          }
          continue
        }
        host.store.put('attempts', a.id, { ...a, phase: 'unknown' })
        if (!host.store.task(a.taskId)) continue
        host.mark(a.taskId, S.FAILED, 'Prior execution was interrupted; its outcome is unconfirmed.', { failureCode: 'INTERRUPTED' })
      }
    })
    for (const attempt of canceled) host.settleDispatch(attempt, { state: 'canceled', text: 'Canceled before dispatch' })
    host.kick()
    void this.reconcile().catch(host.diagnose)
  }

  async reconcile(agent?: string, wake = false, executionId?: string): Promise<void> {
    const host = this.#host
    if (host.stopping) return
    const probes = []
    for (const attempt of host.store.inPhase('attempts', ['unknown']) as DispatchAttempt[]) {
      if (!attempt.reconcilable || (executionId && attempt.id !== executionId)) continue
      const current = currentDispatch(host.store, attempt)
      if (!current || (agent && current.row.agent !== agent) || host.active.has(attempt.taskId)) continue
      const probe = this.#probes.get(attempt.id)
      if (probe) {
        if (wake) {
          probe.again = true
          probe.controller.abort('observation superseded')
        }
        probes.push(probe.finished)
      } else if (wake || !this.#retries.has(attempt.id)) {
        probes.push(this.#probe(attempt, wake))
      }
    }
    await Promise.all(probes)
  }

  #probe(expected: DispatchAttempt, wake = false): Promise<void> {
    const host = this.#host
    const retry = this.#retries.get(expected.id)
    clearTimeout(retry?.timer)
    this.#retries.delete(expected.id)
    const current = currentDispatch(host.store, expected)
    if (!current || current.attempt.phase !== 'unknown' || !current.attempt.operation || host.stopping) return Promise.resolve()
    const { attempt, row } = current
    const driver = host.drivers.get(row.agent)
    if (!driver?.reconcile) return Promise.resolve()
    const reconcile = driver.reconcile.bind(driver)
    const controller = new AbortController()
    const operation = attempt.operation!
    const expires = performance.now() + this.#queryTimeoutMs
    const deadline = setTimeout(() => controller.abort('query timed out'), this.#queryTimeoutMs).unref()
    const probe: Probe = { controller, again: false, finished: Promise.resolve() }
    let listener: ReturnType<typeof addAbortListener>
    const aborted = new Promise<ReconcileObservation>((resolve) => {
      listener = addAbortListener(controller.signal, () => resolve({ state: 'unknown', reason: 'Reconcile query aborted' }))
    })
    const queried = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return reconcile({
        taskId: row.id,
        executionId: attempt.id,
        bindingId: attempt.bindingId,
        epoch: attempt.epoch,
        text: attempt.text,
        operation,
        receipt: attempt.receipt,
        cancelIntent: attempt.cancelIntent,
        signal: controller.signal,
        transcript: {
          deadline: expires,
          read: () => host.readDispatchTranscript(row.id, attempt.epoch),
          continuation: retry?.continuation,
        },
      })
    })
    let failures = wake ? 0 : (retry?.failures ?? 0)
    let delay: number | undefined
    let continuation = retry?.continuation
    probe.finished = Promise.race([queried, aborted])
      .then((observation) => {
        if (controller.signal.aborted) {
          if (controller.signal.reason === 'query timed out') throw new Error('Reconcile query timed out')
          return
        }
        delay = this.#observe(attempt, row.state, observation, (value) => {
          continuation = value
        })
        if (observation.state === 'active') failures = 0
      })
      .catch((error) => {
        if (host.stopping || probe.again) return
        delay = this.#observe(attempt, row.state, { state: 'unknown', reason: host.safe((error as Loose)?.message ?? error) })
      })
      .catch((error) => {
        host.diagnose(error)
        delay = 0
      })
      .finally(() => {
        clearTimeout(deadline)
        listener[Symbol.dispose]()
      })
    this.#probes.set(attempt.id, probe)
    // A timed-out implementation still owns its flight until its promise returns.
    const release = async () => {
      await probe.finished
      this.#probes.delete(attempt.id)
      if (host.stopping) return
      const latest = currentDispatch(host.store, attempt)
      if (!latest || latest.attempt.phase !== 'unknown') return
      if (probe.again) {
        await this.#probe(latest.attempt, true)
      } else if (delay !== undefined) {
        if (delay === 0) delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(failures++, 6))
        const timer = setTimeout(() => {
          void this.#probe(latest.attempt).catch(host.diagnose)
        }, delay).unref()
        this.#retries.set(attempt.id, { failures, continuation, timer })
      }
    }
    void queried.then(release, release).catch(host.diagnose)
    return probe.finished
  }

  #observe(expected: DispatchAttempt, state: string, observation: ReconcileObservation, acceptContinuation?: (value: unknown) => void): number | undefined {
    const host = this.#host
    if (host.stopping) return
    const current = currentDispatch(host.store, expected)
    if (
      !current ||
      current.attempt.phase !== 'unknown' ||
      current.row.state !== state ||
      current.attempt.cancelIntent?.requestedAt !== expected.cancelIntent?.requestedAt ||
      current.attempt.operation?.requestKey !== expected.operation?.requestKey ||
      current.attempt.operation?.credentialGeneration !== expected.operation?.credentialGeneration
    )
      return
    const { attempt, row } = current
    switch (observation.state) {
      case 'settled':
        if (host.settleDispatch(attempt, observation.result, observation.receipt, undefined, observation.transcript)) host.kick()
        return
      case 'notAccepted':
        // A known acceptance cannot be superseded by negative lookup evidence.
        if (!attempt.receipt) {
          const evidence = str(observation.evidence, 'non-acceptance evidence', 4096)
          if (
            host.settleDispatch(
              attempt,
              attempt.cancelIntent
                ? { state: 'canceled', text: 'Canceled before runtime acceptance' }
                : { state: 'rejected', text: 'Runtime did not accept the dispatch' },
              undefined,
              evidence,
            )
          )
            host.kick()
          return
        }
        this.#uncertain(current, 'Negative observation contradicts a saved receipt')
        return 0
      case 'active':
        host.store.tx(() => {
          saveDispatchReceipt(host.store, current, observation.receipt)
          if (row.value.metadata?.executionObservation === 'uncertain')
            host.mark(row.id, S.WORKING, 'Runtime execution confirmed.', { executionObservation: undefined })
        })
        if (observation.transcript) {
          const committed = host.appendDispatchTranscript(row, attempt.epoch, observation.transcript)
          acceptContinuation?.(committed ? observation.transcript.continuation : undefined)
        }
        return ACTIVE_POLL_MS
      case 'unknown':
        this.#uncertain(current, observation.reason)
        return 0
    }
    throw new Error('Invalid reconcile observation')
  }

  #uncertain({ attempt, row }: NonNullable<ReturnType<typeof currentDispatch>>, reason: string): void {
    const host = this.#host
    const cause = host.safe(reason).slice(0, 300)
    host.store.tx(() => {
      if (row.value.metadata?.executionObservation !== 'uncertain')
        host.mark(row.id, S.WORKING, 'Runtime execution outcome is unconfirmed.', { executionObservation: 'uncertain' })
      if (attempt.cause === cause) return
      host.store.put('attempts', attempt.id, { ...attempt, cause })
      writeDiagnostic(host.store, { taskId: row.id, executionId: attempt.id, kind: 'reconcile-unconfirmed', basis: cause, at: now() })
    })
  }

  #stop(): void {
    for (const { controller } of this.#probes.values()) controller.abort('shutdown')
    for (const { timer } of this.#retries.values()) clearTimeout(timer)
    this.#retries.clear()
  }
}
