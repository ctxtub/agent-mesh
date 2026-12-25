/** 审批的登记、授权、超时与幂等回执。请求与决策的形状在 contracts 的 approval.ts。 */
import { approvalDecision, approvalRequest } from '@agent-mesh/contracts/approval'
import { S, terminal } from '@agent-mesh/kernel/a2a'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, str } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

const APPROVAL_TIMEOUT_MS = 300_000

export interface ApprovalsHost {
  store: {
    get(bucket: string, key: string): unknown
    put(bucket: string, key: string, value: unknown): unknown
    all(bucket: string): unknown[]
    task(id: string): any
    saveTask(task: unknown): unknown
  }
  /** 来源由本地 Agent 或入站节点背书。 */
  c: Loose
  /** 执行存活判定：parentTaskId → {attempt:{id,epoch}, controller}。 */
  active: Map<string, any>
  /** 归属校验（respond 用）：agent/owner/id 三元组不匹配即抛错。 */
  owned(agent: string, owner: string, id: string): unknown
  /** 状态标记回调：进入 AUTH_REQUIRED 与审批结束后回到 WORKING 的任务状态迁移。 */
  mark(id: string, state: string, text: string, patch: Loose): unknown
}

export class Approvals {
  readonly h: ApprovalsHost
  readonly s: ApprovalsHost['store']
  readonly pending = new Map<string, Loose>()

  constructor(host: ApprovalsHost) {
    this.h = host
    this.s = host.store
  }

  request(scope: Loose, details: unknown, signal: AbortSignal, timeoutMs = APPROVAL_TIMEOUT_MS): Promise<unknown> {
    const request = approvalRequest(details),
      active = this.h.active.get(scope.parentTaskId)
    ensure(active?.attempt.id === scope.executionId && active?.attempt.epoch === scope.epoch, 'Stale approval execution', -32004)
    ensure(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= APPROVAL_TIMEOUT_MS, 'Invalid approval timeout')
    const row = this.s.task(scope.parentTaskId),
      source = row.value.metadata?.mesh?.source
    const record = {
      ...request,
      id: uid(),
      taskId: row.id,
      agent: row.agent,
      owner: row.owner,
      executionId: scope.executionId,
      epoch: scope.epoch,
      source,
      status: 'pending',
      created: Date.now(),
      expiresAt: Date.now() + timeoutMs,
    }
    const denied = signal.aborted
      ? 'canceled'
      : !['local-assistant', 'node-assistant'].includes(source?.assurance) && (!source?.agentId || !['local-agent', 'node-attested'].includes(source.assurance))
        ? 'not-delegated'
        : [...this.pending.values()].some((p) => p.record.taskId === row.id)
          ? 'busy'
          : null
    if (denied) {
      this.s.put('approvals', record.id, { ...record, status: denied, decision: 'decline', decidedAt: Date.now() })
      return Promise.resolve(approvalDecision(record, denied))
    }
    return new Promise((resolve) => {
      const finish = (status: string, decision = 'decline') => {
        if (!this.pending.has(record.id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.pending.delete(record.id)
        this.s.put('approvals', record.id, { ...record, status, decision, decidedAt: Date.now() })
        const task = this.s.task(row.id)
        if (task && !terminal(task.state)) this.h.mark(row.id, S.WORKING, `Approval ${status}; waiting for host outcome`, { approval: null })
        resolve(approvalDecision(record, status, decision))
      }
      const abort = () => finish('canceled')
      const timer = setTimeout(() => finish('expired'), timeoutMs)
      this.pending.set(record.id, { record, finish })
      this.s.put('approvals', record.id, record)
      signal.addEventListener('abort', abort, { once: true })
      this.h.mark(row.id, S.AUTH_REQUIRED, request.message, { approval: { ...request, id: record.id, expiresAt: record.expiresAt } })
    })
  }

  respond(agent: string, owner: string, { taskId, approvalId, decision }: Loose) {
    this.h.owned(agent, owner, taskId)
    str(approvalId, 'approvalId', 128)
    ensure(['approve', 'decline'].includes(decision), 'Invalid approval decision', -32602)
    const record = this.s.get('approvals', approvalId) as any
    ensure(record && record.agent === agent && record.owner === owner && record.taskId === taskId, 'Approval not found', -32001)
    if (record.status === 'decided') {
      ensure(record.decision === decision, 'Approval decision conflicts with prior response', -32004)
      return approvalDecision(record, 'decided', decision)
    }
    const p = this.pending.get(approvalId),
      active = this.h.active.get(taskId)
    ensure(
      p &&
        active?.attempt.id === record.executionId &&
        active?.attempt.epoch === record.epoch &&
        !active?.controller.signal.aborted &&
        Date.now() < record.expiresAt,
      'Approval expired or execution ended',
      -32004,
      // 发起方据此确认本次决定没有提交；与已有决定冲突等其他失败不带。
      'APPROVAL_CLOSED',
    )
    p!.finish('decided', decision)
    return approvalDecision(record, 'decided', decision)
  }

  /** 本机记录表明已经不能再决定；远端审批没有本机记录，返回 false。 */
  closed(id: string): boolean {
    const record = this.s.get('approvals', id) as { status?: string; expiresAt?: number } | undefined
    return !!record && (record.status !== 'pending' || Date.now() >= (record.expiresAt ?? Infinity))
  }

  closeExecution(id: string): void {
    for (const p of [...this.pending.values()]) if (p.record.executionId === id) p.finish('closed')
  }

  recover(): void {
    for (const r of this.s.all('approvals') as Loose[])
      if (r.status === 'pending') {
        this.s.put('approvals', r.id, { ...r, status: 'expired', decision: 'decline', decidedAt: Date.now() })
        const task = this.s.task(r.taskId)
        if (task) {
          task.value.metadata = { ...task.value.metadata, approval: null }
          this.s.saveTask(task.value)
        }
      }
  }
}
