/**
 * 发给其他 Agent（含本机）的任务：目标解析、派发与续作、状态同步、查询、取消和启动修复。
 * - 终态不可变，时间戳回退和内容相同的快照丢弃；活动时间只在有新信息时推进。
 * - 派发结果不明（传输失败、对端内部错误）记 uncertain，不重发。
 * - envelope() 是对端和宿主消费的线上格式，字段与顺序不能改。
 */
import { localSource } from '@agent-mesh/contracts/source'
import type { NodeInfo } from '@agent-mesh/host/node'
import { modelSelection, S, terminal, validateMessage } from '@agent-mesh/kernel/a2a'
import { digest, sleep, uid } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { delegationEnvelope } from './envelope.ts'
import { Inbox } from './inbox.ts'
import { JudgementRefresh } from './judgement-refresh.ts'
import { assertObservation, isTransientObservationError, phase } from './observation.ts'
import { ownsRecord } from './scope-owner.ts'

type Loose = Record<string, any>

const operationIndexKey = (scopeId: unknown, operationKey: string): string => digest([scopeId, operationKey])

export interface DelegationPorts {
  config: Loose
  node: NodeInfo
  store: Store
  safe: (message: unknown) => string
  diagnose?: (error: unknown) => void
  /** 本机能接单的 Agent。 */
  drivers?: { has(id: string): boolean }
  /** 其他节点上可接单的 Agent 引用。 */
  remoteTargets?: () => string[]
  peer?: { rpc(key: string, method: string, params: Loose, signal?: AbortSignal): Promise<unknown> }
  localRpc?: (agent: string, owner: string, method: string, params: Loose, signal?: AbortSignal, source?: Loose) => Promise<unknown>
  inbox?: Inbox
  /** 委派进入终态；可能在事务内同步调用。 */
  onFinished?: (record: Loose) => void
}

