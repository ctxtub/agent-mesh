/**
 * 定时任务的调度循环、运行记录和查询。
 *
 * 到点时，时隙进度与排队中的运行记录在同一个事务里提交，之后才开始执行：不会漏跑，也不会重跑。
 * 重启后，排队中的运行肯定还没有动作，补跑一次；已经开始又没有委派引用的无法判断是否生效，记为结果不明，不重跑。
 */
import type { Timers } from '@agent-mesh/host'
import type { AutomationConfig } from '@agent-mesh/infra/config'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { type AssistantRun, JOB_VERSIONS_BUCKET, type Job, JobsService, ruleOf } from './jobs.ts'
import { latestAtOrBefore, nextAfter, occurrencesBetween } from './rrule.ts'
import {
  type AssistantTurnInput,
  checkDelegate,
  clip,
  commitJob,
  executeJob,
  executorOfJob,
  publishFailure,
  REASON_CHARS,
  RUNS_BUCKET,
  type RunnerPorts,
  type RunOutcome,
  type RunRecord,
} from './runner.ts'
import { newSchedule } from './schedule.ts'

type Loose = Record<string, any>

const MISSED_DETAIL_LIMIT = 5
const SHOW_RUNS = 20
const OBSERVE_RUNS = 50
const ACTIVE: RunRecord['status'][] = ['queued', 'running']
const outsideGrace = (job: Job): string => `outside misfire grace (${job.misfireGraceMs} ms)`
const RETRYABLE = new Set(['failed', 'missed', 'uncertain', 'skipped'])

export interface AutomationPorts extends Omit<RunnerPorts, 'assistantTurn' | 'now'> {
  store: Pick<Store, 'get' | 'put' | 'all' | 'tx'>
  config: AutomationConfig
  now?: () => number
  timers?: Timers
}

export type AssistantTurn = (args: AssistantTurnInput) => Promise<unknown>

const defaultTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  },
  clear: (t) => clearTimeout(t as NodeJS.Timeout),
}

const iso = (ms: number | null | undefined) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null)

// 提交失败原因可包含命令的 stdout/stderr，与输出摘要同权限。
function visibleCommit(run: RunRecord, operator: boolean): RunRecord['commit'] {
  if (!run.commit) return null
  return operator ? run.commit : { ...run.commit, reason: null }
}

/** 任务里的正文、命令和投递配置只给 operator；宿主身份只看名称、周期和启用状态。 */
function visibleJob(job: Job, operator: boolean): Partial<Job> {
  const { id, title, kind, enabled, mutating, rrule } = job
  return operator ? job : { id, title, kind, enabled, mutating, rrule }
}

/** 宿主身份读取时去掉的正文字段。 */
function redactRun(run: RunRecord, operator: boolean): Loose {
  const { delegationSnapshot: _snapshot, ...visible } = run
  if (operator) return visible
  const { outputExcerpt: _o, ...rest } = visible
  return { ...rest, commit: visibleCommit(run, operator) }
}

export type RunPush = 'silent' | 'none' | 'channels'

/** push 说明本次运行怎么推送。 */
const queryRun = (run: RunRecord, operator: boolean, push: RunPush): Loose => ({ ...redactRun(run, operator), push })

/** 到点后已登记但没有开始的运行：开始执行前一定会先写成 running 和 startedAt，所以停在这里就是没有任何动作。 */
const notStarted = (run: RunRecord): boolean => run.status === 'queued' && run.startedAt === null && run.trigger === 'schedule'

export class AutomationService {
  readonly jobs: JobsService
  readonly #ports: AutomationPorts
  readonly #runner: RunnerPorts
  readonly #now: () => number
  readonly #timers: Timers
  #assistant?: AssistantTurn
  #timer: unknown = null
  #running = false
  #ticking: Promise<void> | null = null
  readonly #inflight = new Set<Promise<unknown>>()
  readonly #controllers = new Set<AbortController>()

