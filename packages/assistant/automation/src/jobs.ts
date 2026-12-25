/** 定时任务定义：整份存为一个文档，每次写入另存一个版本。校验失败整份拒绝，错误带字段路径。 */

import { ensure, MeshError, object } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { latestAtOrBefore, type ParsedRule, parseRrule } from './rrule.ts'

type Loose = Record<string, any>

export const JOBS_BUCKET = 'automation-jobs'
export const JOB_VERSIONS_BUCKET = 'automation-jobs-versions'
export const JOB_STATE_BUCKET = 'automation-job-state'

export interface ExecStep {
  node: string
  command: string
  cwd?: string
  timeoutMs?: number
}

export interface ProgramRun extends ExecStep {
  commit?: ExecStep
}

export interface DelegateRun {
  collect?: ExecStep
  commit?: ExecStep
  promptFiles?: { node: string; path: string }[]
  instructions?: string
  maxChars?: number
  mustEndWith?: string
  body?: 'model' | 'materials'
  header?: string
  to: string
  text?: string
  model?: { id: string; provider?: string; effort?: string }
  timeoutMs?: number
}

export interface AssistantRun {
  text: string
}

export interface Job {
  id: string
  title: string
  rrule: string
  enabled: boolean
  kind: 'program' | 'delegate' | 'assistant'
  mutating: boolean
  timeoutMs: number
  misfireGraceMs: number
  run: ProgramRun | DelegateRun | AssistantRun
  deliver?: {
    /** 正常结果发到哪里：群和收件箱。空数组表示只写通知记录。紧急的和失败一律进收件箱。 */
    channels: string[]
    format: 'plain' | 'markdown'
    urgency: 'normal' | 'urgent'
    source?: string
    onFailure: 'deliver' | 'silent'
  }
}

export interface JobsDoc {
  version: number
  jobs: Job[]
  updatedAt: string
  updatedBy: string
  note?: string
}

export interface JobState {
  lastSlot: number | null
  enabledAt: number
}

const JOB_KEYS = new Set(['id', 'title', 'rrule', 'enabled', 'kind', 'mutating', 'timeoutMs', 'misfireGraceMs', 'run', 'deliver'])
const STEP_KEYS = new Set(['node', 'command', 'cwd', 'timeoutMs'])
const DELEGATE_KEYS = new Set([
  'to',
  'text',
  'model',
  'timeoutMs',
  'commit',
  'collect',
  'promptFiles',
  'instructions',
  'maxChars',
  'mustEndWith',
  'body',
  'header',
])
const ASSISTANT_KEYS = new Set(['text'])
const DELIVER_KEYS = new Set(['channels', 'format', 'urgency', 'source', 'onFailure'])

const fail = (path: string, message: string): never => {
  throw new MeshError(-32602, `${path}: ${message}`)
}

function onlyKeys(value: Loose, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail(`${path}.${key}`, 'is not a supported field')
}

function text(value: unknown, path: string, max: number, min = 1): string {
  if (typeof value !== 'string' || [...value].length < min || [...value].length > max) fail(path, `must be a string of ${min}..${max} characters`)
  return value as string
}

function int(value: unknown, path: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(path, `must be an integer ${min}..${max}`)
  return value as number
}

function bool(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') fail(path, 'must be a boolean')
  return value as boolean
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[], fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback
  if (!allowed.includes(value as T)) fail(path, `must be one of ${allowed.join(', ')}`)
  return value as T
}

function step(value: unknown, path: string): ExecStep {
  if (!object(value)) fail(path, 'must be an object')
  const v = value as Loose
  onlyKeys(v, STEP_KEYS, path)
  const out: ExecStep = { node: text(v.node, `${path}.node`, 128), command: text(v.command, `${path}.command`, 32768) }
  if (!out.command.trim()) fail(`${path}.command`, 'must not be blank')
  if (v.cwd !== undefined) {
    out.cwd = text(v.cwd, `${path}.cwd`, 1024)
    if (!out.cwd.startsWith('/')) fail(`${path}.cwd`, 'must be an absolute path')
  }
  if (v.timeoutMs !== undefined) out.timeoutMs = int(v.timeoutMs, `${path}.timeoutMs`, 0, 1000, 600000)
  return out
}

