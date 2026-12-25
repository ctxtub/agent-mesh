/** 主节点对其他节点的副本：声明为 store 的观察段随变更同步，其余定时取快照。 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { sleep } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import type { PeerNode } from './node.ts'
import type { NodeIdentity } from './plugin.ts'
import { routeOf, type SectionTable } from './registry.ts'

type Loose = Record<string, any>

/** 同步内容的版本：同步的表或桶有增减时加一，版本不同的副本在启动时删掉重建。 */
const REPLICA_FORMAT = 2

export interface ReplicaHubPorts {
  stateDir: string
  nodes: readonly PeerNode[]
  sections: SectionTable
  signal: AbortSignal
  rpc(key: string, method: string, params: Loose, timeoutMs: number): Promise<unknown>
  observe(node: PeerNode, section: string, params: Loose): Promise<unknown>
  readLocal(section: string, params: Loose): Promise<unknown>
  readStore(section: string, params: Loose, source: { store: Store; node: NodeIdentity }): unknown
}

interface ReplicaState {
  store: Store
  online: boolean
  syncedAt: string
  error?: string
}

export class ReplicaHub {
  readonly #p: ReplicaHubPorts
  readonly #sections: { section: string; intervalMs: number }[]
  readonly #states = new Map<string, ReplicaState>()
  readonly #snapshots = new Map<string, { result: unknown; at: string }>()
  readonly #flights = new Map<string, Promise<unknown>>()
  readonly #jobs: Promise<void>[] = []

