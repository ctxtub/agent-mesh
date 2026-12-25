import { setTimeout as delay } from 'node:timers/promises'
import type { AgentConfig, DriverContext, DriverJob, DriverResult } from '@agent-mesh/adapter-kit'
import type {
  DispatchReceipt,
  DriverCapabilities,
  DriverSteerRequest,
  DriverSteerResult,
  ReconcileObservation,
  ReconcileRequest,
} from '@agent-mesh/contracts/driver'
import { uid } from '@agent-mesh/kernel/crypto'
import { MeshError, object } from '@agent-mesh/kernel/errors'
import { ActivityCollector } from './activity.ts'
import { credentialSummary, readCredential, retirePrevious, rotationLock } from './auth.ts'
import { activeGeneration, newHealth, probeEnvironment, recordFailure, type Target } from './health.ts'
import { type T3McpClient as Client, type RuntimeMode, runtimeModes, T3_ORIGIN, T3Error, T3McpClient } from './mcp-client.ts'
import { effortKey, models } from './models.ts'
import { interrupt, observeRun, reconcileRun } from './reconcile.ts'
import { incomplete, type RunReceipt, readThread, resultFor, runtimeId, threadMatches } from './result.ts'

const MAX_WAIT_TRANSPORT_RETRIES = 2

const describe = (): DriverCapabilities => ({
  apiVersion: 'mesh.driver/2',
  kind: 't3',
  inputModes: ['text/plain'],
  outputModes: ['text/plain'],
  resume: true,
  input: true,
  steer: true,
  cancel: true,
  models: true,
  modelSelection: true,
  effortSelection: true,
  transcript: true,
})

type RunningWait = { receipt: RunReceipt; steering?: Promise<DriverSteerResult> }

export class T3Driver {
  online = false
  readonly privateRuntimeReferences = true
  readonly #target: Target
  readonly #stateDir: string
  readonly #controller = new AbortController()
  #generation?: string
  readonly #running = new Map<string, RunningWait>()
  // 不按“唯一在跑的任务”猜测调用身份。每轮只能使用自己的回调，结束立即失效。
  readonly #inputTurns = new Map<string, DriverJob>()
  requestInput({ turn, ...args }: Record<string, unknown>) {
    const job = typeof turn === 'string' ? this.#inputTurns.get(turn) : undefined
    if (!job || job.signal.aborted) throw new MeshError(-32004, 'Missing or expired T3 turn')
    return job.call('task.request_input', args)
  }
  #ctx?: DriverContext
  #diagnostic?: string

  constructor(
    private readonly agent: AgentConfig,
    private readonly origin = T3_ORIGIN,
    private readonly waitRetryDelayMs = 1000,
  ) {
    this.#target = agent as Target
    this.#stateDir = agent.stateDir
  }

  describe = describe
  bind(ctx: DriverContext) {
    this.#ctx = ctx
  }
  models() {
    return models(this.agent)
  }