/** channels 是本节点可以投递的渠道。 */
export function validateJob(value: unknown, path: string, channels: readonly string[]): Job {
  if (!object(value)) fail(path, 'must be an object')
  const v = value as Loose
  onlyKeys(v, JOB_KEYS, path)
  const id = v.id
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) fail(`${path}.id`, 'must match ^[a-z0-9][a-z0-9-]{0,63}$')
  const title = text(v.title, `${path}.title`, 120)
  const rrule = text(v.rrule, `${path}.rrule`, 2000)
  try {
    parseRrule(rrule)
  } catch (e: any) {
    fail(`${path}.rrule`, String(e?.message ?? e))
  }
  const kind = oneOf(v.kind, `${path}.kind`, ['program', 'delegate', 'assistant'] as const)
  const job: Job = {
    id: id as string,
    title,
    rrule: rrule.trim(),
    enabled: bool(v.enabled, `${path}.enabled`, false),
    kind,
    mutating: bool(v.mutating, `${path}.mutating`, false),
    timeoutMs: int(v.timeoutMs, `${path}.timeoutMs`, 900000, 10000, 7200000),
    misfireGraceMs: int(v.misfireGraceMs, `${path}.misfireGraceMs`, 1800000, 0, 86400000),
    run: undefined as unknown as Job['run'],
  }
  if (kind === 'assistant' && job.mutating) fail(`${path}.mutating`, 'must be false for assistant jobs')
  const runPath = `${path}.run`
  if (!object(v.run)) fail(runPath, 'must be an object')
  const r = v.run as Loose
  if (kind === 'program') {
    const { commit, ...command } = r
    const run: ProgramRun = step(command, runPath)
    if (commit !== undefined) run.commit = step(commit, `${runPath}.commit`)
    job.run = run
  } else if (kind === 'delegate') {
    onlyKeys(r, DELEGATE_KEYS, runPath)
    const run: DelegateRun = { to: text(r.to, `${runPath}.to`, 128) }
    if (r.text !== undefined) run.text = text(r.text, `${runPath}.text`, 131072)
    if (r.collect !== undefined) run.collect = step(r.collect, `${runPath}.collect`)
    if (!run.text && !run.collect && !r.instructions && !r.promptFiles?.length) fail(runPath, 'requires text, collect, instructions or promptFiles')
    if (r.body !== undefined || run.collect) run.body = oneOf(r.body, `${runPath}.body`, ['model', 'materials'] as const, 'model')
    if (run.body === 'materials' && !run.collect) fail(runPath, 'materials requires collect')
    if (r.maxChars !== undefined || run.collect) run.maxChars = int(r.maxChars, `${runPath}.maxChars`, 4000, 1, 20000)
    if (r.commit !== undefined) run.commit = step(r.commit, `${runPath}.commit`)
    if (r.promptFiles !== undefined) {
      if (!Array.isArray(r.promptFiles) || r.promptFiles.length > 10) fail(`${runPath}.promptFiles`, 'must be an array of at most 10 entries')
      run.promptFiles = (r.promptFiles as unknown[]).map((entry, i) => {
        const at = `${runPath}.promptFiles[${i}]`
        if (!object(entry)) fail(at, 'must be an object')
        onlyKeys(entry as Loose, new Set(['node', 'path']), at)
        const file = text((entry as Loose).path, `${at}.path`, 1024)
        if (!file.startsWith('/')) fail(`${at}.path`, 'must be an absolute path')
        return { node: text((entry as Loose).node, `${at}.node`, 128), path: file }
      })
    }
    if (r.instructions !== undefined) run.instructions = text(r.instructions, `${runPath}.instructions`, 20000)
    if (r.mustEndWith !== undefined) run.mustEndWith = text(r.mustEndWith, `${runPath}.mustEndWith`, 200)
    if (r.header !== undefined) run.header = text(r.header, `${runPath}.header`, 200)
    if (r.to === 'auto' || String(r.to).startsWith('auto:')) fail(`${runPath}.to`, 'must name a concrete NODE/AGENT')
    if (r.model !== undefined) {
      if (!object(r.model)) fail(`${runPath}.model`, 'must be an object')
      const m = r.model as Loose
      onlyKeys(m, new Set(['id', 'provider', 'effort']), `${runPath}.model`)
      run.model = { id: text(m.id, `${runPath}.model.id`, 256) }
      if (m.provider !== undefined) run.model.provider = text(m.provider, `${runPath}.model.provider`, 128)
      if (m.effort !== undefined) run.model.effort = text(m.effort, `${runPath}.model.effort`, 32)
    }
    if (r.timeoutMs !== undefined) run.timeoutMs = int(r.timeoutMs, `${runPath}.timeoutMs`, 0, 10000, 7200000)
    job.run = run
  } else if (kind === 'assistant') {
    onlyKeys(r, ASSISTANT_KEYS, runPath)
    const content = text(r.text, `${runPath}.text`, 2000)
    if (!content.trim()) fail(`${runPath}.text`, 'must not be blank')
    job.run = { text: content }
  }
  if (kind === 'assistant') {
    if (v.deliver !== undefined) fail(`${path}.deliver`, 'is not allowed for assistant jobs')
  } else {
    const dPath = `${path}.deliver`
    if (!object(v.deliver)) fail(dPath, 'must be an object')
    const d = v.deliver as Loose
    onlyKeys(d, DELIVER_KEYS, dPath)
    if (!Array.isArray(d.channels)) fail(`${dPath}.channels`, 'must be an array (use [] to only write Mesh notices)')
    const requested = new Set((d.channels as unknown[]).map((c, i) => oneOf(c, `${dPath}.channels[${i}]`, channels)))
    job.deliver = {
      channels: channels.filter((c) => requested.has(c)),
      format: oneOf(d.format, `${dPath}.format`, ['plain', 'markdown'] as const, job.kind === 'program' ? 'plain' : 'markdown'),
      urgency: oneOf(d.urgency, `${dPath}.urgency`, ['normal', 'urgent'] as const, 'normal'),
      onFailure: oneOf(d.onFailure, `${dPath}.onFailure`, ['deliver', 'silent'] as const, 'deliver'),
      ...(d.source !== undefined ? { source: text(d.source, `${dPath}.source`, 120) } : {}),
    }
  }
  return job
}