  constructor({ timers = defaultTimers, now = Date.now, ...ports }: AutomationPorts) {
    this.#ports = ports
    this.#now = now
    this.#timers = timers
    this.jobs = new JobsService({ store: ports.store, now, channels: ports.notify.channels })
    this.#runner = {
      diagnose: ports.diagnose,
      exec: ports.exec,
      delegateSend: ports.delegateSend,
      delegateStatus: ports.delegateStatus,
      notify: ports.notify,
      now,
      assistantTurn: async (args) => {
        if (!this.#assistant) throw new MeshError(-32004, 'assistant disabled')
        return this.#assistant(args)
      },
    }
  }

  /** 由助理模块登记：kind 为 assistant 的任务到点时交给它，入队即算成功。 */
  setAssistant(run: AssistantTurn): void {
    this.#assistant = run
  }

  // ---- 生命周期 ----

  /** 先处理上次没有结束的运行，再起调度循环。 */
  start(): void {
    if (this.#running) return
    this.#running = true
    this.#track(this.recover().catch((e) => this.#ports.diagnose(e)))
    this.#schedule()
  }

  async close(): Promise<void> {
    this.#running = false
    if (this.#timer !== null) this.#timers.clear(this.#timer)
    this.#timer = null
    for (const c of this.#controllers) c.abort(new Error('daemon shutting down'))
    await this.#ticking
    await Promise.allSettled([...this.#inflight])
  }

  /** 等待所有在途运行结束（测试用）。 */
  async idle(): Promise<void> {
    while (this.#inflight.size || this.#ticking) {
      await this.#ticking
      await Promise.allSettled([...this.#inflight])
    }
  }

  #schedule(): void {
    if (!this.#running) return
    this.#timer = this.#timers.set(() => {
      void this.tick().finally(() => this.#schedule())
    }, this.#ports.config.tickMs)
  }

  #track<T>(p: Promise<T>): Promise<T> {
    this.#inflight.add(p)
    void p.finally(() => this.#inflight.delete(p)).catch(() => undefined)
    return p
  }

  // ---- 运行记录 ----

  #run(runId: string): RunRecord | undefined {
    return this.#ports.store.get(RUNS_BUCKET, runId) as RunRecord | undefined
  }

  #putRun(run: RunRecord): void {
    this.#ports.store.put(RUNS_BUCKET, run.runId, run)
  }

  #allRuns(): RunRecord[] {
    return this.#ports.store.all(RUNS_BUCKET) as RunRecord[]
  }

  #blank(job: Job, runId: string, slot: number | null, trigger: RunRecord['trigger'], status: RunRecord['status']): RunRecord {
    const now = this.#now()
    return {
      runId,
      jobId: job.id,
      jobVersion: this.jobs.current()?.version ?? 0,
      slot: iso(slot),
      trigger,
      status,
      createdAt: new Date(now).toISOString(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      model: null,
      executor: executorOfJob(job),
      attempts: [],
      reason: null,
      outputExcerpt: null,
      noticeId: null,
      delivery: null,
      commit: null,
      delegationRef: null,
    }
  }

  #record(job: Job, slot: number, status: 'missed' | 'skipped', reason: string): void {
    const runId = `${job.id}:${iso(slot)}`
    if (this.#run(runId)) return
    const run = this.#blank(job, runId, slot, 'schedule', status)
    run.finishedAt = run.createdAt
    run.reason = clip(reason, REASON_CHARS)
    this.#putRun(run)
  }

  #active(jobId: string): RunRecord | undefined {
    return this.#allRuns().find((r) => r.jobId === jobId && ACTIVE.includes(r.status))
  }

  #finish(run: RunRecord, outcome: RunOutcome): RunRecord {
    const next: RunRecord = { ...run, ...outcome }
    if (outcome.status !== 'running' && outcome.status !== 'queued') {
      delete next.delegationSnapshot
      next.finishedAt = new Date(this.#now()).toISOString()
    }
    this.#putRun(next)
    return next
  }

  /** 本次运行的推送方式。任务定义按运行时的版本取，后来改了也不影响旧运行的说明。 */
  #pushOf(run: RunRecord): RunPush {
    if (run.silent === true) return 'silent'
    if (run.noDeliver === true) return 'none'
    const snapshot = this.#ports.store.get(JOB_VERSIONS_BUCKET, String(run.jobVersion)) as { jobs?: Job[] } | undefined
    const job = (Array.isArray(snapshot?.jobs) ? snapshot.jobs : this.jobs.jobs()).find((j) => j.id === run.jobId)
    if (!job) return run.delivery ? 'channels' : 'none'
    return job.deliver?.channels.length ? 'channels' : 'none'
  }

  // ---- 调度 ----

  /** 启动恢复：已有委派引用的留给轮询，还没开始的留给调度补跑，其余记为结果不明并通知，不重跑。 */
  async recover(): Promise<void> {
    const stale = this.#allRuns().filter((r) => ACTIVE.includes(r.status) && !notStarted(r))
    for (const run of stale) {
      if (run.status === 'running' && run.delegationRef) continue
      const reason = 'daemon restarted during run'
      const job = this.jobs.jobs().find((j) => j.id === run.jobId)
      const base = this.#finish(run, { status: 'uncertain', reason })
      if (!job || !job.deliver) continue
      try {
        const outcome = await publishFailure(this.#runner, job, base, { status: 'uncertain', reason }, `${job.title} 结果不明：${reason}`)
        this.#putRun({ ...base, ...outcome, finishedAt: base.finishedAt })
      } catch (e) {
        this.#ports.diagnose(e)
      }
    }
  }

  /** 一次调度：单飞。 */
  tick(): Promise<void> {
    if (this.#ticking) return this.#ticking
    const run = this.#tickOnce()
      .catch((e) => this.#ports.diagnose(e))
      .finally(() => {
        this.#ticking = null
      })
    this.#ticking = run
    return run
  }

  async #tickOnce(): Promise<void> {
    const now = this.#now()
    const runs = this.#allRuns()
    this.#startQueued(runs.filter(notStarted), now)
    for (const job of this.jobs.jobs()) {
      if (!job.enabled) continue
      try {
        this.#due(job, now)
      } catch (e) {
        this.#ports.diagnose(e)
      }
    }
    await this.#pollDelegates(runs.filter((r) => r.status === 'running' && r.delegationRef))
  }

  /** 补跑已登记但没有开始的运行，同样受宽限时间限制。 */
  #startQueued(queued: RunRecord[], now: number): void {
    for (const run of queued) {
      const job = this.jobs.jobs().find((j) => j.id === run.jobId)
      try {
        if (!job?.enabled) this.#finish(run, { status: 'skipped', reason: 'job removed or disabled before the run started' })
        else if (now - Date.parse(run.slot as string) > job.misfireGraceMs) this.#finish(run, { status: 'missed', reason: outsideGrace(job) })
        else this.#start(job, { ...run, jobVersion: this.jobs.current()?.version ?? 0, executor: executorOfJob(job) })
      } catch (e) {
        this.#ports.diagnose(e)
      }
    }
  }

  #due(job: Job, now: number): void {
    const rule = ruleOf(job)
    const state = this.jobs.state(job.id)
    if (!state) {
      this.jobs.putState(job.id, { lastSlot: latestAtOrBefore(rule, now), enabledAt: now })
      return
    }
    const due = latestAtOrBefore(rule, now)
    if (due === null || (state.lastSlot !== null && due <= state.lastSlot)) return
    const from = state.lastSlot ?? state.enabledAt
    if (due <= from) return
    const queued = this.#ports.store.tx(() => {
      // 更早错过的时隙：最近 5 条逐条记，其余计数写进最近那条。
      const earlier = occurrencesBetween(rule, from, due - 1, 100_000)
      const detailed = earlier.slice(-MISSED_DETAIL_LIMIT)
      const extra = earlier.length - detailed.length
      for (const [i, slot] of detailed.entries()) {
        const more = i === detailed.length - 1 && extra > 0 ? `; ${extra} earlier slots also missed` : ''
        this.#record(job, slot, 'missed', `slot passed without a run (daemon down or busy)${more}`)
      }
      this.jobs.putState(job.id, { ...state, lastSlot: due })
      const runId = `${job.id}:${iso(due)}`
      if (now - due > job.misfireGraceMs) this.#record(job, due, 'missed', outsideGrace(job))
      else if (this.#active(job.id)) this.#record(job, due, 'skipped', 'previous run still running')
      else if (!this.#run(runId)) {
        const run = this.#blank(job, runId, due, 'schedule', 'queued')
        this.#putRun(run)
        return run
      }
      return undefined
    })
    // 提交之后才执行；这里失败的话记录仍在排队，下一轮补跑。
    if (queued) this.#start(job, queued)
  }

  /** 先写 running 再执行：重启后据此判断这次运行可能已有动作。 */
  #start(job: Job, run: RunRecord): RunRecord {
    const started: RunRecord = { ...run, status: 'running', startedAt: new Date(this.#now()).toISOString() }
    this.#putRun(started)
    this.#track(this.#execute(job, started))
    return started
  }

  async #execute(job: Job, run: RunRecord): Promise<void> {
    const controller = new AbortController()
    this.#controllers.add(controller)
    const timer = this.#timers.set(() => controller.abort(new Error('timeout')), job.timeoutMs)
    try {
      let outcome: RunOutcome
      try {
        // 子步骤未响应中止信号时也按时结束本次运行。
        const work = executeJob(this.#runner, job, run, controller.signal)
        work.catch(() => undefined)
        const aborted = new Promise<never>((_, reject) => {
          if (controller.signal.aborted) reject(controller.signal.reason)
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
        })
        aborted.catch(() => undefined)
        const { silent, ...result } = await Promise.race([work, aborted])
        // 静默只来自信封或程序判定；运行记录带 silent，查询面据此显示「静默（本次无需推送）」。
        outcome = silent ? { ...result, silent: true } : result
        if (result.status === 'succeeded' && !run.noDeliver && (silent || result.delivery?.complete) && 'commit' in job.run && job.run.commit) {
          controller.signal.throwIfAborted()
          outcome.commit = await commitJob(this.#runner, job, run, job.run.commit, controller.signal, aborted)
        }
      } catch (e: any) {
        if (!controller.signal.aborted) throw e
        if (!this.#running && controller.signal.reason?.message === 'daemon shutting down') return // 留给下次启动按 uncertain 处理
        const status = job.mutating ? 'uncertain' : 'failed'
        const reason = `运行超时（${job.timeoutMs} 毫秒）`
        outcome = await publishFailure(this.#runner, job, run, { status, reason }, `${job.title} ${status === 'failed' ? '运行失败' : '结果不明'}：${reason}`)
      }
      this.#finish(run, outcome)
    } catch (e: any) {
      this.#ports.diagnose(e)
      this.#finish(run, { status: 'failed', reason: clip(`内部错误：${e?.message ?? e}`, REASON_CHARS) })
    } finally {
      this.#timers.clear(timer)
      this.#controllers.delete(controller)
    }
  }

  async #pollDelegates(waiting: RunRecord[]): Promise<void> {
    for (const run of waiting) {
      // 按派出时的任务定义收尾，等待期间改了或删了定义都不影响。
      const { job } = run.delegationSnapshot as NonNullable<RunRecord['delegationSnapshot']>
      try {
        const outcome = await checkDelegate(this.#runner, job, run)
        if (!outcome) continue
        const { silent, ...result } = outcome
        if (result.status === 'succeeded' && !run.noDeliver && (silent || result.delivery?.complete) && 'commit' in job.run && job.run.commit) {
          const signal = AbortSignal.timeout(Math.max(1, Date.parse(run.startedAt ?? run.createdAt) + job.timeoutMs - this.#now()))
          const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
          result.commit = await commitJob(this.#runner, job, run, job.run.commit, signal, aborted)
        }
        this.#finish(run, silent ? { ...result, silent: true } : result)
      } catch (e) {
        this.#ports.diagnose(e)
      }
    }
  }

  // ---- 命令面 ----

  #lastRuns(): Map<string, RunRecord> {
    const last = new Map<string, RunRecord>()
    for (const r of this.#allRuns()) {
      const prev = last.get(r.jobId)
      if (!prev || this.#sortKey(r) > this.#sortKey(prev)) last.set(r.jobId, r)
    }
    return last
  }

  #sortKey(r: RunRecord): string {
    return `${r.createdAt}|${r.runId}`
  }

  #nextRunAt(job: Job, now: number): string | null {
    if (!job.enabled) return null
    try {
      return iso(nextAfter(ruleOf(job), now))
    } catch {
      return null
    }
  }

  list(operator = false): Loose {
    const now = this.#now()
    const last = this.#lastRuns()
    const doc = this.jobs.current()
    return {
      version: doc?.version ?? 0,
      jobs: (doc?.jobs ?? []).map((job) => {
        const r = last.get(job.id)
        return {
          ...visibleJob(job, operator),
          nextRunAt: this.#nextRunAt(job, now),
          lastRun: r ? { runId: r.runId, status: r.status, trigger: r.trigger, startedAt: r.startedAt, finishedAt: r.finishedAt } : null,
        }
      }),
    }
  }

  show(id: unknown, operator: boolean): Loose {
    const job = this.jobs.job(id)
    const runs = this.#allRuns()
      .filter((r) => r.jobId === job.id)
      .sort((a, b) => (this.#sortKey(a) < this.#sortKey(b) ? 1 : -1))
      .slice(0, SHOW_RUNS)
      .map((r) => queryRun(r, operator, this.#pushOf(r)))
    return {
      version: this.jobs.current()?.version ?? 0,
      job: visibleJob(job, operator),
      nextRunAt: this.#nextRunAt(job, this.#now()),
      runs,
    }
  }

  runs(params: Loose, operator: boolean): Loose {
    const id = params.id === undefined ? undefined : str(params.id, 'id', 64)
    const limit = integer(params.limit, 20, 1, 100)
    const before = params.before === undefined ? undefined : str(params.before, 'before', 300)
    const all = this.#allRuns()
      .filter((r) => (id === undefined || r.jobId === id) && (before === undefined || this.#sortKey(r) < before))
      .sort((a, b) => (this.#sortKey(a) < this.#sortKey(b) ? 1 : -1))
    const page = all.slice(0, limit)
    return {
      items: page.map((r) => queryRun(r, operator, this.#pushOf(r))),
      ...(all.length > limit ? { nextBefore: this.#sortKey(page.at(-1) as RunRecord) } : {}),
    }
  }

  /** 立即运行一次（不等结束）：返回 runId 与 running 状态。 */
  run(params: Loose): Loose {
    const job = this.jobs.job(params.id)
    ensure(params.deliver === undefined || typeof params.deliver === 'boolean', 'deliver must be a boolean')
    ensure(params.confirmUnsent === undefined || typeof params.confirmUnsent === 'boolean', 'confirmUnsent must be a boolean')
    if (this.#active(job.id)) throw new MeshError(-32004, 'previous run still running')
    const now = this.#now()
    let run: RunRecord
    if (params.slot !== undefined) {
      const slot = Date.parse(str(params.slot, 'slot', 64))
      ensure(Number.isFinite(slot), 'slot must be an ISO time')
      ensure(latestAtOrBefore(ruleOf(job), slot) === slot, 'slot is not a planned occurrence of this job')
      ensure(slot <= now, 'slot is in the future')
      ensure(params.confirmUnsent === true, 'Re-running a planned slot requires confirmUnsent: true (confirm that slot was never delivered)')
      const runId = `${job.id}:${iso(slot)}`
      const existing = this.#run(runId)
      if (existing && !RETRYABLE.has(existing.status)) throw new MeshError(-32004, `Run ${runId} already exists with status ${existing.status}`)
      run = this.#blank(job, runId, slot, 'retry', 'queued')
    } else {
      ensure(params.confirmUnsent === undefined, 'confirmUnsent only applies with slot')
      run = this.#blank(job, `${job.id}:manual:${new Date(now).toISOString()}`, null, 'manual', 'queued')
      ensure(!this.#run(run.runId), 'A manual run was just started; retry in a moment', -32004)
    }
    if (params.deliver === false) run.noDeliver = true
    const started = this.#start(job, run)
    return { runId: started.runId, status: started.status, startedAt: started.startedAt }
  }

  /** 控制台的定时任务操作：只能新建助理任务；其他任务能改名称和时间，能启停和立即运行。 */
  async edit({ op, id, title, rrule, text }: Loose, by: string): Promise<Loose> {
    if (op === 'run') return this.run({ id })
    if (op === 'enable' || op === 'disable') {
      await this.jobs[op as 'enable' | 'disable'](id, { by })
      return { id }
    }
    ensure(op === 'save', '无效的定时操作')
    if (id !== undefined) {
      await this.jobs.edit(id, { title, rrule, text }, { by })
      return { id }
    }
    const job = newSchedule(str(title, 'title', 120), str(rrule, 'rrule', 2000), str(text, 'text', 2000))
    await this.jobs.set([...this.jobs.jobs(), job], { by, note: job.title })
    return { id: job.id }
  }

  /** 观察段内容；宿主身份不带输出摘要。 */
  observe(operator: boolean): Loose {
    const listed = this.list()
    const texts = new Map(
      operator ? this.jobs.jobs().flatMap((job) => (job.kind === 'assistant' ? [[job.id, (job.run as AssistantRun).text] as const] : [])) : [],
    )
    const sorted = this.#allRuns().sort((a, b) => (this.#sortKey(a) < this.#sortKey(b) ? 1 : -1))
    // 全局窗口容易被高频任务占满。每项另附三条摘要，不带输出和投递详情。
    const recent = new Map<string, Loose[]>()
    const failures = new Map<string, string>()
    for (const { jobId, status, startedAt, slot, runId, ...rest } of sorted) {
      const at = startedAt || slot
      if (status === 'failed' && at && !failures.has(jobId)) failures.set(jobId, at)
      const rows = recent.get(jobId) ?? []
      if (rows.length >= 3) continue
      rows.push({ runId, status, startedAt, slot, push: this.#pushOf({ ...rest, jobId, status, startedAt, slot, runId }) })
      recent.set(jobId, rows)
    }
    const runs = sorted.slice(0, OBSERVE_RUNS).map((r) => ({
      runId: r.runId,
      jobId: r.jobId,
      status: r.status,
      trigger: r.trigger,
      slot: r.slot,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      model: r.model,
      executor: r.executor,
      ...(r.silent === true ? { silent: true } : {}),
      ...(r.noDeliver === true ? { noDeliver: true } : {}),
      push: this.#pushOf(r),
      reason: r.reason,
      delivery: r.delivery,
      commit: visibleCommit(r, operator),
      ...(operator ? { outputExcerpt: r.outputExcerpt ?? '' } : {}),
    }))
    return {
      enabled: true,
      version: listed.version,
      now: new Date(this.#now()).toISOString(),
      jobs: listed.jobs.map((job: Loose) => ({
        ...job,
        ...(texts.has(job.id) ? { text: texts.get(job.id) } : {}),
        recentRuns: recent.get(job.id) ?? [],
        lastFailedAt: failures.get(job.id) ?? null,
      })),
      runs,
    }
  }
}