  async health(signal: AbortSignal) {
    signal = AbortSignal.any([signal, this.#controller.signal])
    const health = newHealth([this.#target])
    let basis: string | undefined
    let generation: string | undefined
    try {
      const credential = readCredential(this.#stateDir)
      if (!credential) throw new T3Error('credential', 'T3 authorization missing')
      rotationLock(this.#stateDir).close()
      const mode = await probeEnvironment(credential, [this.#target], health, signal, activeGeneration(this.#stateDir, credential.generation), this.origin)
      if (mode !== credential.mode) throw new T3Error('credential', 'T3 authorization mode changed')
      if (health.instances[this.#target.t3InstanceId] !== 'ok') throw new T3Error('instance', health.instances[this.#target.t3InstanceId])
      if (credential.retired) {
        try {
          await retirePrevious(this.#stateDir, this.origin, credential.generation, signal)
        } catch {
          this.#ctx?.diagnose?.(new Error('Previous host authorization retirement will be retried'))
        }
      }
      signal.throwIfAborted()
      if (!activeGeneration(this.#stateDir, credential.generation)()) throw new T3Error('credential', 'T3 authorization generation changed')
      rotationLock(this.#stateDir).close()
      generation = credential.generation
      basis = credentialSummary(credential).warning
    } catch (error) {
      recordFailure(health, error)
      basis = error instanceof T3Error ? error.message : 'Host health check failed'
    }
    const woke = generation !== undefined && (!this.online || this.#generation !== generation)
    this.online = generation !== undefined
    if (generation !== undefined) this.#generation = generation
    if (basis && basis !== this.#diagnostic) this.#ctx?.diagnose?.(new Error(basis))
    this.#diagnostic = basis
    if (woke) this.#ctx?.reconcile?.()
    return {
      online: this.online,
      status: this.online ? 'ready' : 'offline',
      ...(basis ? { basis: this.online ? 'host-authorization-expiring' : 'host-unavailable' } : {}),
    }
  }

  async #resumeModel(client: Client, job: DriverJob, threadId: string, signal: AbortSignal) {
    const { thread } = await readThread(client, threadId, signal, { view: 'messages', limit: 1, runLimit: 1 })
    if (thread.archived !== false || !threadMatches(thread, this.#target) || !runtimeId(thread.model) || (job.model && thread.model !== job.model.id))
      throw new Error('Host thread no longer matches the binding. Restore its settings or use a new context.')
    // The read contract does not expose authoritative thread options.
    // 回答同一任务的问题时继承原线程设置，没有发起新的档位选择。
    if (job.model?.effort !== undefined && !job.binding.inputContinuation)
      throw new Error('Host thread reasoning level cannot be verified. Omit the level to continue or use a new context.')
    const mode = thread.runtimeMode as RuntimeMode
    return { id: thread.model, mode: runtimeModes.includes(mode) ? mode : undefined }
  }

  async steer(req: DriverSteerRequest): Promise<DriverSteerResult> {
    const running = this.#running.get(req.executionId)
    const operation = this.#sendSteer(req).then((result) => {
      if (running && result.receipt?.runtimeTurnId) running.receipt = { ...result.receipt, runtimeTurnId: result.receipt.runtimeTurnId }
      return result
    })
    if (running) running.steering = operation
    try {
      return await operation
    } finally {
      if (running?.steering === operation) delete running.steering
    }
  }

  async #sendSteer(req: DriverSteerRequest): Promise<DriverSteerResult> {
    const signal = AbortSignal.any([req.signal, this.#controller.signal])
    let client: Client | undefined
    try {
      const credential = readCredential(this.#stateDir)
      if (!credential || credential.generation !== this.#generation) throw new T3Error('credential', 'T3 authorization unavailable')
      client = new T3McpClient(this.origin, credential, { isCurrent: activeGeneration(this.#stateDir, credential.generation) })
      const reply = await client.call(
        't3_thread_send',
        {
          threadId: req.receipt.runtimeSessionId,
          mode: 'steer',
          message: req.text,
          clientRequestId: req.requestKey,
        },
        signal,
      )
      if (
        !object(reply) ||
        reply.threadId !== req.receipt.runtimeSessionId ||
        !runtimeId(reply.runId) ||
        (reply.delivery !== 'steered' && reply.delivery !== 'restarted')
      )
        throw new MeshError(-32004, 'T3 did not return a supported running input acknowledgement', 'UNSUPPORTED')
      return {
        delivery: reply.delivery,
        ...(reply.runId !== req.receipt.runtimeTurnId
          ? {
              receipt: {
                ...req.receipt,
                runtimeTurnId: reply.runId,
                reference: {
                  ...req.receipt.reference,
                  ...(runtimeId(reply.messageId) ? { messageId: reply.messageId } : {}),
                },
              },
            }
          : {}),
      }
    } catch (error) {
      if (!(error instanceof T3Error)) throw error
      if (!signal.aborted && (error.kind === 'credential' || error.kind === 'transport')) {
        this.online = false
        this.#ctx?.diagnose?.(error)
      }
      throw new MeshError(-32004, error.message, error.kind === 'business' || error.kind === 'tools' ? 'UNSUPPORTED' : undefined)
    } finally {
      await client?.close()
    }
  }

  async run(job: DriverJob): Promise<DriverResult> {
    const signal = AbortSignal.any([job.signal, this.#controller.signal])
    const credential = readCredential(this.#stateDir)
    if (!this.online || !credential || credential.generation !== this.#generation)
      throw new Error('Host dispatch unavailable. Ask the execution node administrator to check authorization.')
    const isCurrent = activeGeneration(this.#stateDir, credential.generation)
    const client = new T3McpClient(this.origin, credential, { isCurrent })
    const turn = uid()
    try {
      await client.discover(signal)
      const threadId = job.binding.runtimeSessionId
      const catalog = !threadId || job.model ? await this.models() : undefined
      const selected = job.model ? catalog?.models.find((row) => row.id === job.model?.id) : catalog?.models.find((row) => row.default)
      const effortOption = effortKey(this.agent)
      if (job.model && !selected) throw new Error('Requested model is absent from the host instance catalog.')
      if (job.model?.effort && (!effortOption || !selected?.efforts?.some((row) => row.id === job.model?.effort)))
        throw new Error('Requested reasoning level is absent from the selected model in the host catalog.')
      const resumed = threadId ? await this.#resumeModel(client, job, threadId, signal) : undefined
      const model = resumed ?? selected
      if (!model) throw new Error('Host instance has no default model. Refresh the host model catalog or select a model.')
      job.checkpoint({
        model: { id: model.id, ...(job.model?.effort ? { effort: job.model.effort } : {}) },
        effort: { requested: job.model?.effort ?? null, reported: null },
      })

      const lock = rotationLock(this.#stateDir)
      let clientRequestId: string
      try {
        signal.throwIfAborted()
        if (!isCurrent()) throw new Error('Host authorization changed. Retry after the node verifies the new grant.')
        clientRequestId = job.prepareDispatch!({ kind: threadId ? 'resume' : 'start', credentialGeneration: credential.generation }).requestKey
      } finally {
        lock.close()
      }
      this.#inputTurns.set(turn, job)
      const message =
        typeof job.call !== 'function' ? job.text : `${job.text}\n\n[Mesh 本轮如需提问，调用 agent_mesh_request_input 时传 turn="${turn}"，调用后结束本轮。]`
      const reply = threadId
        ? await client.call(
            't3_thread_send',
            {
              threadId,
              mode: 'queue',
              message,
              clientRequestId,
            },
            signal,
          )
        : await client.call(
            't3_thread_launch',
            {
              title: `Mesh task ${job.taskId}`,
              generateTitle: false,
              projectId: this.#target.t3ProjectId,
              workspaceStrategy: { type: 'root' },
              runtimeMode: this.#target.runtimeMode,
              modelSelection: {
                instanceId: this.#target.t3InstanceId,
                model: model.id,
                ...(effortOption && job.model?.effort ? { options: { [effortOption]: job.model.effort } } : {}),
              },
              message,
              clientRequestId,
            },
            signal,
          )
      if (!object(reply) || !runtimeId(reply.threadId) || (threadId ? reply.threadId !== threadId : reply.projectId !== this.#target.t3ProjectId)) incomplete()
      const link =
        typeof reply.link === 'string' && reply.link.length <= 2048 ? /t3-thread:\/\/v2\/[\w-]+\/[\w:-]+(?=[)\s]|$)/.exec(reply.link)?.[0] : undefined
      const safeLink = link?.endsWith(`/${reply.threadId}`) && ![credential.token, credential.retired?.token].some((token) => token && link.includes(token))
      const receipt: DispatchReceipt = {
        runtimeSessionId: reply.threadId,
        ...(runtimeId(reply.runId) ? { runtimeTurnId: reply.runId } : {}),
        reference: {
          ...(runtimeId(reply.messageId) ? { messageId: reply.messageId } : {}),
          ...(safeLink ? { link: link! } : {}),
          model: model.id,
          mode: resumed?.mode ?? this.#target.runtimeMode,
          project: this.#target.t3ProjectId,
          instance: this.#target.t3InstanceId,
        },
      }
      job.acceptDispatch!(receipt)
      if (!receipt.runtimeTurnId) incomplete()
      const running = { receipt: { ...receipt, runtimeTurnId: receipt.runtimeTurnId } }
      this.#running.set(job.executionId, running)
      return await this.#wait(client, running, job, signal, Boolean(threadId), [credential.token, credential.retired?.token ?? ''])
    } catch (error) {
      if (error instanceof T3Error) {
        this.online = false
        this.#ctx?.diagnose?.(error)
        throw new Error('Host operation could not be verified. Check the execution node diagnostics.')
      }
      throw error
    } finally {
      this.#inputTurns.delete(turn)
      this.#running.delete(job.executionId)
      await client.close()
    }
  }

  async #wait(client: Client, running: RunningWait, job: DriverJob, local: AbortSignal, resume: boolean, secrets: string[]) {
    let receipt = running.receipt
    let signal = local
    let canceled = false
    let waiting = false
    let activity = new ActivityCollector(job.executionId, receipt)
    let interruptedRun: string | undefined
    let transportRetries = 0
    for (;;) {
      if (running.receipt !== receipt) {
        receipt = running.receipt
        activity = new ActivityCollector(job.executionId, receipt)
        waiting = false
      }
      try {
        signal.throwIfAborted()
        const started = performance.now()
        const observed = await observeRun(client, receipt, this.#target, signal, canceled ? 1 : 4000)
        await running.steering?.catch(() => {})
        if (running.receipt !== receipt) continue
        const { status } = observed
        if (observed.receipt !== receipt) {
          receipt = running.receipt = observed.receipt
          job.acceptDispatch!(receipt)
          activity = new ActivityCollector(job.executionId, receipt)
          waiting = false
        }
        if (canceled && observed.interruptible && interruptedRun !== receipt.runtimeTurnId) {
          interruptedRun = receipt.runtimeTurnId
          await interrupt(client, receipt, signal)
          continue
        }
        let finalItem: string | undefined
        const result = observed.settled
          ? await resultFor(client, receipt, status, canceled, signal, secrets, this.agent.host === 'antigravity', this.#ctx?.diagnose, (id) => {
              finalItem = id
            })
          : undefined
        await activity.collect(client, this.#target, status, signal, secrets, (row) => job.transcript?.(row), {
          finalItem,
          resume,
          diagnose: this.#ctx?.diagnose,
        })
        await running.steering?.catch(() => {})
        if (running.receipt !== receipt) continue
        transportRetries = 0
        if (result)
          return {
            ...result,
            hostFinal: true,
            ...(result.state === 'completed' ? { transcriptFinal: { id: finalItem ? activity.id(finalItem) : undefined } } : {}),
          }
        if (activity.waiting && !waiting) job.progress('Host is waiting for input or approval. Open the host to respond.')
        waiting = activity.waiting
        const rest = Math.ceil((canceled ? 1000 : 4000) - (performance.now() - started))
        if (rest > 0) await delay(rest, undefined, { signal })
      } catch (error) {
        await running.steering?.catch(() => {})
        if (!signal.aborted && running.receipt !== receipt) continue
        if (!signal.aborted && error instanceof T3Error && error.kind === 'transport' && transportRetries < MAX_WAIT_TRANSPORT_RETRIES) {
          transportRetries++
          this.#ctx?.diagnose?.(error)
          try {
            await delay(this.waitRetryDelayMs, undefined, { signal })
            continue
          } catch (aborted) {
            error = aborted
          }
        }
        if (!canceled && job.signal.aborted && job.signal.reason === 'cancel' && !this.#controller.signal.aborted) {
          canceled = true
          signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(8000)])
          continue
        }
        throw error
      }
    }
  }

  async reconcile(request: ReconcileRequest): Promise<ReconcileObservation> {
    const signal = AbortSignal.any([request.signal, this.#controller.signal])
    try {
      const credential = readCredential(this.#stateDir)
      if (!credential) return { state: 'unknown', reason: 'Host authorization unavailable' }
      const secrets = [credential.token, credential.retired?.token ?? '']
      const candidates = [credential, ...(credential.retired?.generation === request.operation.credentialGeneration ? [credential.retired] : [])]
      for (const grant of candidates) {
        const client = new T3McpClient(this.origin, grant, {
          isCurrent: () => {
            const current = readCredential(this.#stateDir)
            return current?.generation === grant.generation || current?.retired?.generation === grant.generation
          },
        })
        try {
          const observation = await reconcileRun(client, { ...request, signal }, this.#target, secrets, this.agent.host === 'antigravity', this.#ctx?.diagnose)
          if (observation.state !== 'unknown') return observation
        } catch (error) {
          if (!signal.aborted && error instanceof T3Error) this.#ctx?.diagnose?.(error)
        } finally {
          await client.close()
        }
        if (signal.aborted) break
      }
    } catch (error) {
      if (error instanceof T3Error) this.#ctx?.diagnose?.(error)
    }
    return { state: 'unknown', reason: 'Host could not verify the execution outcome' }
  }

  async close() {
    this.online = false
    this.#controller.abort('shutdown')
  }
}
