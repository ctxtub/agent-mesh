/**
 * 任务推送：把完整任务快照投递到订阅的 webhook，失败有限次重试。
 * 每次发送前先记次数，崩溃不会留下未记账的投递；同一订阅按 sequence 逐条投递。
 */

import { cursorDecode, cursorEncode, digest, now, uid } from '@agent-mesh/kernel/crypto'
import { ensure, integer, object, str, url } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'

type Loose = Record<string, any>

export interface PushPorts {
  /** 只用 pushTargets 白名单。 */
  config: Loose
  store: Store
  safe: (message: unknown) => string
  /** 任务归属校验，不匹配即抛错。 */
  owned: (agent: string, owner: string, taskId: string) => unknown
}

export class PushService {
  #config: Loose
  #store: Store
  #safe: (message: unknown) => string
  #owned: (agent: string, owner: string, taskId: string) => unknown
  busy: boolean
  constructor(ports: PushPorts) {
    this.#config = ports.config
    this.#store = ports.store
    this.#safe = ports.safe
    this.#owned = ports.owned
    this.busy = false
  }
  validate(p: Loose) {
    ensure(this.#config.pushTargets.length, 'Push notifications disabled', -32003)
    ensure(object(p), 'Invalid push configuration')
    const target = url(p.url)
    ensure(
      this.#config.pushTargets.some((t: string) => url(t).href === target.href),
      'Push target not allowlisted',
      -32004,
    )
    if (p.token !== undefined) str(p.token, 'push token', 4096)
    if (p.authentication !== undefined) {
      const auth: Loose = p.authentication
      ensure(object(auth) && /^[A-Za-z][A-Za-z0-9+.-]*$/.test((auth as Loose).scheme), 'Invalid authentication scheme')
      ensure(auth.credentials === undefined || (typeof auth.credentials === 'string' && !/[\r\n]/.test(auth.credentials)), 'Invalid authentication credentials')
    }
    return {
      url: target.href,
      ...(p.token !== undefined ? { token: p.token } : {}),
      ...(p.authentication ? { authentication: structuredClone(p.authentication) } : {}),
    }
  }
  create(agent: string, owner: string, p: Loose) {
    this.#owned(agent, owner, p.taskId)
    const cfg = this.validate(p),
      id = p.id ?? uid()
    str(id, 'configuration id', 256)
    const key = `${p.taskId}:${id}`,
      old = this.#store.get('push', key) as Loose | undefined,
      value = { id, taskId: p.taskId, ...cfg }
    ensure(!old || digest(old) === digest(value), 'Configuration id already exists')
    this.#store.put('push', key, value)
    return value
  }
  get(agent: string, owner: string, p: Loose) {
    this.#owned(agent, owner, p.taskId)
    str(p.id, 'configuration id', 256)
    const cfg = this.#store.get('push', `${p.taskId}:${p.id}`)
    ensure(cfg, 'Push configuration not found', -32001)
    return cfg
  }
  remove(agent: string, owner: string, p: Loose) {
    this.get(agent, owner, p)
    this.#store.del('push', `${p.taskId}:${p.id}`)
    return {}
  }
  list(agent: string, owner: string, p: Loose) {
    this.#owned(agent, owner, p.taskId)
    const scope = digest([agent, owner, p.taskId]),
      size = integer(p.pageSize, 50, 1, 100)
    const last = p.pageToken ? (cursorDecode(this.#store.secret, p.pageToken, scope) as Loose).last : ''
    const rows = (this.#store.all('push') as Loose[]).filter((c) => c.taskId === p.taskId && c.id > last).sort((a, b) => a.id.localeCompare(b.id))
    const configs = rows.slice(0, size).map(({ key, ...c }) => c)
    return { configs, nextPageToken: rows.length > size ? cursorEncode(this.#store.secret, { scope, last: configs.at(-1)!.id }) : '' }
  }
  enqueue(taskId: string, sequence: number) {
    const task = this.#store.task(taskId)?.value
    ensure(task, 'Task not found', -32001)
    const event = { task: structuredClone(task) }
    for (const cfg of (this.#store.all('push') as Loose[]).filter((c) => c.taskId === taskId)) {
      const id = `${taskId}:${cfg.id}:${sequence}`
      this.#store.put('outbox', id, { id, taskId, configId: cfg.id, sequence, event, status: 'pending', attempts: 0, next: Date.now(), created: Date.now() })
    }
  }
  async tick(signal?: AbortSignal) {
    if (this.busy) return
    this.busy = true
    try {
      const subscriptions = new Set<string>()
      for (const item of (this.#store.all('outbox') as Loose[]).filter((j) => j.status === 'pending').sort((a, b) => a.sequence - b.sequence)) {
        const key = `${item.taskId}:${item.configId}`
        if (subscriptions.has(key)) continue
        subscriptions.add(key)
        if (item.next > Date.now()) continue
        const cfg = this.#store.get('push', key) as Loose | undefined
        if (!cfg) {
          this.#store.put('outbox', item.id, { ...item, status: 'deleted' })
          continue
        }
        if (!item.event?.task) {
          this.#store.put('outbox', item.id, {
            ...item,
            status: 'failed',
            failed: now(),
            error: 'Stored notification has no complete Task snapshot; query the Task explicitly.',
          })
          continue
        }
        if (item.attempts >= 3) {
          this.#store.put('outbox', item.id, {
            ...item,
            status: 'failed',
            failed: now(),
            error: item.error ?? 'Notification attempt limit reached; last delivery outcome may be unconfirmed',
          })
          continue
        }
        const attempt = { ...item, attempts: item.attempts + 1 }
        this.#store.put('outbox', item.id, attempt)
        try {
          this.validate(cfg)
          const auth = cfg.authentication
          const response = await fetch(cfg.url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]),
            headers: {
              'content-type': 'application/a2a+json',
              'x-mesh-event-id': item.id,
              ...(cfg.token ? { 'x-a2a-notification-token': cfg.token } : {}),
              ...(auth ? { authorization: `${auth.scheme}${auth.credentials ? ` ${auth.credentials}` : ''}` } : {}),
            },
            body: JSON.stringify(item.event),
          })
          await response.body?.cancel()
          ensure(response.ok, `Webhook HTTP ${response.status}`, -32004)
          this.#store.put('outbox', item.id, { ...attempt, status: 'delivered', delivered: now() })
        } catch (e) {
          this.#store.put('outbox', item.id, {
            ...attempt,
            status: attempt.attempts >= 3 ? 'failed' : 'pending',
            ...(attempt.attempts >= 3 ? { failed: now() } : { next: Date.now() + 1000 * 2 ** item.attempts }),
            error: this.#safe((e as Error).message),
          })
        }
      }
    } finally {
      this.busy = false
    }
  }
}
