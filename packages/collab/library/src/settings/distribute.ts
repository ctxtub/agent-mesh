import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure, reasonOf } from '@agent-mesh/kernel/errors'
import { auditInstall } from '../shared/install-audit.ts'
import { matchesTarget } from '../shared/scope.ts'
import type { SettingsDetail, SettingsLibrary } from './library.ts'
import { findSection, removeSection, sectionBody, setSection } from './section.ts'

const BUCKET = 'settings-installations'
const AUDIT = 'settings_audit'
const fingerprint = (body: Buffer) => createHash('sha256').update(body).digest('hex')

type Install = { key: string; agents: string[]; version?: string; hash?: string; distributedAt?: string; drifted?: boolean }
type File = { bytes: Buffer; mode?: number }
type Reason = 'deleted' | 'scope-mismatch' | 'agent-removed'
type Location = { target: string; path: string }
type Result = {
  distributed: (Location & { version: string })[]
  undistributed: (Location & { reason: Reason })[]
  skipped: (Location & { status: 'drifted' | 'failed'; error?: string })[]
}

function readFile(path: string): File {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bytes: Buffer.alloc(0) }
    throw error
  }
  try {
    const stat = fstatSync(fd)
    ensure(stat.isFile(), 'Settings path must be a regular file')
    return { bytes: readFileSync(fd), mode: stat.mode & 0o777 }
  } finally {
    closeSync(fd)
  }
}

async function replaceFile(write: typeof atomicWrite, path: string, old: File, bytes: Buffer, remove = false) {
  const unchanged = () => {
    const current = readFile(path)
    ensure(old.mode === current.mode && old.bytes.equals(current.bytes), 'Settings file changed during synchronization')
  }
  if (old.mode !== undefined) await write(`${path}.agent-mesh.bak`, old.bytes)
  if (remove) {
    unchanged()
    unlinkSync(path)
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    await write(path, bytes, { mode: old.mode, beforeRename: unchanged })
  }
}

export class SettingsDistribution {
  #tail = Promise.resolve<unknown>(undefined)
  constructor(readonly lib: SettingsLibrary) {}

