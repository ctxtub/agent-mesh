/**
 * 任务库的唯一属主。KV 值以 JSON 存进 TEXT 列；INTEGER 列只放毫秒时间戳、自增序号和计数。
 *
 * 打开时建目录（0700）、执行 SCHEMA_SQL、把文件权限设成 0600，并在 system 桶里准备好 cursorSecret。
 * 结构版本不是新库也不是当前版本时拒绝打开，不改动文件。
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { containsAny, S, taskSummary, taskView, textOf, userPrompt } from '@agent-mesh/kernel/a2a'
import { cursorDecode, cursorEncode, digest } from '@agent-mesh/kernel/crypto'
import { ensure, integer, str } from '@agent-mesh/kernel/errors'
import { AUDIT_TABLES, SCHEMA_SQL, USER_VERSION } from './schema.ts'
import { openDatabase, type SqliteDb, tx as sqliteTx } from './sqlite.ts'

interface ValueRow {
  value: string
}
interface KeyValueRow extends ValueRow {
  key: string
}
interface TaskRow {
  id: string
  agent: string
  owner: string
  context: string
  binding: string
  state: string
  updated: number
  value: string
}
type TaskPageRow = Pick<TaskRow, 'id' | 'agent' | 'owner' | 'context' | 'state' | 'updated'> & {
  status: string | null
  messageParts: string | null
  userMessage: string | null
  source: string | null
  model: string | null
}
interface MessageRow {
  agent: string
  owner: string
  id: string
  hash: string
  task: string
}
interface SeqValueRow {
  seq: number
  value: string
}
interface AuditRow {
  seq: number
  at: number
  ref: string
  op: string
  value: string
}
interface CountRow {
  n: number
}
/** 能用 derived 读派生内容的桶，变更都记在 changes 表里。 */
type TrackedBucket = 'delegations' | 'dispatch'

/** createTask/saveTask 接受的 A2A 任务形状（仅约束本仓储实际读取的字段）。 */
interface TaskLike {
  id: string
  contextId: string
  status: { state: string; timestamp: string }
  [key: string]: unknown
}

export interface ListParams {
  pageSize?: number
  historyLength?: number
  includeArtifacts?: boolean
  status?: string
  contextId?: string
  statusTimestampAfter?: string
  pageToken?: string
}