/** 校验整份任务数组：id 唯一；任一错误整体拒绝。 */
export function validateJobs(value: unknown, channels: readonly string[]): Job[] {
  ensure(Array.isArray(value), 'jobs must be an array')
  ensure((value as unknown[]).length <= 200, 'jobs must have at most 200 entries')
  const seen = new Set<string>()
  return (value as unknown[]).map((entry, i) => {
    const job = validateJob(entry, `jobs[${i}]`, channels)
    if (seen.has(job.id)) fail(`jobs[${i}].id`, `duplicate id "${job.id}"`)
    seen.add(job.id)
    return job
  })
}

const ruleCache = new Map<string, ParsedRule>()

/** 解析并缓存 rrule（同一文本复用同一 ParsedRule）。 */
export function ruleOf(job: Pick<Job, 'rrule'>): ParsedRule {
  let rule = ruleCache.get(job.rrule)
  if (!rule) {
    rule = parseRrule(job.rrule)
    if (ruleCache.size > 500) ruleCache.clear()
    ruleCache.set(job.rrule, rule)
  }
  return rule
}

export interface JobsPorts {
  store: Pick<Store, 'get' | 'put' | 'all' | 'tx'>
  now: () => number
  /** 本节点可以投递的渠道。 */
  channels: readonly string[]
}

export interface WriteResult {
  version: number
  updatedAt: string
  unchanged?: boolean
}

export class JobsService {
  readonly #ports: JobsPorts

  constructor(ports: JobsPorts) {
    this.#ports = ports
  }

  current(): JobsDoc | undefined {
    return this.#ports.store.get(JOBS_BUCKET, 'current') as JobsDoc | undefined
  }

  jobs(): Job[] {
    return this.current()?.jobs ?? []
  }

  job(id: unknown): Job {
    ensure(typeof id === 'string' && id.length > 0 && id.length <= 64, 'id: invalid string')
    const job = this.jobs().find((j) => j.id === id)
    if (!job) throw new MeshError(-32001, 'Job not found')
    return job
  }