  #configured() {
    return [...new Set<string>(this.lib.c.settings?.targets ?? [])].flatMap((agent) => {
      const path = this.lib.targetPath(agent)
      return path && isAbsolute(path) ? [{ agent, path }] : []
    })
  }

  #records() {
    return this.lib.s.all(BUCKET) as Install[]
  }
  #target(agent: string) {
    return `${this.lib.c.alias || this.lib.nodeId}/${agent}`
  }
  #location(agent: string, path: string) {
    return { target: this.#target(agent), path }
  }

  installations() {
    const rows = new Map<string, { agent: string; path: string; record?: Install; configured: boolean }>()
    for (const record of this.#records()) {
      for (const agent of record.agents) rows.set(agent, { agent, path: record.key, record, configured: false })
    }
    for (const { agent, path } of this.#configured()) {
      const prior = rows.get(agent)
      rows.set(agent, { agent, path, record: prior?.path === path ? prior.record : undefined, configured: true })
    }
    return [...rows.values()].map(({ agent, path, record, configured }) => ({
      agent,
      targetAgentId: this.#target(agent),
      targetNodeId: this.lib.nodeId,
      path,
      configured,
      ...(record?.version ? { version: record.version, distributedAt: record.distributedAt } : {}),
      ...(record?.drifted ? { drifted: true } : {}),
    }))
  }

  sync(target?: unknown, reinstall = false): Promise<Result> {
    const next = this.#tail.then(() => this.#sync(target, reinstall))
    this.#tail = next.catch(() => {})
    return next
  }

  async close() {
    await this.#tail
  }

  async #sync(target: unknown, reinstall: boolean): Promise<Result> {
    const result: Result = { distributed: [], undistributed: [], skipped: [] }
    const groups = new Map<string, { configured: string[]; record?: Install }>()
    for (const record of this.#records()) groups.set(record.key, { configured: [], record })
    for (const { agent, path } of this.#configured()) {
      const group = groups.get(path) ?? { configured: [] }
      group.configured.push(agent)
      groups.set(path, group)
    }
    const selected = [...groups].filter(
      ([, { configured, record }]) =>
        target === undefined ||
        [...configured, ...(record?.agents ?? [])].some((agent) => this.#target(agent) === target || `${this.lib.nodeId}/${agent}` === target),
    )
    if (target !== undefined) ensure(selected.length, 'Settings reinstall requires a configured or previously installed local target')
    if (!selected.length) return result
    if (target === undefined && this.lib.c.agents) {
      for (const [path, group] of selected) {
        const record = group.record
        if (!record) continue
        const active = record.agents.filter((agent) => Object.hasOwn(this.lib.c.agents, agent))
        if (active.length === record.agents.length) continue
        // 路径仍在使用时保留文件指纹，让接手同一路径的 Agent 能继续同步。
        if (active.length || group.configured.length) {
          group.record = { ...record, agents: active }
          this.lib.s.put(BUCKET, path, group.record)
        } else {
          group.record = undefined
          this.lib.s.del(BUCKET, path)
        }
        for (const agent of record.agents) {
          if (active.includes(agent)) continue
          const reason = 'agent-removed'
          auditInstall(this.lib.s, AUDIT, this.lib.ref, this.#auditTarget(agent, path), { reason })
          result.undistributed.push({ ...this.#location(agent, path), reason })
        }
      }
    }
    // 仅主节点明确返回空库时做删除。连接失败由调用方重试。
    const current = await this.lib.readShared()
    for (const [path, { configured, record }] of selected) {
      const agents = new Set([...configured, ...(record?.agents ?? [])])
      const eligible = current ? configured.filter((agent) => matchesTarget(current, this.lib.nodeId, this.lib.c.alias, agent)) : []
      if (!eligible.length && !record) continue
      try {
        await this.#syncFile(path, eligible, record, current, reinstall, result)
      } catch (error) {
        for (const agent of agents)
          result.skipped.push({
            ...this.#location(agent, path),
            status: 'failed',
            error: reasonOf(error),
          })
      }
    }
    return result
  }

  async #syncFile(path: string, eligible: string[], record: Install | undefined, current: SettingsDetail | undefined, reinstall: boolean, result: Result) {
    const old = readFile(path)
    const section = findSection(old.bytes)
    const hash = section.kind === 'section' ? fingerprint(section.body) : undefined
    const agents = [...new Set([...(record?.agents ?? []), ...eligible])]
    if (section.kind === 'malformed' || (!reinstall && hash !== record?.hash)) {
      if (!record?.drifted || agents.length !== record.agents.length) {
        this.lib.s.put(BUCKET, path, { ...record, agents, drifted: true })
        for (const agent of agents) this.#audit(agent, path, 'drift', { version: record?.version })
      }
      for (const agent of agents) result.skipped.push({ ...this.#location(agent, path), status: 'drifted' })
      return
    }

    if (current && eligible.length) {
      const body = sectionBody(current.text, section.newline)
      const desired = fingerprint(body)
      const written = hash !== desired || reinstall
      if (written) await replaceFile(this.lib.writeFile, path, old, setSection(old.bytes, section, body))
      const newVersion = record?.version !== current.version
      const changedTargets = !record || eligible.length !== record.agents.length || eligible.some((agent) => !record.agents.includes(agent))
      if (written || newVersion || changedTargets || record?.drifted) {
        const distributedAt = written || newVersion ? now() : (record?.distributedAt ?? now())
        this.lib.s.put(BUCKET, path, { agents: eligible, version: current.version, hash: desired, distributedAt })
      }
      for (const agent of eligible) {
        if (written || newVersion || !record?.agents.includes(agent)) {
          const entry = { version: current.version, reinstall }
          if (reinstall) this.#audit(agent, path, 'reinstall', entry)
          auditInstall(this.lib.s, AUDIT, this.lib.ref, this.#auditTarget(agent, path), entry)
        }
        result.distributed.push({ ...this.#location(agent, path), version: current.version })
      }
    } else if (record) {
      if (section.kind === 'section') {
        const remaining = removeSection(old.bytes, section)
        await replaceFile(this.lib.writeFile, path, old, remaining, !remaining.toString('utf8').trim())
      }
      this.lib.s.del(BUCKET, path)
    }
    const reason = current ? 'scope-mismatch' : 'deleted'
    for (const agent of record?.agents ?? []) {
      if (eligible.includes(agent)) continue
      if (reinstall) this.#audit(agent, path, 'reinstall', { reason })
      auditInstall(this.lib.s, AUDIT, this.lib.ref, this.#auditTarget(agent, path), { reason })
      result.undistributed.push({ ...this.#location(agent, path), reason })
    }
  }

  #auditTarget(agent: string, path: string) {
    return { name: 'global', targetNodeId: this.lib.nodeId, targetAgentId: this.#target(agent), targetPath: path }
  }

  #audit(agent: string, path: string, op: 'drift' | 'reinstall', detail: object) {
    this.lib.s.audit(AUDIT, this.lib.ref, op, { ...this.#auditTarget(agent, path), ...detail, status: op === 'drift' ? 'drifted' : 'reinstalled' })
  }
}