export class Delegations {
  #recordCooldown?: (ref: string, reason: string) => void
  #onFinished: (record: Loose) => void
  #config: Loose
  #node: NodeInfo
  #remoteTargets: () => string[]
  #store: Store
  #safe: (message: unknown) => string
  #diagnose: (error: unknown) => void
  #drivers?: { has(id: string): boolean }
  #peer: DelegationPorts['peer']
  #localRpc: DelegationPorts['localRpc']
  /** 自动选择执行者；为 null 时 to:auto 报未配置。 */
  scheduler: Loose | null = null
  #inbox: Inbox
  #judgements: JudgementRefresh
  watchers: Map<string, boolean>
  stopped: boolean
  stop: AbortController
  operations: Set<Promise<unknown>>
  cancellations: Map<string, Promise<unknown>>
  observations: Map<string, Promise<unknown>>
  observationSources: Map<string, string>
  constructor(ports: DelegationPorts) {
    this.#onFinished = ports.onFinished ?? (() => {})
    this.#config = ports.config
    this.#node = ports.node
    this.#remoteTargets = ports.remoteTargets ?? (() => [])
    this.#store = ports.store
    this.#safe = ports.safe
    this.#diagnose = ports.diagnose ?? (() => {})
    this.#drivers = ports.drivers
    this.#peer = ports.peer
    this.#localRpc = ports.localRpc
    this.#inbox = ports.inbox ?? new Inbox(ports.store)
    this.watchers = new Map()
    this.stopped = false
    this.stop = new AbortController()
    this.operations = new Set()
    this.cancellations = new Map()
    this.observations = new Map()
    this.observationSources = new Map()
    this.#judgements = new JudgementRefresh({
      read: (id) => this.#store.get('delegations', id) as Loose | undefined,
      save: (id, record) => this.#store.put('delegations', id, record),
      task: async (record) => (await this.rpc(record, 'GetTask', { id: record.remoteTaskId })) as Loose | null,
      queue: (id, work) => this.queueObservation(id, work),
      diagnose: this.#diagnose,
    })
  }
  /** 登记 to:auto 用的调度器。 */
  setAutoDispatch(scheduler: Loose | null) {
    this.scheduler = scheduler
  }
  /** 登记派发被限流时的冷却记录。 */
  setCooldowns(record: (ref: string, reason: string) => void) {
    this.#recordCooldown = record
  }
  availableTargets(_scope?: Loose) {
    return [
      ...Object.keys(this.#config.agents ?? {})
        .filter((id) => this.#drivers?.has(id) !== false)
        .map((id) => this.#node.ref(id)),
      ...this.#remoteTargets(),
    ]
  }
  resolve(label: string) {
    str(label, 'target', 128)
    const [node, agent, extra] = label.split('/')
    ensure(node && agent && !extra, 'Use node/agent')
    if (this.#node.isLocal(node)) {
      ensure(this.#config.agents[agent] && this.#drivers?.has(agent) !== false, 'Unknown local receiving agent')
      return { nodeId: this.#node.nodeId, agentId: agent }
    }
    const found = this.#node.peer(node)
    ensure(found?.[1].baseUrl, 'Target node is not configured', -32004)
    return { nodeId: found![0], agentId: agent }
  }
  route(target: Loose): Loose {
    if (target.nodeId === this.#node.nodeId) return { local: true, agent: target.agentId }
    const config = this.#config.peers[target.nodeId]
    ensure(config?.baseUrl, 'Target node is not configured', -32004)
    return { local: false, key: `${target.nodeId}/${target.agentId}`, config }
  }
  owner(record: Loose) {
    return `local:${record.scope}`
  }
  async rpc(record: Loose, method: string, params: Loose, signal?: AbortSignal) {
    const route = this.route(record.target)
    const combined = AbortSignal.any([this.stop.signal, ...(signal ? [signal] : [])])
    return route.local
      ? this.#localRpc!(route.agent, this.owner(record), method, params, combined, record.source)
      : this.#peer!.rpc(route.key, method, params, combined)
  }
  owned(scope: Loose, ref: string) {
    str(ref, 'task/delegation reference', 128)
    const id = ref.replace(/^(task|delegation):/, '')
    const r = this.#store.get('delegations', id) as Loose
    if (!r || !ownsRecord(scope, r)) {
      throw new MeshError(-32001, 'Delegation not found', 'DELEGATION_NOT_FOUND', {
        hint: 'Delegations belong to the identity that sent them (node, connector and agent). Check yours with "agent-mesh whoami"; use --host-file for another host connection, or --admin-file to look as operator.',
      })
    }
    return r
  }
  envelope(r: Loose) {
    return delegationEnvelope(r)
  }
  /** 供本节点其他插件按引用读记录，不核对归属；store 可以是其他节点的副本。 */
  record(ref: string, store: Pick<Store, 'get'> = this.#store): Loose | undefined {
    return store.get('delegations', ref.replace(/^(task|delegation):/, '')) as Loose | undefined
  }
  /** 某个时刻之后发出的全部委派。 */
  since(created: number): Loose[] {
    return (this.#store.all('delegations') as Loose[]).filter((r) => r.created >= created)
  }
  /** 只读查询操作索引：不发送、不改记录、不触发调度。 */
  findOperation(scope: Loose, operationKey: string) {
    str(operationKey, 'operationKey', 256)
    const entry = this.#store.get('delegation-operations', operationIndexKey(scope.id, operationKey)) as Loose | undefined
    if (!entry) return { status: 'absent' as const }
    const record = entry.delegationId ? (this.#store.get('delegations', entry.delegationId) as Loose | undefined) : undefined
    if (!record) return { status: 'missing' as const }
    return { status: 'found' as const, envelope: this.envelope(record) }
  }
  /** 同一操作键已有记录时返回记录；参数变化抛冲突，索引在而记录缺失抛待核对错误。 */
  #existingOperation(scopeId: unknown, operationKey: string, snapshot: string): Loose | null {
    const entry = this.#store.get('delegation-operations', operationIndexKey(scopeId, operationKey)) as Loose | undefined
    if (!entry) return null
    const record = entry.delegationId ? (this.#store.get('delegations', entry.delegationId) as Loose | undefined) : undefined
    if (!record) {
      throw new MeshError(
        -32004,
        'Operation pending verification: operation index exists but the delegation record is missing; do not resubmit（待核对，请勿重复提交）',
        'OPERATION_PENDING_VERIFICATION',
      )
    }
    if (entry.snapshot !== snapshot) {
      throw new MeshError(
        -32004,
        'Operation parameters conflict: the same operation key was used with different parameters（同一操作参数不一致）',
        'OPERATION_KEY_CONFLICT',
      )
    }
    return record
  }
  async send(scope: Loose, args: Loose, context?: { operationKey?: string }) {
    // 写库前先校验，越界不能留下一条派发中的记录。
    integer(args.waitMs, 1000, 0, 600000)
    str(args.text, 'text')
    str(args.to, 'to', 128)
    const auto = args.to === 'auto' || args.to.startsWith('auto:')
    ensure(args.dryRun === undefined || typeof args.dryRun === 'boolean', 'dryRun must be a boolean')
    if (args.decision !== undefined) str(args.decision, 'decision', 128)
    // dryRun:false 等同未传；只有 true 才是预演。
    const dryRun = args.dryRun === true
    ensure(!(dryRun && args.decision !== undefined), 'dryRun and decision cannot be used together')
    ensure(!dryRun || auto, 'dryRun only applies to to:auto')
    ensure(args.decision === undefined || auto, 'decision only applies to to:auto')
    // 内部关联键只接受进程内第三参数；args 里的 operationKey 不参与，预演也不读写索引。
    const operationKey = dryRun ? undefined : context?.operationKey
    if (operationKey !== undefined) str(operationKey, 'operationKey', 256)
    // 进入 auto 调度前固化原始参数，避免后续改写 args.to/args.model 污染比较。
    const snapshot =
      operationKey === undefined
        ? undefined
        : digest({
            to: args.to,
            model: args.model,
            text: args.text,
            conversation: args.conversation ?? undefined,
          })
    if (operationKey !== undefined) {
      const existing = this.#existingOperation(scope.id, operationKey, snapshot!)
      if (existing) return this.envelope(existing)
    }
    let schedulerDecision: Loose | null = null
    if (auto) {
      const scheduler = this.scheduler
      if (!scheduler) throw new MeshError(-32004, 'Auto scheduler is not configured')
      // 候选与 availableTargets 一致，但不含调用方自己。
      const self = scope.agentId ? this.#node.ref(scope.agentId) : null
      let candidates = this.availableTargets(scope).filter((t) => t !== self)
      const prefix = args.to.startsWith('auto:') ? args.to.slice('auto:'.length) : null
      if (prefix !== null && args.decision === undefined) {
        // auto:xxx 的 xxx 作为候选过滤：对可用目标做全等或前缀匹配，没有匹配的候选直接报错。
        candidates = candidates.filter((t) => t === prefix || t.startsWith(prefix))
        ensure(candidates.length > 0, 'No candidate targets match the auto: prefix filter', -32004)
      }
      // 调用方给了 model 的以调用方为准，只选 Agent；Jev 失败整体抛错，不创建委派记录（决策记录由调度器写）。
      const origin = { node: this.#node.name, agent: scope.agentId ?? null }
      const decision =
        args.decision !== undefined
          ? scheduler.reuseDecision(args.decision, origin, modelSelection(args.model))
          : await scheduler.dispatch(args, candidates, {
              origin,
              dryRun,
              prefix,
              skipModel: modelSelection(args.model) !== undefined,
            })
      if (dryRun) return { dryRun: true, decisionRef: decision.id, schedulerDecision: decision }
      args.to = decision.target
      if (decision.model && !args.model)
        args.model = {
          id: decision.model,
          ...(decision.provider ? { provider: decision.provider } : {}),
          ...(decision.effort ? { effort: decision.effort } : {}),
        }
      schedulerDecision = {
        id: decision.id,
        node: decision.node,
        agent: decision.agent,
        model: decision.model,
        ...(decision.effort !== undefined ? { effort: decision.effort } : {}),
        difficulty: decision.difficulty,
        reason: decision.reason,
      }
    }
    // 最后一次 await 之后、未结束会话检查之前：只有新操作才继续校验和写库，本段无 await。
    if (operationKey !== undefined) {
      const existing = this.#existingOperation(scope.id, operationKey, snapshot!)
      if (existing) return this.envelope(existing)
    }
    const model = modelSelection(args.model)
    const target = this.resolve(args.to),
      conversation = args.conversation ?? uid()
    str(conversation, 'conversation', 256)
    const contextKey = digest([scope.id, target, conversation]),
      mapping = (this.#store.get('contexts', contextKey) ?? {}) as Loose
    const open = (this.#store.inPhase('delegations', ['dispatching', 'watching', 'input-paused', 'auth-paused']) as Loose[]).find(
      (d) => d.contextKey === contextKey,
    )
    ensure(!open, 'Conversation has unresolved work; use its task reference', -32004)
    const parent = scope.parentTaskId ? (this.#store.task(scope.parentTaskId) as Loose | undefined) : null
    const depth = parent ? ((this.#store.get('task-depth', parent.id) as Loose | undefined)?.depth ?? 0) + 1 : 0
    // Lineage is diagnostic. Task budgets and delegation strategy belong to the host.
    const now = Date.now()
    const record = {
      id: uid(),
      scope: scope.id,
      sourceAgent: scope.agentId ?? null,
      source: localSource(this.#config as any, scope.agentId, scope),
      target,
      label: args.to,
      conversation,
      contextKey,
      model,
      parentTaskId: parent?.id ?? null,
      depth,
      phase: 'dispatching',
      messageId: uid(),
      notify: false,
      deliveryMode: scope.deliveryMode ?? 'manual-inbox',
      created: now,
      lastActivityAt: now,
      lastActivityKind: 'dispatched',
      remoteContextId: mapping.remoteContextId,
      schedulerDecision,
    }
    if (operationKey !== undefined) {
      const indexKey = operationIndexKey(scope.id, operationKey)
      this.#store.tx(() => {
        this.#store.put('delegation-operations', indexKey, { delegationId: record.id, snapshot, created: now })
        this.#store.put('delegations', record.id, record)
      })
    } else this.#store.put('delegations', record.id, record)
    if (schedulerDecision) this.scheduler?.linkDelegation?.(schedulerDecision.id, record.id)
    return this.trackedDispatch(record, args.text, args.waitMs)
  }
  async input(scope: Loose, args: Loose) {
    const r = this.owned(scope, args.ref)
    str(args.text, 'text')
    integer(args.waitMs, 1000, 0, 600000)
    if (r.phase === 'watching') return this.#track(this.#steer(r, args.text, args.waitMs))
    ensure(r.phase !== 'dispatching' || r.remoteTaskId, 'Host has not acknowledged this task yet; retry once accepted', -32004)
    ensure(r.phase === 'input-paused', 'Task is not accepting input; send a new task in the same conversation if it has ended', -32004)
    // Retire the previous clarification receipt but preserve the audit trail.
    this.#inbox.supersedeUnread(r.id)
    r.phase = 'dispatching'
    r.messageId = uid()
    r.notify = false
    r.lastActivityAt = Date.now()
    r.lastActivityKind = 'input'
    delete r.error
    this.#store.put('delegations', r.id, r)
    return this.trackedDispatch(r, args.text, args.waitMs, true)
  }
  async #steer(record: Loose, text: string, waitMs = 1000) {
    ensure(record.remoteTaskId, 'Host has not acknowledged this task yet; retry once accepted', -32004)
    const deadline = Date.now() + waitMs
    const message = this.#dispatchMessage(record, text, { messageId: uid(), taskId: record.remoteTaskId })
    const response = (await this.rpc(record, 'SendMessage', { message, configuration: { returnImmediately: true } })) as Loose
    this.update(record.id, { task: response.task }, { steer: true })
    return this.#waitForDispatch(record.id, deadline)
  }
  #track<T>(operation: Promise<T>) {
    this.operations.add(operation)
    return operation.finally(() => this.operations.delete(operation))
  }
  async trackedDispatch(record: Loose, text: string, waitMs = 1000, continuation = false) {
    const p = this.#track(this.dispatch(record, text, waitMs, continuation))
    // A native SendMessage may ignore returnImmediately. Bound the caller's
    // wait without aborting accepted work or losing its eventual receipt.
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        p,
        new Promise((resolve) => {
          timer = setTimeout(
            () => {
              const current = this.#store.get('delegations', record.id) as Loose
              current.notify = true
              this.#store.put('delegations', record.id, current)
              resolve(this.envelope(current))
            },
            Math.max(1000, waitMs),
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  async dispatch(record: Loose, text: string, waitMs = 1000, continuation = false) {
    const deadline = Date.now() + waitMs
    const msg = this.#dispatchMessage(record, text, {
      messageId: record.messageId,
      model: record.model,
      taskId: continuation ? record.remoteTaskId : undefined,
    })
    try {
      const response = (await this.rpc(record, 'SendMessage', { message: msg, configuration: { returnImmediately: true } })) as Loose
      if (response.message && !response.task) {
        validateMessage(response.message)
        this.#store.put('delegations', record.id, {
          ...(this.#store.get('delegations', record.id) as Loose),
          message: response.message,
          remoteContextId: response.message.contextId ?? record.remoteContextId,
          phase: 'settled',
          lastActivityAt: Date.now(),
          lastActivityKind: 'phase:settled',
        })
        this.#onFinished({ ...record, phase: 'settled' })
        this.notifyDispatch(record.id)
      } else this.update(record.id, { task: response.task })
      const current = this.#store.get('delegations', record.id) as Loose
      if (current.remoteContextId) this.#store.put('contexts', record.contextKey, { remoteContextId: current.remoteContextId })
      if (this.route(record.target).local && current.remoteTaskId) this.#store.put('task-depth', current.remoteTaskId, { depth: record.depth })
    } catch (e: any) {
      const errStr = String(e?.message || '')
      if (e?.reason !== 'PEER_RATE_LIMITED' && (errStr.includes('429') || errStr.toLowerCase().includes('rate limit') || errStr.includes('1113'))) {
        this.#recordCooldown?.(record.label, errStr)
      }
      const uncertain =
        !(e instanceof MeshError) ||
        [-32006, -32603, -32050].includes(e.code) ||
        ['HTTP_ERROR', 'TRANSPORT_ERROR', 'PEER_UNREACHABLE'].includes(e.reason as string)
      const nextPhase = uncertain ? 'uncertain' : 'error'
      this.#store.put('delegations', record.id, {
        ...(this.#store.get('delegations', record.id) as Loose),
        phase: nextPhase,
        error: this.#safe(e.message),
        ...(e?.reason === 'PEER_RATE_LIMITED'
          ? {
              reason: e.reason,
              data: { peer: e.metadata?.peer, retryAfterSec: Number(e.metadata?.retryAfterSec) },
            }
          : {}),
        lastActivityAt: Date.now(),
        lastActivityKind: `phase:${nextPhase}`,
      })
      if (nextPhase === 'error') this.#onFinished(record)
      this.notifyDispatch(record.id)
      return this.envelope(this.#store.get('delegations', record.id) as Loose)
    }
    return this.#waitForDispatch(record.id, deadline)
  }
  #dispatchMessage(record: Loose, text: string, { messageId, model, taskId }: Loose) {
    const from = record.source
    // 本机派发直接传记录里的来源；助理标记只发给其他节点。
    const assistant = from?.assurance === 'local-assistant' && record.target.nodeId !== this.#node.nodeId
    return {
      messageId,
      role: 'ROLE_USER',
      parts: [{ text }],
      metadata: {
        mesh: {
          ...(model ? { model } : {}),
          ...(from?.agentId || assistant ? { source: { nodeId: from.nodeId, ...(assistant ? { assistant: true } : { agentId: from.agentId }) } } : {}),
        },
      },
      ...(record.remoteContextId ? { contextId: record.remoteContextId } : {}),
      ...(taskId ? { taskId } : {}),
    }
  }
  async #waitForDispatch(id: string, deadline: number) {
    while (!this.stopped && (this.#store.get('delegations', id) as Loose).phase === 'watching' && Date.now() < deadline) {
      await this.pollOne(id)
      if ((this.#store.get('delegations', id) as Loose).phase !== 'watching') break
      await sleep(Math.min(30, Math.max(1, deadline - Date.now())))
    }
    const current = this.#store.get('delegations', id) as Loose
    if (['watching', 'auth-paused'].includes(current.phase)) {
      current.notify = true
      this.#store.put('delegations', current.id, current)
    }
    return this.envelope(current)
  }
  notifyDispatch(id: string) {
    const r = this.#store.get('delegations', id) as Loose
    if (!r?.notify) return
    this.#inbox.deliverDispatch(r, this.envelope(r).disposition)
  }
  update(id: string, event: Loose, opts?: { poll?: boolean; steer?: boolean }) {
    let r = this.#store.get('delegations', id) as Loose
    ensure(r, 'Unknown delegation', -32001)
    const prevPhase = r.phase
    ensure(
      object(event) && ['task', 'statusUpdate', 'artifactUpdate', 'message'].filter((k) => event[k] !== undefined).length === 1,
      'Invalid StreamResponse',
      -32006,
    )
    if (event.task) {
      let t: Loose = event.task
      ensure(object(t) && typeof t.id === 'string' && Object.values(S).includes((t as Loose).status?.state), 'Invalid peer Task', -32006)
      if (r.remoteTaskId) ensure(t.id === r.remoteTaskId, 'Peer returned wrong task', -32006)
      if (r.remoteContextId && t.contextId) ensure(t.contextId === r.remoteContextId, 'Peer returned wrong context', -32006)
      this.clearObservationError(id)
      // A terminal Task is immutable. Stale progress cannot resurrect it.
      if (r.task && terminal(r.task.status.state) && t.status.state !== r.task.status.state) return
      if (r.task?.status.timestamp && t.status.timestamp && Date.parse(t.status.timestamp) < Date.parse(r.task.status.timestamp)) return
      const judgement = r.task?.metadata?.failureJudgement
      if (judgement && !t.metadata?.failureJudgement && t.status.state === S.FAILED && t.status.timestamp === r.task.status.timestamp)
        t = { ...t, metadata: { ...t.metadata, failureJudgement: judgement } }
      if (
        !opts?.steer &&
        prevPhase !== 'error' &&
        r.task &&
        r.task.status.state === t.status.state &&
        r.task.status.timestamp === t.status.timestamp &&
        r.task.status.message?.parts?.[0]?.text === t.status.message?.parts?.[0]?.text &&
        // 失败判定在终态之后才写进任务行（时间戳不变），要单独比较。
        r.task.metadata?.failureJudgement?.judgedAt === t.metadata?.failureJudgement?.judgedAt &&
        (r.task.artifacts?.length ?? 0) === (t.artifacts?.length ?? 0) &&
        (r.task.history?.length ?? 0) === (t.history?.length ?? 0)
      )
        return
      r = {
        ...r,
        remoteTaskId: t.id,
        remoteContextId: t.contextId ?? r.remoteContextId,
        task: structuredClone(t),
        phase: t.metadata?.executionObservation === 'uncertain' ? 'uncertain' : phase(t.status.state),
      }
    } else if (event.statusUpdate || event.artifactUpdate) {
      const e = event.statusUpdate ?? event.artifactUpdate
      ensure(
        r.task && e.taskId === r.remoteTaskId && (!r.remoteContextId || !e.contextId || e.contextId === r.remoteContextId),
        'Unexpected task event',
        -32006,
      )
      this.clearObservationError(id)
      if (terminal(r.task.status.state)) return
      const t = structuredClone(r.task)
      if (event.statusUpdate) {
        ensure(Object.values(S).includes(e.status?.state), 'Invalid status event', -32006)
        if (t.status.timestamp && e.status.timestamp && Date.parse(e.status.timestamp) < Date.parse(t.status.timestamp)) return
        if (
          t.status.state === e.status.state &&
          t.status.timestamp === e.status.timestamp &&
          t.status.message?.parts?.[0]?.text === e.status.message?.parts?.[0]?.text
        )
          return
        t.status = structuredClone(e.status)
      } else {
        ensure(typeof e.artifact?.artifactId === 'string' && Array.isArray(e.artifact.parts), 'Invalid artifact event', -32006)
        t.artifacts ??= []
        const existing = t.artifacts.find((a: Loose) => a.artifactId === e.artifact.artifactId)
        if (existing && e.append) existing.parts.push(...e.artifact.parts)
        else {
          t.artifacts = t.artifacts.filter((a: Loose) => a.artifactId !== e.artifact.artifactId)
          t.artifacts.push(e.artifact)
        }
      }
      r = { ...r, task: t, phase: t.metadata?.executionObservation === 'uncertain' ? 'uncertain' : phase(t.status.state) }
    } else throw new MeshError(-32006, 'Unexpected direct message in a task subscription')
    delete r.lastError
    delete r.lastErrorAt
    delete r.observationFailures
    if (prevPhase === 'dispatching' && r.phase === 'watching') {
      r.lastActivityAt = Date.now()
      r.lastActivityKind ??= 'dispatched'
    } else if (r.phase !== prevPhase) {
      r.lastActivityAt = Date.now()
      r.lastActivityKind = `phase:${r.phase}`
    } else {
      r.lastActivityAt = Date.now()
      r.lastActivityKind = opts?.steer ? 'steer' : opts?.poll ? 'polled' : 'event'
    }
    this.#store.tx(() => {
      this.#store.put('delegations', id, r)
      this.#store.event(`out:${id}`, event)
      if (r.notify && ['settled', 'input-paused', 'auth-paused', 'uncertain'].includes(r.phase)) this.#inbox.deliverResult(r)
    })
    if (r.phase !== prevPhase && ['settled', 'error'].includes(r.phase)) {
      this.#judgements.schedule(r)
      this.#onFinished(r)
    }
  }
  validateObservation(id: string, event: Loose) {
    assertObservation(ensure(this.#store.get('delegations', id) as Loose, 'Unknown delegation', -32001), event)
  }
  // Serialize snapshots and deltas so a slower fetch cannot overwrite a later event.
  queueObservation(id: string, work: () => Promise<unknown> | unknown) {
    const previous = this.observations.get(id) ?? Promise.resolve()
    const operation = previous.catch(() => {}).then(work)
    this.observations.set(id, operation)
    this.operations.add(operation)
    operation
      .finally(() => {
        this.operations.delete(operation)
        if (this.observations.get(id) === operation) this.observations.delete(id)
      })
      .catch(() => {})
    return operation
  }
  observe(id: string, commit: (event: Loose) => unknown = (event) => this.update(id, event)) {
    return this.queueObservation(id, async () => {
      const r = this.#store.get('delegations', id) as Loose
      if (!r || r.phase === 'error') return
      const task = await this.rpc(r, 'GetTask', { id: r.remoteTaskId })
      if (!this.#store.get('delegations', id)) return
      const result = commit({ task })
      this.observationSources.set(id, 'snapshot')
      return result
    })
  }
  observeEvent(
    id: string,
    event: Loose,
    {
      source = 'push',
      commit = (value) => this.update(id, value),
      received = () => false,
    }: { source?: string; commit?: (value: Loose) => unknown; received?: () => boolean } = {},
  ) {
    this.validateObservation(id, event)
    return this.queueObservation(id, async () => {
      if (received()) return {}
      const r = this.#store.get('delegations', id) as Loose,
        prior = this.observationSources.get(id)
      if (!r) return {}
      const artifact = event.artifactUpdate
      // External delta notifications need a base snapshot. Mesh notifications
      // contain the complete Task and can be applied directly.
      const missing =
        !r.task || !prior || prior !== source || (artifact?.append && !r.task.artifacts?.some((a: Loose) => a.artifactId === artifact.artifact.artifactId))
      let value = event
      if (!event.task && missing && r.target) value = { task: await this.rpc(r, 'GetTask', { id: r.remoteTaskId }) }
      if (!this.#store.get('delegations', id)) return {}
      const result = commit(value)
      this.observationSources.set(id, source)
      return result
    })
  }
  async pollOne(id: string) {
    const r = this.#store.get('delegations', id) as Loose | undefined
    if (!r?.remoteTaskId || !['watching', 'input-paused', 'auth-paused'].includes(r.phase)) return
    try {
      await this.observe(id)
    } catch (e) {
      if (isTransientObservationError(e)) this.recordObservationError(id, e)
      else this.failObservation(id, e)
    }
  }
  clearObservationError(id: string) {
    const r = this.#store.get('delegations', id) as Loose
    if (!r || (r.lastError === undefined && r.lastErrorAt === undefined && r.observationFailures === undefined)) return
    delete r.lastError
    delete r.lastErrorAt
    delete r.observationFailures
    this.#store.put('delegations', id, r)
  }
  recordObservationError(id: string, e: unknown) {
    const r = this.#store.get('delegations', id) as Loose
    if (!r) return
    this.#store.put('delegations', id, {
      ...r,
      lastError: this.#safe((e as Error)?.message ?? e),
      lastErrorAt: Date.now(),
      observationFailures: (r.observationFailures ?? 0) + 1,
    })
  }
  failObservation(id: string, e: unknown) {
    const current = this.#store.get('delegations', id) as Loose | undefined,
      error = this.#safe((e as Error).message)
    if (!current || current.phase === 'error') return
    // Observation failure does not change the last known host Task state.
    this.#store.tx(() => {
      this.#store.put('delegations', id, {
        ...current,
        phase: 'error',
        notify: false,
        error,
        lastError: error,
        lastActivityAt: Date.now(),
        lastActivityKind: 'phase:error',
      })
      if (current.notify) this.#inbox.deliverObservationError(current, error)
    })
    this.#onFinished(current)
  }
  tick() {
    if (this.stopped) return
    const candidates = (this.#store.inPhase('delegations', ['watching', 'auth-paused']) as Loose[]).filter(
      (r) => r.notify && r.remoteTaskId && !this.watchers.has(r.id),
    )
    const callbacks = candidates.length ? (this.#store.all('callbacks') as Loose[]) : []
    for (const r of candidates) {
      if (callbacks.some((c) => c.delegationId === r.id && c.enabled && c.registered)) continue
      if (r.observationFailures && Date.now() - r.lastErrorAt < Math.min(300000, 5000 * 2 ** (r.observationFailures - 1))) continue
      this.watchers.set(r.id, true)
      void this.pollOne(r.id)
        .catch((e) => this.#diagnose(e))
        .finally(() => this.watchers.delete(r.id))
    }
  }
  /** Standard process view, fetched through the existing transcript RPC. */
  async steps(scope: Loose, args: Loose, signal?: AbortSignal) {
    ensure(args.steps === 'all' || (Number.isSafeInteger(args.steps) && args.steps > 0), 'steps must be a positive integer or all')
    ensure(args.after === undefined || args.steps === 'all', 'after requires steps: all')
    ensure(args.raw === undefined || typeof args.raw === 'boolean', 'raw must be a boolean')
    const r = this.owned(scope, args.ref)
    ensure(r.remoteTaskId, 'Remote task identity is unknown; nothing to read yet', -32004)
    const params = args.steps === 'all' ? { after: integer(args.after, 0, 0, Number.MAX_SAFE_INTEGER), limit: 500 } : { limit: args.steps }
    const result = (await this.rpc(r, 'mesh.task.transcript', { taskId: r.remoteTaskId, ...params, raw: args.raw === true }, signal)) as Loose
    ensure(Array.isArray(result?.events), 'Invalid transcript response', -32006)
    const steps = result.events
      .filter((row: Loose) => args.raw || (row.event ?? row).display)
      .map((row: Loose) => {
        const e = row.event ?? row
        return {
          seq: row.seq ?? e.seq,
          ts: e.ts,
          turn: e.turn,
          type: e.type,
          ...(e.id ? { id: e.id } : {}),
          display: e.display,
          ...(args.raw ? { data: e.data, nativeType: e.nativeType } : {}),
        }
      })
    return { steps, ...(args.steps === 'all' ? { nextCursor: result.scannedTo ?? params.after } : {}) }
  }
  async get(scope: Loose, ref: string, refresh = true, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const r = this.owned(scope, ref)
    if (refresh && !r.remoteTaskId && (r.phase === 'dispatching' || r.message)) return this.envelope(r)
    if (refresh)
      await this.queueObservation(r.id, async () => {
        signal?.throwIfAborted()
        const current = this.#store.get('delegations', r.id) as Loose
        if (!current) return
        ensure(current.remoteTaskId, 'Remote task identity is unknown; cannot query target. Use refresh:false to read the local record.', -32004)
        let task: any
        try {
          task = await this.rpc(current, 'GetTask', { id: current.remoteTaskId }, signal)
        } catch (e) {
          if (!signal?.aborted && isTransientObservationError(e)) this.recordObservationError(r.id, e)
          throw e
        }
        if (!this.#store.get('delegations', r.id)) return
        this.update(r.id, { task }, { poll: true })
        this.observationSources.set(r.id, 'snapshot')
        const updated = this.#store.get('delegations', r.id) as Loose
        if (!updated) return
        delete updated.error
        delete updated.lastError
        delete updated.lastErrorAt
        delete updated.observationFailures
        this.#store.put('delegations', r.id, updated)
      })
    return this.envelope((this.#store.get('delegations', r.id) as Loose | undefined) ?? r)
  }
  async cancel(scope: Loose, ref: string) {
    const r = this.owned(scope, ref)
    if (this.cancellations.has(r.id)) return this.cancellations.get(r.id)
    const operation = (async () => {
      try {
        ensure(r.remoteTaskId, 'Remote task identity is unknown; cannot request cancellation', -32002)
        const task = await this.rpc(r, 'CancelTask', { id: r.remoteTaskId })
        if (!this.#store.get('delegations', r.id)) return this.envelope(r)
        this.update(r.id, { task })
        const current = this.#store.get('delegations', r.id) as Loose
        if (!current) return this.envelope(r)
        delete current.cancelError
        delete current.cancelRequested
        this.#store.put('delegations', r.id, current)
      } catch (e: any) {
        const current = this.#store.get('delegations', r.id) as Loose
        if (!current) throw e
        delete current.cancelRequested
        this.#store.put('delegations', r.id, { ...current, cancelError: this.#safe(e.message) })
        throw e
      }
      return this.envelope((this.#store.get('delegations', r.id) as Loose | undefined) ?? r)
    })()
    this.cancellations.set(r.id, operation)
    this.operations.add(operation)
    try {
      return await operation
    } finally {
      this.cancellations.delete(r.id)
      this.operations.delete(operation)
    }
  }
  repair() {
    for (const r of this.#store.inPhase('delegations', ['dispatching']) as Loose[])
      this.#store.put('delegations', r.id, {
        ...r,
        phase: 'uncertain',
        error: 'Prior dispatch acknowledgement was lost; not replayed.',
        lastActivityAt: Date.now(),
        lastActivityKind: 'phase:uncertain',
      })
  }
  async close() {
    this.stopped = true
    this.stop.abort()
    this.#judgements.close()
    await Promise.allSettled([...this.operations])
    while (this.watchers.size) await sleep(10)
  }
}
