/** 推送回调：替已派出的任务在对端登记推送订阅，并接收对端推送回来的任务事件。 */
import type { Scope } from '@agent-mesh/host/scopes'
import { digest, equal, uid } from '@agent-mesh/kernel/crypto'
import { ensure, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { Delegations } from './delegation.ts'

type Loose = Record<string, any>

export interface CallbackPorts {
  store: Store
  delegations: Delegations
  publicBaseUrl(): string | undefined
}

export class Callbacks {
  readonly #store: Store
  readonly #delegations: Delegations
  readonly #publicBaseUrl: () => string | undefined
  constructor(ports: CallbackPorts) {
    this.#store = ports.store
    this.#delegations = ports.delegations
    this.#publicBaseUrl = ports.publicBaseUrl
  }

  /** 全部订阅共用一个地址，便于对端预先加入白名单；具体是哪条订阅由令牌区分。 */
  endpoint(): { url: string } {
    const base = this.#publicBaseUrl()
    ensure(base, 'Public callback origin is unavailable')
    return { url: `${base}/callbacks/mesh` }
  }

  /** 登记先于远端调用落库；应答丢失后重试会复用同一编号和令牌。 */
  async create(scope: Scope, args: Loose): Promise<unknown> {
    const record = this.#owned(scope, args.ref)
    const { url } = this.endpoint()
    const existing = (this.#store.all('callbacks') as Loose[]).find((c) => c.delegationId === record.id && c.endpoint === 'mesh' && c.enabled)
    const id = existing?.id ?? uid()
    const token = digest([this.#store.secret, 'push-callback', id])
    this.#store.put('callbacks', id, { ...existing, id, endpoint: 'mesh', tokenHash: digest(token), delegationId: record.id, enabled: true })
    const result = await this.#delegations.rpc(record, 'CreateTaskPushNotificationConfig', {
      id,
      taskId: record.remoteTaskId,
      url,
      authentication: { scheme: 'Bearer', credentials: token },
    })
    this.#store.put('callbacks', id, { ...(this.#store.get('callbacks', id) as Loose), registered: true })
    return result
  }
  get(scope: Scope, args: Loose): Promise<unknown> {
    return this.#remote(scope, 'GetTaskPushNotificationConfig', args)
  }
  list(scope: Scope, args: Loose): Promise<unknown> {
    return this.#remote(scope, 'ListTaskPushNotificationConfigs', args)
  }
  async delete(scope: Scope, args: Loose): Promise<unknown> {
    const result = await this.#remote(scope, 'DeleteTaskPushNotificationConfig', args)
    if (args.id) this.#store.del('callbacks', args.id)
    return result
  }
  #owned(scope: Scope, ref: string): Loose {
    const record = this.#delegations.owned(scope, ref)
    ensure(record.remoteTaskId, 'Task identity is not available')
    return record
  }
  async #remote(scope: Scope, method: string, args: Loose): Promise<unknown> {
    const record = this.#owned(scope, args.ref)
    return this.#delegations.rpc(record, method, {
      taskId: record.remoteTaskId,
      ...(args.id ? { id: args.id } : {}),
      ...(args.pageToken ? { pageToken: args.pageToken } : {}),
    })
  }

  /** 按令牌找到订阅；同一事件编号重复投递返回空结果，内容不同则拒绝。 */
  receive(id: string, token: string, event: Loose, eventId: unknown): unknown {
    const store = this.#store
    const found =
      id === 'mesh'
        ? (store.all('callbacks') as Loose[]).find((c) => c.endpoint === 'mesh' && c.enabled && equal(c.tokenHash, digest(token)))
        : (store.get('callbacks', id) as Loose | undefined)
    ensure(found?.enabled && equal(found.tokenHash, digest(token)), 'Invalid callback credential', 401)
    const callback = found as Loose
    this.#delegations.validateObservation(callback.delegationId, event)
    const key = eventId === undefined ? null : digest([callback.id, str(eventId, 'event id', 2048)])
    const hash = digest(event)
    const received = () => {
      const receipt = key && (store.get('push-receipts', key) as Loose | undefined)
      if (receipt) ensure(receipt.hash === hash, 'Event id reused with different content', 409)
      return Boolean(receipt)
    }
    if (received()) return {}
    const commit = (snapshot: Loose) =>
      store.tx(() => {
        // 事件在观察队列里等待期间，订阅可能已删除，同一事件也可能已经处理。
        ensure((store.get('callbacks', callback.id) as Loose | undefined)?.enabled, 'Invalid callback credential', 401)
        if (received()) return {}
        this.#delegations.update(callback.delegationId, snapshot)
        if (key) store.put('push-receipts', key, { callbackId: callback.id, eventId, hash, receivedAt: Date.now() })
        return {}
      })
    return this.#delegations.observeEvent(callback.delegationId, event, { source: `push:${callback.id}`, commit, received })
  }
}