export class Store {
  db: SqliteDb
  closed: boolean
  secret: string
  #changeListeners = new Set<() => void>()
  /** 派生函数 → 算到的变更序号和各行结果。 */
  #derived = new Map<unknown, { seq: number; rows: Map<string, unknown> }>()

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    if (path !== ':memory:' && existsSync(path)) ensure(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), 'Database must be a regular file')
    this.db = openDatabase(path, { timeout: 3000 })
    this.closed = false
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (version !== 0 && version !== USER_VERSION) {
      this.db.close()
      throw new Error(
        version > USER_VERSION
          ? `Unsupported database schema: 数据库版本 ${version} 高于程序支持的 ${USER_VERSION}，请运行更新的程序，或恢复部署前的数据库备份`
          : `Unsupported database schema: ${version}`,
      )
    }
    this.db.exec(SCHEMA_SQL)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.secret = (this.get('system', 'cursorSecret') as string | undefined) ?? randomBytes(32).toString('hex')
    this.put('system', 'cursorSecret', this.secret)
  }
  tx<T>(fn: () => T): T {
    return sqliteTx(this.db, fn)
  }
  /** 在一个事务里直接用 SQL 批量改动，完成后统一唤醒变更订阅者。 */
  maintain<T>(fn: () => T): T {
    const seq = this.changeSeq()
    const value = this.tx(fn)
    if (seq !== this.changeSeq()) this.#notifyChange()
    return value
  }
  /** 订阅变更唤醒；变更内容仍以 changes 表为准。 */
  onChange(listener: () => void): () => void {
    this.#changeListeners.add(listener)
    return () => this.#changeListeners.delete(listener)
  }
  #notifyChange(): void {
    for (const listener of this.#changeListeners) listener()
  }
  get(bucket: string, key: string): unknown {
    const row = this.db.prepare('SELECT value FROM kv WHERE bucket=? AND key=?').get(bucket, key) as ValueRow | undefined
    return row && JSON.parse(row.value)
  }
  put(bucket: string, key: string, value: unknown): void {
    this.db.prepare('INSERT INTO kv VALUES(?,?,?) ON CONFLICT(bucket,key) DO UPDATE SET value=excluded.value').run(bucket, key, JSON.stringify(value))
    this.#notifyChange()
  }
  del(bucket: string, key: string): void {
    this.db.prepare('DELETE FROM kv WHERE bucket=? AND key=?').run(bucket, key)
    this.#notifyChange()
  }
  all(bucket: string): unknown[] {
    return (this.db.prepare('SELECT key,value FROM kv WHERE bucket=? ORDER BY key').all(bucket) as KeyValueRow[]).map((r) => ({
      ...(JSON.parse(r.value) as object),
      key: r.key,
    }))
  }
  /**
   * 桶里每条记录的派生内容：第一次全读，之后只重算变更序号之后改过的行。
   * derive 用模块里的常量函数，它也是缓存的键。不要在事务里调用。
   */
  derived<T>(bucket: TrackedBucket, derive: (record: Record<string, any>) => T): ReadonlyMap<string, T> {
    const seq = this.changeSeq()
    const known = this.#derived.get(derive) as { seq: number; rows: Map<string, T> } | undefined
    if (known?.seq === seq) return known.rows
    const rows = known?.rows ?? new Map<string, T>()
    if (known) {
      const changed = this.db.prepare('SELECT key FROM changes WHERE seq>? AND kind=?').all(known.seq, `kv:${bucket}`) as { key: string }[]
      for (const { key } of changed) {
        const record = this.get(bucket, key) as Record<string, any> | undefined
        if (record === undefined) rows.delete(key)
        else rows.set(key, derive(record))
      }
    }
    // 副本重建时变更记录也一起清空，条数对不上就整桶重读。
    if (rows.size !== (this.db.prepare('SELECT count(*) n FROM kv WHERE bucket=?').get(bucket) as CountRow).n) {
      rows.clear()
      for (const record of this.all(bucket) as Record<string, any>[]) rows.set(record.key, derive(record))
    }
    this.#derived.set(derive, { seq, rows })
    return rows
  }
  /** 按 phase 走表达式索引；排序留在 JS，避免 ORDER BY 使查询退回桶扫描。 */
  inPhase(bucket: string, phases: string[]): unknown[] {
    if (!phases.length) return []
    const rows = this.db
      .prepare(`SELECT key,value FROM kv WHERE bucket=? AND json_extract(value,'$.phase') IN (${phases.map(() => '?').join(',')})`)
      .all(bucket, ...phases) as KeyValueRow[]
    return rows
      .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
      .map((r) => ({
        ...(JSON.parse(r.value) as object),
        key: r.key,
      }))
  }
  /** 按单个 JSON 字段等值筛选一个桶：只解析命中的行，按 key 升序。 */
  withField(bucket: string, field: string, value: string): unknown[] {
    return (
      this.db.prepare('SELECT key,value FROM kv WHERE bucket=? AND json_extract(value,?)=? ORDER BY key').all(bucket, `$.${field}`, value) as KeyValueRow[]
    ).map((r) => ({ ...(JSON.parse(r.value) as object), key: r.key }))
  }
  /**
   * 按 JSON 字段（毫秒时间戳）倒序分页读取一个桶：排序、筛选、分页都在 SQLite 里做，只解析本页的行。
   * total 为满足 since 与 equals 的总数。
   */
  kvPage(
    bucket: string,
    field: string,
    opts: { since?: number; limit: number; offset: number; equals?: { field: string; value: string } },
  ): { total: number; items: unknown[] } {
    const path = `$.${field}`
    const since = opts.since ?? Number.MIN_SAFE_INTEGER
    const filter = opts.equals ? ' AND json_extract(value,?)=?' : ''
    const equals = opts.equals ? [`$.${opts.equals.field}`, opts.equals.value] : []
    const total = (
      this.db.prepare(`SELECT count(*) n FROM kv WHERE bucket=? AND json_extract(value,?)>=?${filter}`).get(bucket, path, since, ...equals) as { n: number }
    ).n
    const rows = this.db
      .prepare(`SELECT key,value FROM kv WHERE bucket=? AND json_extract(value,?)>=?${filter} ORDER BY json_extract(value,?) DESC,key DESC LIMIT ? OFFSET ?`)
      .all(bucket, path, since, ...equals, path, opts.limit, opts.offset) as KeyValueRow[]
    return { total, items: rows.map((r) => ({ ...(JSON.parse(r.value) as object), key: r.key })) }
  }
  /** 只保留一个桶里 JSON 字段最大的 keep 条，淘汰其余。 */
  kvTrim(bucket: string, field: string, keep: number): void {
    this.db
      .prepare('DELETE FROM kv WHERE bucket=? AND key IN (SELECT key FROM kv WHERE bucket=? ORDER BY json_extract(value,?) DESC,key DESC LIMIT -1 OFFSET ?)')
      .run(bucket, bucket, `$.${field}`, keep)
    this.#notifyChange()
  }
  task(id: string): (TaskRow & { value: unknown }) | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as TaskRow | undefined
    return row && { ...row, value: JSON.parse(row.value) }
  }
  tasks(): (TaskRow & { value: unknown })[] {
    return (this.db.prepare('SELECT * FROM tasks ORDER BY updated,id').all() as TaskRow[]).map((r) => ({ ...r, value: JSON.parse(r.value) }))
  }
  createTask({ task, agent, owner, binding }: { task: TaskLike; agent: string; owner: string; binding: string }): void {
    this.db
      .prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?)')
      .run(task.id, agent, owner, task.contextId, binding, task.status.state, Date.parse(task.status.timestamp), JSON.stringify(task))
    this.#notifyChange()
  }
  saveTask(task: TaskLike): void {
    this.db
      .prepare('UPDATE tasks SET state=?,updated=?,value=? WHERE id=?')
      .run(task.status.state, Date.parse(task.status.timestamp), JSON.stringify(task), task.id)
    this.#notifyChange()
  }
  /** 按变更序号升序读取记录当前值；已删除记录的 row 为 null。 */
  changesAfter(after: number, limit: number): { seq: number; kind: string; key: string; row: unknown }[] {
    integer(after, 0, 0, Number.MAX_SAFE_INTEGER)
    integer(limit, 500, 1, 500)
    const rows = this.db.prepare('SELECT seq,kind,key FROM changes WHERE seq>? ORDER BY seq LIMIT ?').all(after, limit) as {
      seq: number
      kind: string
      key: string
    }[]
    return rows.map((change) => {
      if (change.kind === 'task') return { ...change, row: this.task(change.key) ?? null }
      if (change.kind === 'skill_audit') {
        const entry = this.db.prepare('SELECT at,ref,op,value FROM skill_audit WHERE seq=?').get(Number(change.key))
        return { ...change, row: entry ?? null }
      }
      return { ...change, row: this.get(change.kind.slice('kv:'.length), change.key) ?? null }
    })
  }
  changeSeq(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM changes').get() as CountRow).n
  }
  owned(agent: string, owner: string, id: string): TaskRow & { value: unknown } {
    const row = this.task(id)
    ensure(row && row.agent === agent && row.owner === owner, 'Task not found', -32001)
    return row as TaskRow & { value: unknown }
  }
  remembered(agent: string, owner: string, id: string): MessageRow | undefined {
    return this.db.prepare('SELECT * FROM messages WHERE agent=? AND owner=? AND id=?').get(agent, owner, id) as MessageRow | undefined
  }
  remember(agent: string, owner: string, id: string, hash: string, task: string): void {
    this.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)').run(agent, owner, id, hash, task)
  }
  event(task: string, value: unknown): number {
    return Number(this.db.prepare('INSERT INTO events(task,value) VALUES(?,?)').run(task, JSON.stringify(value)).lastInsertRowid)
  }
  events(task: string, after = 0): { seq: number; event: unknown }[] {
    return (this.db.prepare('SELECT seq,value FROM events WHERE task=? AND seq>? ORDER BY seq LIMIT 200').all(task, after) as SeqValueRow[]).map((r) => ({
      seq: r.seq,
      event: JSON.parse(r.value),
    }))
  }
  cursor(task: string): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM events WHERE task=?').get(task) as CountRow).n
  }
  /** Per-plane append-only audit, isolated from task events and from the other planes. */
  audit(table: string, ref: string, op: string, value: unknown): number {
    ensure(AUDIT_TABLES.has(table), 'Unknown audit table')
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO ${table}(at,ref,op,value) VALUES(?,?,?,?)`).run(Date.now(), ref, op, JSON.stringify(value))
    this.#notifyChange()
    return Number(lastInsertRowid)
  }
  audits(table: string, { ref, after = 0, limit = 200, before }: { ref?: string; after?: number; limit?: number; before?: number } = {}) {
    ensure(AUDIT_TABLES.has(table), 'Unknown audit table')
    // `before` pages newest-first for observers; the default remains append-order replay.
    const descending = before !== undefined
    const conditions = [descending ? 'seq<?' : 'seq>?'],
      args: (string | number)[] = [integer(descending ? before : after, 0, 0, Number.MAX_SAFE_INTEGER)]
    if (ref !== undefined) {
      conditions.push('ref=?')
      args.push(str(ref, 'ref', 256))
    }
    integer(limit, 200, 1, 1000)
    return (
      this.db
        .prepare(`SELECT seq,at,ref,op,value FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`)
        .all(...args, limit) as AuditRow[]
    ).map((r) => ({ seq: r.seq, at: r.at, ref: r.ref, op: r.op, event: JSON.parse(r.value) }))
  }
  /**
   * Node-wide inbound task listing without loading peer-scoped ownership rules.
   * 可选筛选全部取交集：state（单状态）、states（多状态 IN）、agent、since（updated>=毫秒）、
   * q（小写子串，匹配任务 id、agent、来源 agentId/alias/nodeId（缺失时回落 owner）与首条用户消息）。
   * state/states/agent/since/before 在 SQL 中过滤；q 只对已过 SQL 条件的行扫描，且只经 json_extract
   * 取 history 与 source 两个字段，命中后再按 id 取整行。total 为筛选后总数。
   */
  taskPage({
    state,
    states,
    limit = 50,
    offset = 0,
    agent,
    since,
    before,
    q,
  }: {
    state?: string
    states?: readonly string[]
    limit?: number
    offset?: number
    agent?: string
    since?: number
    before?: number
    q?: string
  } = {}) {
    if (state !== undefined) ensure(Object.values(S).includes(state), 'Invalid task status')
    integer(limit, 50, 1, 200)
    integer(offset, 0, 0, Number.MAX_SAFE_INTEGER)
    if (since !== undefined) integer(since, 0, 0, Number.MAX_SAFE_INTEGER)
    const conditions: string[] = [],
      args: (string | number)[] = []
    if (state !== undefined) {
      conditions.push('state=?')
      args.push(state)
    }
    if (states !== undefined) {
      conditions.push(`state IN (${states.map(() => '?').join(',') || 'NULL'})`)
      args.push(...states)
    }
    if (agent !== undefined) {
      conditions.push('agent=?')
      args.push(agent)
    }
    if (since !== undefined) {
      conditions.push('updated>=?')
      args.push(since)
    }
    if (before !== undefined) {
      integer(before, 0, 0, Number.MAX_SAFE_INTEGER)
      conditions.push('updated<?')
      args.push(before)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const userMessage = `(SELECT json_object('parts',json_extract(h.value,'$.parts'),'text',json_extract(h.value,'$.text'))
      FROM json_each(tasks.value,'$.history') h
      WHERE typeof(h.key)='integer' AND h.type='object' AND json_extract(h.value,'$.role') IN ('ROLE_USER','user')
      ORDER BY h.key LIMIT 1) userMessage`
    const source = "json_extract(value,'$.metadata.mesh.source') source"
    const columns = `id,agent,owner,context,state,updated,
      json_extract(value,'$.status.state') status,json_extract(value,'$.status.message.parts') messageParts,
      ${source},json_extract(value,'$.metadata.mesh.selectedModel.id') model,${userMessage}`
    const prompt = (r: Pick<TaskPageRow, 'userMessage'>) => userPrompt(r.userMessage ? JSON.parse(r.userMessage) : undefined)
    const caller = (r: Pick<TaskPageRow, 'source'>) =>
      r.source ? (JSON.parse(r.source) as { agentId?: string; alias?: string; nodeId?: string; assurance?: string }) : undefined
    let total: number
    let rows: TaskPageRow[]
    if (q === undefined) {
      total = (this.db.prepare(`SELECT count(*) n FROM tasks ${where}`).get(...args) as CountRow).n
      rows = this.db
        .prepare(`SELECT ${columns} FROM tasks ${where} ORDER BY updated DESC,id DESC LIMIT ? OFFSET ?`)
        .all(...args, limit, offset) as TaskPageRow[]
    } else {
      const needle = q.toLowerCase()
      const scanned = this.db.prepare(`SELECT id,agent,owner,${userMessage},${source} FROM tasks ${where} ORDER BY updated DESC,id DESC`).all(...args) as Pick<
        TaskPageRow,
        'id' | 'agent' | 'owner' | 'userMessage' | 'source'
      >[]
      const hits = scanned.filter((r) => {
        const src = caller(r)
        // 无来源信息时与控制台一致回落到 owner 作为发起方（本机 local:<hex> 不对外显示，不参与匹配）。
        const hasSource = Boolean(src?.agentId || src?.alias || src?.nodeId)
        const owner = hasSource || /^local:[0-9a-f]{16,}/i.test(r.owner) ? undefined : r.owner
        return containsAny(needle, [r.id, r.agent, src?.agentId, src?.alias, src?.nodeId, owner, prompt(r)])
      })
      total = hits.length
      const ids = hits.slice(offset, offset + limit).map((r) => r.id)
      const byId = new Map(
        (this.db.prepare(`SELECT ${columns} FROM tasks WHERE id IN (${ids.map(() => '?').join(',') || 'NULL'})`).all(...ids) as TaskPageRow[]).map((r) => [
          r.id,
          r,
        ]),
      )
      rows = ids.map((id) => byId.get(id)).filter((r): r is TaskPageRow => r !== undefined)
    }
    const items = rows.map((r) => {
      const src = caller(r)
      return {
        id: r.id,
        agent: r.agent,
        owner: r.owner,
        contextId: r.context,
        state: r.state,
        updated: new Date(r.updated).toISOString(),
        status: r.status ?? r.state,
        message: taskSummary(textOf(r.messageParts ? { parts: JSON.parse(r.messageParts) } : undefined)),
        prompt: prompt(r),
        caller:
          src && (src.agentId || src.alias || src.nodeId)
            ? {
                agentId: src.agentId ?? null,
                alias: src.alias ?? null,
                nodeId: src.nodeId ?? null,
                ...(src.assurance === 'local-assistant' || src.assurance === 'node-assistant' ? { assurance: src.assurance } : {}),
              }
            : null,
        model: r.model,
      }
    })
    return { total, items }
  }
  /** 按 agent+state 聚合 sinceMs（毫秒，与 updated 列同单位）之后更新的任务数。 */
  taskStatsSince(sinceMs: number): Map<string, Record<string, number>> {
    const rows = this.db.prepare('SELECT agent,state,count(*) n FROM tasks WHERE updated>=? GROUP BY agent,state').all(sinceMs) as {
      agent: string
      state: string
      n: number
    }[]
    const stats = new Map<string, Record<string, number>>()
    for (const row of rows) {
      let byState = stats.get(row.agent)
      if (!byState) {
        byState = {}
        stats.set(row.agent, byState)
      }
      byState[row.state] = row.n
    }
    return stats
  }
  list(agent: string, owner: string, p: ListParams = {}) {
    const pageSize = integer(p.pageSize, 50, 1, 100)
    integer(p.historyLength, 100, 0, 1000)
    ensure(p.includeArtifacts === undefined || typeof p.includeArtifacts === 'boolean', 'includeArtifacts must be boolean')
    if (p.status !== undefined) ensure(Object.values(S).includes(p.status), 'Invalid task status')
    if (p.contextId !== undefined) ensure(typeof p.contextId === 'string', 'Invalid contextId')
    const after = p.statusTimestampAfter === undefined ? null : Date.parse(p.statusTimestampAfter)
    if (after !== null) ensure(typeof p.statusTimestampAfter === 'string' && Number.isFinite(after), 'Invalid timestamp')
    const scope = digest({
      agent,
      owner,
      context: p.contextId,
      status: p.status,
      after,
      includeArtifacts: p.includeArtifacts ?? false,
      historyLength: p.historyLength ?? 100,
    })
    const conditions = ['agent=?', 'owner=?'],
      args: (string | number)[] = [agent, owner]
    if (p.contextId !== undefined) {
      conditions.push('context=?')
      args.push(p.contextId)
    }
    if (p.status !== undefined) {
      conditions.push('state=?')
      args.push(p.status)
    }
    if (after !== null) {
      conditions.push('updated>=?')
      args.push(after)
    }
    const where = conditions.join(' AND ')
    const totalSize = (this.db.prepare(`SELECT count(*) n FROM tasks WHERE ${where}`).get(...args) as CountRow).n
    if (p.pageToken) {
      const c = cursorDecode(this.secret, p.pageToken, scope)
      ensure(Number.isSafeInteger(c.updated) && typeof c.id === 'string', 'Invalid cursor')
      conditions.push('(updated<? OR (updated=? AND id<?))')
      args.push(c.updated as number, c.updated as number, c.id as string)
    }
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE ${conditions.join(' AND ')} ORDER BY updated DESC,id DESC LIMIT ?`)
      .all(...args, pageSize + 1) as TaskRow[]
    const page = rows.slice(0, pageSize),
      last = page.at(-1)
    return {
      tasks: page.map((r) => taskView(JSON.parse(r.value), p.historyLength, p.includeArtifacts === true)),
      pageSize,
      totalSize,
      nextPageToken: rows.length > pageSize ? cursorEncode(this.secret, { scope, updated: last?.updated, id: last?.id }) : '',
    }
  }
  close(): void {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
  }
}
