import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BUILTIN_MCP, MCP_NAME, type McpConfig, type McpEntry } from '@agent-mesh/contracts/mcp-config'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure, reasonOf } from '@agent-mesh/kernel/errors'
import { entryFingerprint, packageDrifted, packageFingerprint } from '../shared/fingerprint.ts'
import { auditInstall } from '../shared/install-audit.ts'
import { matchesNode, matchesTarget } from '../shared/scope.ts'
import { repairSecretFiles, SECRET_FILE, writePackageFile } from '../shared/secret-file.ts'
import { readIndex } from '../shared/snapshots.ts'
import type { McpLibrary } from './library.ts'
import { DEFINITION, defaultNodeDir, hostTransport, isRelayed, launchEntry, MANIFEST } from './package.ts'

type Loose = Record<string, any>
type Reason = 'deleted' | 'scope-mismatch' | 'agent-removed'
type Failure = { key: string; target: string; name: string; status: 'failed' | 'unsupported'; error?: string; failedAt: string }
type Install = { version: string; installedHash: string; entryHash?: string; distributedAt: string; drifted?: boolean; retryMissing?: boolean; builtin?: true }
type RecordRow = Install & { key: string; name: string; agent: string }
type Location = { name: string; target: string; path: string }
type Synced = Location & { version: string; status: 'synced' }
type Skipped = Location & { status: 'drifted' | 'skipped-unmanaged' | 'unsupported' | 'failed'; error?: string }
type Removed = Location & { reason: Reason }
type Result = { distributed: Synced[]; undistributed: Removed[]; skipped: Skipped[] }
type Target = { agent: string; path: (name: string) => string; eligible: (summary: Loose) => boolean; native?: McpConfig; builtin?: McpEntry }
type Request = { name: string; target?: unknown }

const BUCKET = 'mcp-installations'
// 分发失败（含 unsupported）按「目标/名称」记下最近一次原因，成功或移除时清掉；列表与控制台据此标红，失败不再静默。
const FAILURES = 'mcp-distribution-failures'
const NODE = '*'
const MISSING = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const rowKey = (agent: string, name: string) => `${agent}/${name}`

function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => MCP_NAME.test(name))
  } catch (error) {
    if (!MISSING(error)) throw error
    return []
  }
}

function nodeFingerprint(dir: string, files: unknown) {
  return packageFingerprint(dir, files, {
    main: DEFINITION,
    manifest: MANIFEST,
    maxFiles: 2,
    safeRel(file) {
      ensure(file === DEFINITION || file === SECRET_FILE, 'Invalid MCP package file')
      return file
    },
  })
}

function nodeInstall(dir: string): (Install & { contentHash: string; files: string[] }) | undefined {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined
  const meta = readIndex(dir, MANIFEST)
  return meta?.installedHash ? (meta as ReturnType<typeof nodeInstall>) : undefined
}

export class McpDistribution {
  #tail = Promise.resolve<unknown>(undefined)

