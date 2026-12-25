/**
 * 单次执行：驱动 run()、写检查点与转录、按结果迁移任务状态，以及取消、断连和结果未知时的收敛。
 * 没有墙钟期限，只有显式取消或停机会中止。状态迁移在事务内提交；转录在事务外写，回滚后 catch 路径仍能落盘。
 */

import {
  type DispatchOperation,
  type DispatchPreparation,
  type DispatchReceipt,
  type ReconcileTranscriptBatch,
  requireCapability,
} from '@agent-mesh/contracts/driver'
import { finalReplyEvent, type TranscriptCaps } from '@agent-mesh/contracts/transcript'
import { writeDiagnostic } from '@agent-mesh/infra/diagnostics'
import { message, modelSelection, S, terminal } from '@agent-mesh/kernel/a2a'
import { now, uid } from '@agent-mesh/kernel/crypto'
import { ensure, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { currentDispatch, type DispatchAttempt, releaseDispatch, saveDispatchReceipt } from './dispatch.ts'
import type { ActiveEntry, Loose, RuntimePolicy, TaskRow } from './engine.ts'
import { assembleFailureMessage } from './failure-assembly.ts'
import { TranscriptSink } from './transcript-sink.ts'

/** 引擎提供给执行过程的成员。 */
export interface ExecutionHost {
  store: Store
  drivers: Map<string, any>
  active: Map<string, ActiveEntry>
  readonly transcriptCaps: TranscriptCaps
  approvals: {
    request(scope: unknown, details: unknown, signal: AbortSignal): Promise<unknown>
    closeExecution(executionId: string): void
  }
  tools(scope: Loose, method: string, args: Loose): Promise<unknown>
  policy(agent: string): RuntimePolicy
  mark(id: string, state: string, text?: string, metadata?: Loose): unknown
  publish(id: string, event: Loose): number | null
  transcriptCount(id: string): number
  readonly safe: (value: unknown) => string
  readonly diagnose: (error: unknown) => void
}

export class ExecutionRunner {
  #host: ExecutionHost
  constructor(host: ExecutionHost) {
    this.#host = host
  }
  /** 同一 attempt 只能调用一次；中止后经 catch 路径收敛。 */
  async run(attempt: Loose, controller: AbortController): Promise<void> {
    const host = this.#host
    const managed = attempt.reconcilable === true
    const row = host.store.task(attempt.taskId) as TaskRow,
      binding = host.store.get('bindings', row.binding) as Loose,
      driver = host.drivers.get(row.agent)
    // No wall-clock execution deadline: only explicit cancellation/shutdown aborts.
    let sink: TranscriptSink | undefined
    let unknown = false
    let turnStarted = false
    try {
      controller.signal.throwIfAborted()
      attempt.phase = 'running'
      attempt.started = Date.now()
      host.store.put('attempts', attempt.id, attempt)
      const mesh = row.value.metadata?.mesh
      host.mark(row.id, S.WORKING, 'Running', mesh?.effort ? { mesh: { ...mesh, effort: { requested: null, reported: null } } } : {})
      sink = this.#sink(row, attempt.epoch, managed)
      const turnModel = row.value.metadata?.mesh?.requestedModel ?? row.value.metadata?.mesh?.selectedModel
      let dispatchModel = turnModel
      const startTurn = () => {
        turnStarted = true
        sink!.system({
          type: 'turn/start',
          turn: attempt.epoch,
          data: { ...(dispatchModel?.id ? { model: dispatchModel } : {}) },
        })
      }
      if (!managed) startTurn()
      const dispatch = () => {
        const current = currentDispatch(host.store, attempt as DispatchAttempt)
        ensure(current?.attempt.phase === 'running', 'Stale dispatch', -32004)
        return current!
      }
      const prepareDispatch = (preparation: DispatchPreparation): DispatchOperation => {
        controller.signal.throwIfAborted()
        const operation = host.store.tx(() => {
          const current = dispatch()
          ensure(!current.attempt.operation, 'Dispatch intent already registered', -32006)
          ensure(preparation.kind === 'start' || preparation.kind === 'resume', 'Invalid dispatch kind', -32006)
          const generation = str(preparation.credentialGeneration, 'credentialGeneration', 256)
          const operation: DispatchOperation = {
            kind: preparation.kind,
            credentialGeneration: generation,
            requestKey: attempt.id,
            ...(preparation.reference === undefined ? {} : { reference: preparation.reference }),
            ...(binding.runtimeSessionId ? { runtimeSessionId: binding.runtimeSessionId } : {}),
            ...(dispatchModel ? { model: dispatchModel } : {}),
          }
          host.store.put('attempts', attempt.id, { ...current.attempt, operation })
          return operation
        })
        startTurn()
        return operation
      }
      const acceptDispatch = (receipt: DispatchReceipt) => host.store.tx(() => saveDispatchReceipt(host.store, dispatch(), receipt))
      const scope = { id: binding.id, agentId: row.agent, parentTaskId: row.id, executionId: attempt.id, epoch: attempt.epoch, deliveryMode: 'manual-inbox' }
      const valid = () => host.active.get(row.id)?.attempt.id === attempt.id && !terminal((host.store.task(row.id) as TaskRow).state)
      const checkpoint = (patch: Loose) => {
        ensure(valid(), 'Stale runtime event', -32004)
        const effort = patch.effort
        if (effort !== undefined) {
          ensure(effort && typeof effort === 'object' && !Array.isArray(effort), 'Invalid checkpoint effort')
          for (const key of ['requested', 'reported']) {
            const value = effort[key]
            ensure(value === null || (typeof value === 'string' && value.length <= 64), `Invalid checkpoint effort.${key}`)
          }
        }
        const model = patch.model === undefined ? undefined : modelSelection(patch.model)
        const current = host.store.get('bindings', binding.id) as Loose
        if (managed && model) dispatchModel = model
        if (managed)
          ensure(
            patch.runtimeSessionId === undefined && patch.runtimeTurnId === undefined && patch.pid === undefined,
            'Use acceptDispatch() for a reconcilable execution identity',
            -32006,
          )
        if (patch.runtimeSessionId !== undefined) {
          str(patch.runtimeSessionId, 'runtimeSessionId', 256)
          current.runtimeSessionId = patch.runtimeSessionId
        }
        if (patch.runtimeTurnId !== undefined) {
          str(patch.runtimeTurnId, 'runtimeTurnId', 256)
          attempt.runtimeTurnId = patch.runtimeTurnId
          host.store.put('attempts', attempt.id, attempt)
        }
        if (patch.pid !== undefined && Number.isSafeInteger(patch.pid)) {
          attempt.pid = patch.pid
          host.store.put('attempts', attempt.id, attempt)
        }
        if (patch.model !== undefined || effort !== undefined) {
          const task = (host.store.task(row.id) as TaskRow).value
          task.metadata = {
            ...task.metadata,
            mesh: {
              ...task.metadata?.mesh,
              ...(patch.model !== undefined ? { selectedModel: model } : {}),
              ...(effort !== undefined ? { effort: { requested: effort.requested, reported: effort.reported } } : {}),
            },
          }
          host.store.saveTask(task)
          host.publish(row.id, { task })
        }
        host.store.put('bindings', binding.id, current)
      }
      const result = await driver.run({
        taskId: row.id,
        executionId: attempt.id,
        epoch: attempt.epoch,
        binding: attempt.inputContinuation ? { ...binding, inputContinuation: true } : binding,
        model: turnModel,
        source: row.value.metadata?.mesh?.source,
        text: attempt.text,
        signal: controller.signal,
        checkpoint,
        ...(managed ? { prepareDispatch, acceptDispatch } : {}),
        requestApproval: (details: unknown, { signal }: { signal?: AbortSignal } = {}) =>
          host.approvals.request(scope, details, signal ? AbortSignal.any([controller.signal, signal]) : controller.signal),
        progress: (text: unknown) => {
          if (valid() && (host.store.task(row.id) as TaskRow).state !== S.AUTH_REQUIRED) host.mark(row.id, S.WORKING, String(text ?? '').slice(0, 2048))
        },
        transcript: (event: unknown) => {
          if (valid() && (host.store.task(row.id) as TaskRow).state !== S.AUTH_REQUIRED) sink!.driver(event)
        },
        call: (method: string, args: Loose) => host.tools(scope, method, args),
      })
      if (!result?.hostFinal || (managed && controller.signal.reason === 'reconcile')) controller.signal.throwIfAborted()
      host.approvals.closeExecution(attempt.id)
      ensure(valid(), 'Stale runtime completion', -32004)
      if (managed) {
        const current = dispatch()
        if (current.attempt.operation) ensure(result?.hostFinal && current.attempt.receipt, 'Runtime did not confirm a receipted dispatch outcome', -32006)
        else {
          ensure(result?.state === 'failed', 'Dispatch intent was not registered', -32006)
          startTurn()
        }
      }
      this.settle(attempt, result, sink)
    } catch (e) {
      host.approvals.closeExecution(attempt.id)
      if (managed) {
        this.#handoff(attempt as DispatchAttempt, controller.signal, e, sink, turnStarted)
        return
      }
      unknown = ['EXECUTION_UNKNOWN', 'CONNECTION_LOST'].includes((e as Loose)?.reason)
      attempt.cause = host.safe((e as Loose)?.message ?? e).slice(0, 300)
      const causeNote = attempt.cause ? ` Cause: ${attempt.cause}` : ''
      const reason = controller.signal.reason
      // 调用方只看得到 status.message，宿主进程的退出码或信号要写进这句话里。
      const exitNote = Number.isSafeInteger((e as Loose)?.exitCode)
        ? ` (runtime exit code ${(e as Loose).exitCode})`
        : typeof (e as Loose)?.exitSignal === 'string' && (e as Loose).exitSignal
          ? ` (runtime signal ${(e as Loose).exitSignal})`
          : ''
      if (reason === 'cancel' && !unknown) host.mark(row.id, S.CANCELED, 'Execution stopped')
      else
        host.mark(
          row.id,
          S.FAILED,
          unknown
            ? (e as Loose).reason === 'CONNECTION_LOST'
              ? 'Runtime connection lost; execution outcome is unconfirmed. The host may still be running.'
              : `Runtime outcome is unconfirmed${exitNote}; the previous execution may still be running.${causeNote}`
            : reason === 'shutdown'
              ? 'Mesh stopped during execution'
              : `Runtime failed${exitNote}; see local diagnostics`,
          { failureCode: unknown ? 'EXECUTION_UNKNOWN' : reason === 'shutdown' ? 'INTERRUPTED' : 'RUNTIME_ERROR' },
        )
      writeDiagnostic(host.store, { taskId: row.id, executionId: attempt.id, error: host.safe((e as Loose)?.message ?? e), at: now() })
      if (sink) {
        sink.flushAll()
        sink.system({ type: 'turn/end', turn: attempt.epoch, data: { reason: (host.store.task(row.id) as TaskRow).state } })
      }
      attempt.phase = unknown ? 'unknown' : 'stopped'
      attempt.finished = Date.now()
      host.store.put('attempts', attempt.id, attempt)
    } finally {
      host.approvals.closeExecution(attempt.id)
      sink?.dispose()
    }
  }

  #sink(row: TaskRow, turn: number, reserveFinal = false): TranscriptSink {
    const host = this.#host
    let count = host.transcriptCaps.maxEvents
    try {
      count = host.transcriptCount(row.id)
    } catch {
      try {
        host.diagnose(new Error('Transcript quota could not be read'))
      } catch {}
    }
    return new TranscriptSink({
      write: (value) => host.publish(row.id, { transcript: value }),
      caps: host.transcriptCaps,
      safe: host.safe,
      diagnose: host.diagnose,
      count,
      reserveFinal,
      turn,
    })
  }

  #handoff(expected: DispatchAttempt, signal: AbortSignal, error: unknown, sink: TranscriptSink | undefined, turnStarted: boolean): void {
    const host = this.#host
    const current = currentDispatch(host.store, expected)
    if (!current) return
    const { attempt, binding, row } = current
    const cause = host.safe((error as Loose)?.message ?? error).slice(0, 300)
    sink?.flushAll()
    if (attempt.operation) {
      host.store.tx(() => {
        host.store.put('attempts', attempt.id, { ...attempt, phase: 'unknown', cause })
        host.mark(row.id, S.WORKING, 'Runtime execution outcome is unconfirmed.', { executionObservation: 'uncertain' })
        writeDiagnostic(host.store, { taskId: row.id, executionId: attempt.id, kind: 'dispatch-unconfirmed', error: cause, at: now() })
      })
    } else if ((signal.reason === 'shutdown' || signal.reason === 'reconcile') && !attempt.cancelIntent) {
      host.store.tx(() => {
        host.store.put('attempts', attempt.id, { ...attempt, phase: 'queued' })
        releaseDispatch(host.store, binding)
        host.mark(row.id, S.SUBMITTED, 'Queued before dispatch')
      })
    } else {
      if (!turnStarted) sink?.system({ type: 'turn/start', turn: attempt.epoch })
      this.settle(
        attempt,
        attempt.cancelIntent
          ? { state: 'canceled', text: 'Canceled before dispatch' }
          : {
              state: 'rejected',
              text: cause ? `Runtime did not dispatch the task. Cause: ${cause}` : 'Runtime did not dispatch the task',
              reason: 'HOST_NOT_STARTED',
            },
        sink,
      )
      writeDiagnostic(host.store, { taskId: row.id, executionId: attempt.id, error: cause, at: now() })
    }
  }

  /** Recovered process batches use the same sink and quota as live execution. */
  appendProcess(row: TaskRow, turn: number, batch: ReconcileTranscriptBatch): boolean {
    let sink: TranscriptSink | undefined
    try {
      sink = this.#sink(row, turn, true)
      return this.#writeProcess(sink, batch)
    } catch {
      return false
    } finally {
      sink?.dispose()
    }
  }

  #writeProcess(sink: TranscriptSink, batch: ReconcileTranscriptBatch): boolean {
    if (!Array.isArray(batch.events) || batch.events.length > 1024) return false
    const before = sink.count
    for (const event of batch.events) if (object(event)) sink.driver({ ...event, turn: sink.turn })
    sink.flushAll()
    return sink.quotaNoted || sink.count - before === batch.events.length
  }

  /** Normal and recovered results commit through the same guarded transaction. */
  settle(
    expected: Loose,
    result: Loose,
    liveSink?: TranscriptSink,
    receipt?: DispatchReceipt,
    evidence?: string,
    transcript?: ReconcileTranscriptBatch,
  ): boolean {
    const host = this.#host
    const row = host.store.task(expected.taskId) as TaskRow | undefined
    if (!row || terminal(row.state)) return false
    const current = expected.reconcilable ? currentDispatch(host.store, expected as DispatchAttempt) : undefined
    if (expected.reconcilable && !current) return false
    const attempt = current?.attempt ?? expected
    if (current && result?.state === 'canceled' && !attempt.cancelIntent) result = { ...result, state: 'failed', reason: 'INTERRUPTED' }
    const binding = host.store.get('bindings', attempt.bindingId) as Loose
    const sink = liveSink ?? this.#sink(row, attempt.epoch, Boolean(current))
    const observation = current ? { executionObservation: undefined } : {}
    let addFallback = false
    try {
      const driver = host.drivers.get(row.agent)
      if (result?.state === 'input-required') requireCapability(driver, 'input')
      host.store.tx(() => {
        if (receipt && current) saveDispatchReceipt(host.store, current, receipt)
        if (result?.cleanupErrors?.length) {
          attempt.cleanupErrors = result.cleanupErrors.map((error: unknown) => host.safe(error))
          for (const error of attempt.cleanupErrors) writeDiagnostic(host.store, { taskId: row.id, executionId: attempt.id, kind: 'cleanup', error, at: now() })
        }
        const control = host.store.get('controls', attempt.id) as Loose | undefined
        if (control && result?.state === 'completed' && !current?.attempt.cancelIntent) {
          host.store.put('input-holds', row.id, { kind: 'peer' })
          host.mark(row.id, S.INPUT_REQUIRED, control.question, { ...observation, mesh: { ...row.value.metadata?.mesh, questions: control.questions } })
        } else if (result?.state === 'input-required') {
          host.store.put('input-holds', row.id, { kind: 'peer' })
          host.mark(row.id, S.INPUT_REQUIRED, result.text || 'Additional input required', observation)
        } else if (result?.state === 'canceled') host.mark(row.id, S.CANCELED, result.text || 'Runtime canceled', observation)
        else if (current && result?.state === 'rejected')
          host.mark(row.id, S.REJECTED, result.text, {
            ...observation,
            failureCode: result.reason ?? 'HOST_NOT_STARTED',
          })
        else if (result?.state === 'failed') {
          const currentBinding = (host.store.get('bindings', binding.id) as Loose) ?? binding
          const { message: failMessage, hostError: cleanHostError } = assembleFailureMessage({
            agent: row.agent,
            hostError: typeof result.hostError === 'string' ? result.hostError : undefined,
            runtimeSessionId:
              !driver?.privateRuntimeReferences && typeof currentBinding.runtimeSessionId === 'string' ? currentBinding.runtimeSessionId : undefined,
            text: result.text || '',
            safe: host.safe,
          })
          host.mark(row.id, S.FAILED, failMessage, {
            ...observation,
            failureCode: result.reason ?? 'HOST_ERROR',
            ...(cleanHostError !== undefined ? { hostError: cleanHostError } : {}),
          })
        } else {
          ensure(result?.state === 'completed', 'Runtime returned no explicit successful outcome', -32006)
          if (result.text) {
            const current = (host.store.task(row.id) as TaskRow).value
            const artifact = { artifactId: uid(), name: 'reply', parts: [{ text: result.text }] }
            current.artifacts.push(artifact)
            current.history.push(message(result.text, row.context, row.id))
            host.store.saveTask(current)
            host.publish(row.id, { artifactUpdate: { taskId: row.id, contextId: row.context, artifact, append: false, lastChunk: true } })
            // 没有标准正文时补引擎 fallback；final id 选择统一由 sink 在 turn/end 完成。
            addFallback = !sink.sawFinal
          }
          host.mark(row.id, S.COMPLETED, 'Completed', observation)
        }
        attempt.phase = 'stopped'
        attempt.finished = Date.now()
        host.store.put('attempts', attempt.id, attempt)
        host.store.del('controls', attempt.id)
        if (current) {
          releaseDispatch(host.store, current.binding)
          writeDiagnostic(host.store, {
            taskId: row.id,
            executionId: attempt.id,
            bindingId: binding.id,
            kind: 'dispatch-settled',
            state: (host.store.task(row.id) as TaskRow).state,
            at: now(),
            ...(evidence === undefined ? {} : { basis: host.safe(evidence).slice(0, 300) }),
          })
        }
      })
      // Transcript writes are independently failure-isolated.
      if (!liveSink && current && !attempt.operation) sink.system({ type: 'turn/start', turn: attempt.epoch })
      if (transcript) this.#writeProcess(sink, transcript)
      const authoritative = result?.transcriptFinal !== undefined
      const fallbackId = `mesh:final:${attempt.epoch}`
      let final: string[] | undefined
      if (authoritative) {
        const id = result.transcriptFinal.id ?? fallbackId
        final = result.state === 'completed' && result.text && sink.finalReply(id, result.text) ? [id] : []
      } else if (addFallback) {
        sink.driver(finalReplyEvent(fallbackId, result.text))
      }
      sink.system({ type: 'turn/end', turn: attempt.epoch, data: { reason: (host.store.task(row.id) as TaskRow).state } }, final)
      return true
    } finally {
      if (!liveSink) sink.dispose()
    }
  }
}