  constructor(ports: ReplicaHubPorts) {
    this.#p = ports
    this.#sections = [...ports.sections].flatMap(([section, { replica }]) =>
      replica && replica !== 'store' ? [{ section, intervalMs: replica.intervalMs }] : [],
    )
  }

  start(): void {
    const dir = join(this.#p.stateDir, 'replicas')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const files = new Set(this.#p.nodes.flatMap(({ nodeId }) => [`${nodeId}.sqlite`, `${nodeId}.sqlite-wal`, `${nodeId}.sqlite-shm`]))
    for (const file of readdirSync(dir)) if (/\.sqlite(?:-wal|-shm)?$/.test(file) && !files.has(file)) rmSync(join(dir, file))
    for (const node of this.#p.nodes) {
      const store = openReplica(join(dir, `${node.nodeId}.sqlite`))
      this.#states.set(node.nodeId, { store, online: false, syncedAt: (store.get('system', 'syncedAt') as string) ?? new Date(0).toISOString() })
      this.#jobs.push(this.#follow(node), this.#refresh(node))
    }
  }

  #state(key: string): ReplicaState {
    const state = this.#states.get(key)
    if (!state) throw new Error('Replica unavailable')
    return state
  }

  async #follow(node: PeerNode): Promise<void> {
    const { signal } = this.#p
    const state = this.#state(node.nodeId)
    let more = true
    let delay = 1000
    while (!signal.aborted) {
      try {
        const waitMs = more ? 0 : 20000
        const batch = (await this.#p.rpc(
          node.nodeId,
          'mesh.replica.changes',
          { after: state.store.get('system', 'seq') ?? 0, epoch: state.store.get('system', 'epoch'), waitMs },
          waitMs + 15000,
        )) as Loose
        const at = new Date().toISOString()
        applyChanges(state.store, batch, at)
        state.syncedAt = at
        // 对端刚恢复：离线期间的快照作废。
        if (!state.online) for (const { section } of this.#sections) this.#snapshots.delete(`${node.nodeId}:${section}`)
        state.online = true
        delete state.error
        more = batch.more
        delay = 1000
      } catch (error) {
        if (signal.aborted) break
        state.online = false
        // 恢复后先立即取一批，不挂长轮询，否则对端要等一轮超时才显示在线。
        more = true
        state.error = String(error instanceof Error ? error.message : error)
        await sleep(delay, signal).catch(() => {})
        delay = Math.min(30000, delay * 2)
      }
    }
  }

  async #refresh(node: PeerNode): Promise<void> {
    while (!this.#p.signal.aborted) {
      if (this.#states.get(node.nodeId)?.online)
        await Promise.all(
          this.#sections.map(async ({ section, intervalMs }) => {
            const cached = this.#snapshots.get(`${node.nodeId}:${section}`)
            if (!cached || Date.now() - Date.parse(cached.at) >= intervalMs) await this.#snapshot(node, section).catch(() => {})
          }),
        )
      await sleep(1000, this.#p.signal).catch(() => {})
    }
  }

  #snapshot(node: PeerNode, section: string): Promise<unknown> {
    const key = `${node.nodeId}:${section}`
    const running = this.#flights.get(key)
    if (running) return running
    const { replica } = routeOf(this.#p.sections, section)
    if (!replica || replica === 'store') throw new Error('Unsupported snapshot section')
    const flight = this.#p
      .observe(node, section, replica.params ?? {})
      .then((result) => {
        this.#snapshots.set(key, { result, at: new Date().toISOString() })
        return result
      })
      .finally(() => this.#flights.delete(key))
    this.#flights.set(key, flight)
    return flight
  }

  /** 节点离线时抛错，不返回可能过期的快照。 */
  async snapshotOf(key: string, section: string): Promise<unknown> {
    if (!this.#states.get(key)?.online) throw new Error('Replica offline')
    const cached = this.#snapshots.get(`${key}:${section}`)
    if (cached) return cached.result
    return this.#snapshot(this.#p.nodes.find((node) => node.nodeId === key)!, section)
  }

  async read(node: PeerNode, section: string, params: Loose, cachedOnly = false): Promise<Loose> {
    const state = this.#state(node.nodeId)
    const { replica } = routeOf(this.#p.sections, section, params)
    if (!replica) throw new Error('Unsupported replica section')
    let result: unknown
    let at = state.syncedAt
    if (replica === 'store') result = await this.#p.readStore(section, params, { store: state.store, node })
    else {
      const key = `${node.nodeId}:${section}`
      if (!cachedOnly && !this.#snapshots.has(key)) await this.#snapshot(node, section)
      const cached = this.#snapshots.get(key)
      if (!cached) throw new Error('Snapshot unavailable')
      result = replica.merge ? replica.merge(await this.#p.readLocal(section, { ...params, ...replica.shared }), cached.result) : cached.result
      at = cached.at
    }
    // 在线时不带同步时间：它每 20 秒变一次，会让没变的内容看起来总在变。
    return { result, sync: state.online ? { online: true } : { online: false, at, ...(state.error ? { error: state.error } : {}) } }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.#jobs, ...this.#flights.values()])
    for (const { store } of this.#states.values()) store.close()
  }
}

function openReplica(path: string): Store {
  const store = new Store(path)
  const format = store.get('system', 'replica-format')
  if (format === REPLICA_FORMAT) return store
  if (format === undefined && store.get('system', 'syncedAt') === undefined) {
    store.put('system', 'replica-format', REPLICA_FORMAT)
    return store
  }
  store.close()
  for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true })
  return openReplica(path)
}

function applyChanges(store: Store, batch: Loose, at: string): void {
  store.tx(() => {
    if (batch.reset) store.db.exec("DELETE FROM tasks; DELETE FROM skill_audit; DELETE FROM kv WHERE bucket<>'system'; DELETE FROM changes;")
    for (const { kind, key, row } of batch.changes) {
      if (kind === 'skill_audit') {
        if (row === null) store.db.prepare('DELETE FROM skill_audit WHERE seq=?').run(Number(key))
        else store.db.prepare('INSERT OR REPLACE INTO skill_audit(seq,at,ref,op,value) VALUES(?,?,?,?,?)').run(Number(key), row.at, row.ref, row.op, row.value)
      } else if (kind !== 'task') {
        const bucket = kind.slice('kv:'.length)
        if (row === null) store.del(bucket, key)
        else store.put(bucket, key, row)
      } else if (row === null) store.db.prepare('DELETE FROM tasks WHERE id=?').run(key)
      else
        store.db
          .prepare(
            'INSERT INTO tasks(id,agent,owner,context,binding,state,updated,value) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET agent=excluded.agent,owner=excluded.owner,context=excluded.context,binding=excluded.binding,state=excluded.state,updated=excluded.updated,value=excluded.value',
          )
          .run(
            row.id,
            row.agent,
            row.owner,
            row.context,
            row.binding,
            row.state,
            row.updated,
            typeof row.value === 'string' ? row.value : JSON.stringify(row.value),
          )
    }
    store.put('system', 'seq', batch.reset ? 0 : batch.more ? (batch.changes.at(-1)?.seq ?? 0) : batch.seq)
    store.put('system', 'epoch', batch.epoch)
    store.put('system', 'syncedAt', at)
  })
}