  constructor(readonly lib: McpLibrary) {}
  get nodeId() {
    return this.lib.c.nodeId
  }
  get alias() {
    return this.lib.c.alias
  }
  get nodeDir(): string {
    return this.lib.c.mcp?.nodeDir ?? defaultNodeDir()
  }
  #targetId(agent: string) {
    return `${this.alias || this.nodeId}/${agent}`
  }

  #records(): RecordRow[] {
    return this.lib.s.all(BUCKET) as RecordRow[]
  }
  #pruneRemovedAgents(records: RecordRow[], result: Result): RecordRow[] {
    const agents = this.lib.c.agents
    if (!agents) return records
    const removed = new Map<string, Location>()
    const active = records.filter((record) => {
      if (Object.hasOwn(agents, record.agent)) return true
      const target = this.#targetId(record.agent)
      removed.set(rowKey(target, record.name), { name: record.name, target, path: record.name })
      this.lib.s.del(BUCKET, record.key)
      return false
    })
    const localPrefix = this.#targetId('')
    for (const failure of this.lib.s.all(FAILURES) as Failure[]) {
      if (!failure.target.startsWith(localPrefix)) continue
      const agent = failure.target.slice(localPrefix.length)
      if (agent === NODE || Object.hasOwn(agents, agent)) continue
      removed.set(failure.key, { name: failure.name, target: failure.target, path: failure.name })
      this.lib.s.del(FAILURES, failure.key)
    }
    for (const location of removed.values()) this.#removed(location, 'agent-removed', result)
    return active
  }

  #targets(records: RecordRow[]): Target[] {
    const agents = new Set<string>(this.lib.c.mcp?.targets ?? [])
    return [
      {
        agent: NODE,
        path: (name) => join(this.nodeDir, name),
        eligible: (summary) => matchesNode(summary, this.nodeId, this.alias),
      },
      ...[...new Set([...agents, ...records.map((r) => r.agent)])].map((agent): Target => {
        const native = this.lib.targetConfig(agent)
        const hostFile = native && agents.has(agent) ? this.lib.builtinHostFile(agent) : undefined
        return {
          agent,
          path: (name) => name,
          native,
          ...(hostFile ? { builtin: { transport: 'stdio', command: process.execPath, args: [this.lib.meshBin, 'mcp', '--host-file', hostFile] } } : {}),
          eligible: (summary) => agents.has(agent) && matchesTarget(summary, this.nodeId, this.alias, agent),
        }
      }),
    ]
  }

  installations() {
    const builtin = this.lib.builtin()
    const installation = (name: string, agent: string, path: string, m: Install, drifted: boolean) => ({
      name,
      ...(m.builtin && m.version === builtin?.version ? { builtinSummary: builtin } : {}),
      distribution: {
        targetAgentId: this.#targetId(agent),
        targetNodeId: this.nodeId,
        path,
        version: m.version,
        ...(m.builtin ? { builtin: true as const } : {}),
        status: drifted ? 'drifted' : 'synced',
        distributedAt: m.distributedAt,
      },
    })
    const targets = new Set(this.lib.c.mcp?.targets ?? [])
    const native: ReturnType<typeof installation>[] = this.#records()
      .filter((r) => targets.has(r.agent))
      .map((r) => installation(r.name, r.agent, r.name, r, Boolean(r.drifted)))
    for (const name of namesIn(this.nodeDir)) {
      if (name === BUILTIN_MCP) continue
      const path = join(this.nodeDir, name)
      const meta = nodeInstall(path)
      if (meta) native.push(installation(name, NODE, path, meta, packageDrifted(nodeFingerprint(path, meta.files), meta.installedHash)))
    }
    return this.#withFailures(native)
  }

  /** 把最近一次分发失败叠加到安装行上：已有安装行改成失败状态并带原因，从没装上的补一行。 */
  #withFailures<T extends { name: string; distribution: Loose }>(rows: T[]): (T | { name: string; distribution: Loose })[] {
    const failures = this.lib.s.all(FAILURES) as Failure[]
    if (!failures.length) return rows
    const byKey = new Map(failures.map((f) => [`${f.target}/${f.name}`, f]))
    const seen = new Set<string>()
    const out: (T | { name: string; distribution: Loose })[] = rows.map((row) => {
      const key = `${row.distribution.targetAgentId}/${row.name}`
      const failure = byKey.get(key)
      if (!failure) return row
      seen.add(key)
      return {
        ...row,
        distribution: { ...row.distribution, status: failure.status, ...(failure.error ? { error: failure.error } : {}), failedAt: failure.failedAt },
      }
    })
    for (const [key, f] of byKey) {
      if (seen.has(key)) continue
      out.push({
        name: f.name,
        distribution: {
          targetAgentId: f.target,
          targetNodeId: this.nodeId,
          path: f.name,
          status: f.status,
          ...(f.error ? { error: f.error } : {}),
          failedAt: f.failedAt,
        },
      })
    }
    return out
  }

  /** 按本轮结果更新失败记录：失败、unsupported 记下；装上或移除的清掉。 */
  #recordOutcome(result: Result) {
    const at = now()
    for (const s of result.skipped) {
      if ((s.status !== 'failed' && s.status !== 'unsupported') || s.name === '*') continue
      const key = `${s.target}/${s.name}`
      this.lib.s.put(FAILURES, key, { key, target: s.target, name: s.name, status: s.status, ...(s.error ? { error: s.error } : {}), failedAt: at })
    }
    for (const done of [...result.distributed, ...result.undistributed]) this.lib.s.del(FAILURES, `${done.target}/${done.name}`)
  }

  sync(): Promise<Result> {
    return this.#enqueue(() => this.#sync())
  }

  async reinstall(name: string, target?: unknown) {
    const { distributed, undistributed, skipped } = await this.#enqueue(() => this.#sync({ name, target }))
    return {
      reinstalled: distributed.map(({ target, path, version }) => ({ target, path, version })),
      removed: undistributed.map(({ target, path, reason }) => ({ target, path, reason })),
      skipped: skipped.map(({ target, path, error }) => ({ target, path, ...(error ? { error } : {}) })),
    }
  }

  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run)
    this.#tail = next.catch(() => {})
    return next
  }

  async #sync(request?: Request): Promise<Result> {
    const result: Result = { distributed: [], undistributed: [], skipped: [] }
    const recorded = this.#records()
    const records = request ? recorded : this.#pruneRemovedAgents(recorded, result)
    let targets = this.#targets(records)
    if (request?.target !== undefined) {
      const available = targets.map((t) => this.#targetId(t.agent))
      targets = targets.filter((t) => this.#targetId(t.agent) === request.target)
      ensure(targets.length, `Invalid target. Available local targets: ${available.join(', ')}`)
    }
    let builtinOnly = request?.name === BUILTIN_MCP
    let sharedFailure: { error: unknown } | undefined
    const { items } = builtinOnly
      ? { items: [] }
      : await this.lib.listShared().catch((error) => {
          if (request) throw error
          sharedFailure = { error }
          builtinOnly = true
          return { items: [] }
        })
    if (builtinOnly) targets = targets.filter((t) => t.agent !== NODE && (t.builtin || records.some((r) => r.agent === t.agent && r.builtin)))
    const packages = new Map<string, ReturnType<McpLibrary['distributionPackage']>>()
    const getPackage = (summary: Loose) => {
      if (!packages.has(summary.name)) packages.set(summary.name, this.lib.distributionPackage(summary.name, summary.version))
      return packages.get(summary.name)!
    }
    const byName = new Map(items.filter((item) => item.name !== BUILTIN_MCP).map((item) => [item.name, item]))
    for (const target of targets) {
      try {
        if (target.agent === NODE) {
          await this.#syncNode(target, byName, getPackage, result, request)
        } else {
          await this.#syncNative(
            target,
            records.filter((r) => r.agent === target.agent),
            byName,
            getPackage,
            result,
            request,
            builtinOnly,
          )
        }
      } catch (error) {
        // 整个目标都失败（例如宿主 CLI 拉不起来：spawn claude ENOENT）：按本应装上的每个 MCP 各记一条，失败可见。
        const names = request ? [request.name] : [...byName.values()].filter((summary) => target.eligible(summary)).map((summary) => summary.name)
        for (const name of names.length ? names : ['*']) {
          result.skipped.push({
            name,
            target: this.#targetId(target.agent),
            path: target.path(name === '*' ? '' : name),
            status: 'failed',
            error: reasonOf(error),
          })
        }
      }
    }
    this.#recordOutcome(result)
    if (sharedFailure) throw sharedFailure.error
    return result
  }

  async #syncNode(
    target: Target,
    shared: Map<string, Loose>,
    getPackage: (summary: Loose) => ReturnType<McpLibrary['distributionPackage']>,
    result: Result,
    request?: Request,
  ) {
    const names = request ? [request.name] : new Set([...shared.keys(), ...namesIn(this.nodeDir)])
    for (const name of names) {
      if (name === BUILTIN_MCP) continue
      const path = target.path(name)
      const location = { name, target: this.#targetId(target.agent), path }
      try {
        const summary = shared.get(name)
        const eligible = summary && target.eligible(summary)
        const exists = Boolean(lstatSync(path, { throwIfNoEntry: false }))
        const meta = nodeInstall(path)
        if (exists && !meta) {
          if (eligible || request) result.skipped.push({ ...location, status: 'skipped-unmanaged' })
          continue
        }
        if (!exists && request && !eligible) continue
        if (meta) repairSecretFiles(path, 0)
        if (!request && meta && packageDrifted(nodeFingerprint(path, meta.files), meta.installedHash)) {
          result.skipped.push({ ...location, status: 'drifted' })
          continue
        }
        if (!eligible) {
          if (meta) {
            rmSync(path, { recursive: true, force: true })
            this.#removed(location, summary ? 'scope-mismatch' : 'deleted', result)
          }
          continue
        }
        const { definition, secret } = await getPackage(summary)
        const contentHash = entryFingerprint([definition, secret])
        if (request || meta?.contentHash !== contentHash) {
          this.#writeNode(location, definition, secret, contentHash)
          this.#audit(location, { version: summary.version, reinstall: Boolean(request) })
        }
        result.distributed.push({ ...location, version: summary.version, status: 'synced' })
      } catch (error) {
        result.skipped.push({ ...location, status: 'failed', error: reasonOf(error) })
      }
    }
  }

  #writeNode(
    location: Location,
    definition: Awaited<ReturnType<McpLibrary['distributionPackage']>>['definition'],
    secret: string | undefined,
    contentHash: string,
  ) {
    const temporary = `${location.path}.tmp-${randomBytes(4).toString('hex')}`
    const backup = `${temporary}.old`
    let backedUp = false
    try {
      mkdirSync(temporary, { recursive: true, mode: 0o700 })
      const files = [DEFINITION]
      writePackageFile(join(temporary, DEFINITION), JSON.stringify(definition, null, 2))
      if (secret !== undefined) {
        writePackageFile(join(temporary, SECRET_FILE), secret)
        files.push(SECRET_FILE)
      }
      const fingerprint = nodeFingerprint(temporary, files)
      ensure(fingerprint?.complete, 'Invalid MCP replica file list')
      writePackageFile(
        join(temporary, MANIFEST),
        JSON.stringify(
          {
            version: definition.version,
            ...location,
            'agentMesh-meshId': definition['agentMesh-meshId'],
            'agentMesh-agentId': definition['agentMesh-agentId'],
            contentHash,
            files,
            installedHash: fingerprint!.hash,
            distributedAt: now(),
          },
          null,
          2,
        ),
      )
      if (existsSync(location.path)) {
        renameSync(location.path, backup)
        backedUp = true
      }
      try {
        renameSync(temporary, location.path)
      } catch (error) {
        if (backedUp) renameSync(backup, location.path)
        throw error
      }
      if (backedUp) rmSync(backup, { recursive: true, force: true })
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  }

  async #syncNative(
    target: Target,
    records: RecordRow[],
    shared: Map<string, Loose>,
    getPackage: (summary: Loose) => ReturnType<McpLibrary['distributionPackage']>,
    result: Result,
    request?: Request,
    builtinOnly = false,
  ) {
    ensure(target.native, 'MCP configuration is unavailable for this target')
    const driver = target.native!
    const owned = new Map(records.map((r) => [r.name, r]))
    const builtin = target.builtin ? { name: BUILTIN_MCP, transport: target.builtin.transport, version: this.lib.productVersion } : undefined
    const desired = (name: string) => {
      if (name === BUILTIN_MCP) return builtin
      const summary = shared.get(name)
      return summary && target.eligible(summary) ? summary : undefined
    }
    const names = builtinOnly ? [BUILTIN_MCP] : request ? [request.name] : new Set([...shared.keys(), ...owned.keys(), ...(builtin ? [BUILTIN_MCP] : [])])
    if (![...names].some((name) => owned.has(name) || desired(name))) return
    const entries = await driver.list()
    for (const name of names) {
      const summary = desired(name)
      const location = { name, target: this.#targetId(target.agent), path: target.path(name) }
      const record = owned.get(name)
      const current = entries.get(name)
      const hash = current === undefined ? undefined : entryFingerprint(current)
      const key = rowKey(target.agent, name)
      try {
        if (!record && hash !== undefined) {
          if (summary || request) result.skipped.push({ ...location, status: 'skipped-unmanaged' })
          continue
        }
        // reinstall 遇到从没装上的目标：在范围内就照常安装。
        if (!record && request && !summary) continue
        if (!request && record && record.installedHash !== hash && !(hash === undefined && record.retryMissing)) {
          if (!record.drifted) this.lib.s.put(BUCKET, key, { ...record, drifted: true })
          result.skipped.push({ ...location, status: 'drifted' })
          continue
        }
        if (!summary) {
          if (record) {
            if (hash !== undefined) await driver.remove(name)
            this.lib.s.del(BUCKET, key)
            this.#removed(location, name === BUILTIN_MCP || shared.has(name) ? 'scope-mismatch' : 'deleted', result)
          }
          continue
        }
        const isBuiltin = name === BUILTIN_MCP
        // 认证类 http MCP 在宿主里写成 mcp-run 转发条目，需要该 Agent 的身份文件；没有就不能装。
        const relayed = !isBuiltin && isRelayed(summary as { transport: 'http' | 'stdio'; auth?: unknown })
        const hostFile = relayed ? this.lib.relayHostFile(target.agent) : undefined
        if (!driver.transports.includes(isBuiltin ? summary.transport : hostTransport(summary)) || (relayed && !hostFile)) {
          result.skipped.push({ ...location, status: 'unsupported' })
          continue
        }
        const entry = isBuiltin ? target.builtin! : launchEntry((await getPackage(summary)).definition, this.nodeDir, this.lib.meshBin, hostFile)
        const desiredHash = entryFingerprint(entry)
        if (!isBuiltin && !relayed && entry.transport === 'stdio' && !nodeInstall(join(this.nodeDir, name))) {
          throw new Error('MCP node replica is unavailable')
        }
        // entryHash：想写入的条目，判断定义是否变了；installedHash：写入后从宿主读回的条目，判断漂移。
        // 两者分开记，宿主读回时多带字段或改写形状也不会被误判为漂移。
        const changed = Boolean(request) || !record || record.entryHash !== desiredHash || hash === undefined
        let installedHash = hash
        if (changed) {
          try {
            await driver.apply(name, entry)
          } catch (error) {
            if (record && !(await driver.list().catch(() => new Map([[name, current]]))).has(name)) {
              this.lib.s.put(BUCKET, key, { ...record, retryMissing: true })
            }
            throw error
          }
          const written = (await driver.list()).get(name)
          ensure(written !== undefined, 'MCP entry is missing after write')
          installedHash = entryFingerprint(written)
        }
        if (changed || record?.version !== summary.version || record?.drifted || Boolean(record?.builtin) !== isBuiltin) {
          this.lib.s.put(BUCKET, key, {
            name,
            agent: target.agent,
            version: summary.version,
            ...(isBuiltin ? { builtin: true } : {}),
            entryHash: desiredHash,
            installedHash,
            distributedAt: now(),
          })
          if (changed || record?.version !== summary.version) this.#audit(location, { version: summary.version, reinstall: Boolean(request) })
        }
        result.distributed.push({ ...location, version: summary.version, status: 'synced' })
      } catch (error) {
        result.skipped.push({ ...location, status: 'failed', error: reasonOf(error) })
      }
    }
  }

  #audit(location: Location, change: { version: string; reinstall: boolean } | { reason: Reason }) {
    auditInstall(
      this.lib.s,
      'mcp_audit',
      this.lib.refOf(location.name),
      {
        name: location.name,
        targetNodeId: this.nodeId,
        targetAgentId: location.target,
        targetPath: location.path,
      },
      change,
    )
  }

  #removed(location: Location, reason: Reason, result: Result) {
    this.#audit(location, { reason })
    result.undistributed.push({ ...location, reason })
  }
}
