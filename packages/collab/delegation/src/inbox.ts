/** 委派回执：发起方据此领取结果，与用户通知无关。同一结果的去重键相同，重复投递不会再写。 */

import { replyOf, textOf } from '@agent-mesh/kernel/a2a'
import { digest } from '@agent-mesh/kernel/crypto'
import { ensure, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { ownsRecord } from './scope-owner.ts'

type Loose = Record<string, any>

export class Inbox {
  #store: Store
  constructor(store: Store) {
    this.#store = store
  }

  /** 继续补充输入时，之前的未读回执作废；只改状态，不删除。 */
  supersedeUnread(delegationId: string): void {
    for (const i of this.#unread('delegationId', delegationId)) this.#store.put('inbox', i.id, { ...i, status: 'superseded' })
  }

  /** 派发的直接回复或派发错误。 */
  deliverDispatch(r: Loose, disposition: string): void {
    const deliveryId = digest(['dispatch-result', r.id, r.message ?? r.error])
    if (this.#store.get('inbox', deliveryId)) return
    this.#store.put('inbox', deliveryId, {
      id: deliveryId,
      delegationId: r.id,
      scope: r.scope,
      parentTaskId: r.parentTaskId,
      target: r.label,
      text: r.message ? textOf(r.message) : r.error,
      disposition,
      status: 'unread',
      created: Date.now(),
      deliveryMode: r.deliveryMode,
    })
  }

  /** 任务结束、等待输入或审批、结果未知。 */
  deliverResult(r: Loose): void {
    const deliveryId = digest([r.id, r.task.status, r.task.artifacts ?? []])
    if (this.#store.get('inbox', deliveryId)) return
    this.#store.put('inbox', deliveryId, {
      id: deliveryId,
      delegationId: r.id,
      scope: r.scope,
      parentTaskId: r.parentTaskId,
      target: r.label,
      text: ['uncertain', 'auth-paused'].includes(r.phase) ? textOf(r.task.status.message) : replyOf(r.task),
      taskState: r.task.status.state,
      ...(r.task.metadata?.approval ? { approval: r.task.metadata.approval } : {}),
      ...(r.phase === 'uncertain' ? { disposition: 'uncertain' } : {}),
      status: 'unread',
      created: Date.now(),
      deliveryMode: r.deliveryMode,
    })
  }

  /** 自动观察已终止；不改变已知的最后任务状态。 */
  deliverObservationError(r: Loose, error: string): void {
    const deliveryId = digest(['observation-error', r.id])
    this.#store.put('inbox', deliveryId, {
      id: deliveryId,
      delegationId: r.id,
      scope: r.scope,
      parentTaskId: r.parentTaskId,
      target: r.label,
      text: `GetTask failed: ${error}. Automatic observation ended; the host execution outcome is unconfirmed.`,
      taskState: r.task?.status?.state,
      observationError: true,
      status: 'unread',
      created: Date.now(),
      deliveryMode: r.deliveryMode,
    })
  }

  /** 发起方应答审批后，对应的未读回执视为已处理。 */
  acknowledgeApproval(delegationId: string, approvalId: string): void {
    for (const i of this.#unread('delegationId', delegationId))
      if (i.approval?.id === approvalId) this.#store.put('inbox', i.id, { ...i, status: 'acknowledged' })
  }

  /** 某个发起方还没领取的回执，旧到新。 */
  unread(scopeId: string): Loose[] {
    return this.#unread('scope', scopeId).sort((a, b) => (Number(a.created) || 0) - (Number(b.created) || 0))
  }
  #unread(field: 'scope' | 'delegationId', value: string): Loose[] {
    return (this.#store.withField('inbox', field, value) as Loose[]).filter((i) => i.status === 'unread')
  }

  ack(scope: Loose, id: unknown): Loose {
    const item = this.#store.get('inbox', str(id, 'delivery id', 128)) as Loose
    ensure(item && ownsRecord(scope, item), 'Delivery not found', -32001)
    item.status = 'acknowledged'
    this.#store.put('inbox', item.id, item)
    return item
  }
}