  state(id: string): JobState | undefined {
    return this.#ports.store.get(JOB_STATE_BUCKET, id) as JobState | undefined
  }

  putState(id: string, state: JobState): void {
    this.#ports.store.put(JOB_STATE_BUCKET, id, state)
  }

  history(): { items: Omit<JobsDoc, 'jobs'>[] } {
    const docs = (this.#ports.store.all(JOB_VERSIONS_BUCKET) as JobsDoc[]).sort((a, b) => b.version - a.version)
    return {
      items: docs.map(({ jobs, ...rest }) => ({ ...rest, jobCount: jobs.length })),
    }
  }

  /** 整份替换。 */
  async set(jobs: unknown, options: { by: string; note?: unknown }): Promise<WriteResult> {
    const next = validateJobs(jobs, this.#ports.channels)
    const note = options.note === undefined ? undefined : text(options.note, 'note', 500)
    return this.#write(next, options.by, note)
  }

  /** 只改名称、时间和助理定时任务的正文，其余定义不动。 */
  async edit(id: unknown, patch: { title?: unknown; rrule?: unknown; text?: unknown }, options: { by: string }): Promise<WriteResult> {
    const job = this.job(id)
    const doc = this.current() as JobsDoc
    ensure(patch.text === undefined || job.kind === 'assistant', '只有助理的定时任务能改内容')
    const next = validateJob(
      {
        ...job,
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.rrule === undefined ? {} : { rrule: patch.rrule }),
        ...(patch.text === undefined ? {} : { run: { text: patch.text } }),
      },
      'job',
      this.#ports.channels,
    )
    return this.#write(
      doc.jobs.map((j) => (j.id === job.id ? next : j)),
      options.by,
      `edit ${job.id}`,
    )
  }

  async enable(id: unknown, options: { by: string }): Promise<WriteResult> {
    const job = this.job(id)
    const doc = this.current() as JobsDoc
    if (job.enabled) return { version: doc.version, updatedAt: doc.updatedAt, unchanged: true }
    const next = doc.jobs.map((j) => (j.id === job.id ? validateJob({ ...j, enabled: true }, 'job', this.#ports.channels) : j))
    return this.#write(next, options.by, `enable ${job.id}`)
  }

  async disable(id: unknown, options: { by: string }): Promise<WriteResult> {
    const job = this.job(id)
    const doc = this.current() as JobsDoc
    if (!job.enabled) return { version: doc.version, updatedAt: doc.updatedAt, unchanged: true }
    const next = doc.jobs.map((j) => (j.id === job.id ? { ...j, enabled: false } : j))
    return this.#write(next, options.by, `disable ${job.id}`)
  }

  async rollback(version: unknown, options: { by: string }): Promise<WriteResult> {
    ensure(Number.isSafeInteger(version) && (version as number) >= 1, 'version must be a positive integer')
    const snap = this.#ports.store.get(JOB_VERSIONS_BUCKET, String(version)) as JobsDoc | undefined
    if (!snap) throw new MeshError(-32001, 'Job definitions version not found')
    const next = validateJobs(snap.jobs, this.#ports.channels)
    return this.#write(next, options.by, `rollback to v${version}`)
  }

  #write(jobs: Job[], by: string, note?: string): WriteResult {
    const prev = this.current()
    const before = new Map((prev?.jobs ?? []).map((j) => [j.id, j]))
    const version = (prev?.version ?? 0) + 1
    const now = this.#ports.now()
    const updatedAt = new Date(now).toISOString()
    const doc: JobsDoc = { version, jobs, updatedAt, updatedBy: by, ...(note !== undefined ? { note } : {}) }
    this.#ports.store.tx(() => {
      this.#ports.store.put(JOB_VERSIONS_BUCKET, String(version), doc)
      this.#ports.store.put(JOBS_BUCKET, 'current', doc)
      // 新启用或启用中改了 rrule 的任务：进度从当前时刻重算，保证不触发过去的时隙。
      for (const job of jobs) {
        const old = before.get(job.id)
        if (job.enabled && (!old?.enabled || old.rrule !== job.rrule || !this.state(job.id)))
          this.putState(job.id, { lastSlot: latestAtOrBefore(ruleOf(job), now), enabledAt: now })
      }
    })
    return { version, updatedAt }
  }
}
