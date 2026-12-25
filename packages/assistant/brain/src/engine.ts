/**
 * 助理的对话引擎：在 DSH 组件栈上维持一条主会话，后台轮次各用一条临时会话。
 *
 * 会话日志、流式、重试、工具执行和自动压缩都由 DSH 负责；这里只管轮次的开始与结束、
 * 取消和超时、每轮换系统提示与工具表、把图片交给模型，以及主会话打不开或装不下时换一条新会话。
 */

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { reasonOf } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Brain, BrainFailure, BrainStatus, BrainTool, BrainTurn } from './brain.ts'
import type { BrainConfig } from './config.ts'
import { type Agent, type AgentHandle, type Harness, harnessVersion, mountHarness, type SessionEvent } from './harness.ts'
import {
  admitImages,
  codeOf,
  type Failure,
  imageFailure,
  missedNotice,
  omitFailed,
  omitImages,
  omittedNotice,
  omitUnanswered,
  refused,
  sweepImages,
  TURN_IMAGES,
  unrelated,
} from './images.ts'
import { toTranscript } from './transcript.ts'

const MAIN = /^main-(\d+)$/
const BACKGROUND = 'turn-'
/** 取消后等模型和工具停下的时间；超时就丢掉这条会话。 */
const SETTLE_MS = 5000
/** 压缩后仍超过这个比例就换新会话。 */
const ROTATE_RATIO = 0.9
const COMPACT_TIMEOUT_MS = 60000

export interface DshBrainOptions {
  /** 挂载 DSH 组件的上下文。 */
  ctx: Context
  config: BrainConfig
  /** 会话目录。 */
  root: string
  /** 会话里图片的存放目录。 */
  imageRoot: string
  /** 每次请求现取，不缓存。 */
  apiKey(): string | undefined
  signal: AbortSignal
  report(error: unknown): void
  now?: () => number
}

type Outcome = 'caller' | 'external' | 'timeout' | 'dispose'
const OUTCOME_TEXT: Record<Outcome, string> = {
  caller: '助理大脑已中止',
  external: '助理大脑已中止',
  timeout: '助理大脑响应超时',
  dispose: '助理大脑已关闭',
}

/** 当前轮次交给会话的内容；轮次之外没有工具可用。 */
interface Live {
  system: string
  tools: Map<string, BrainTool>
  signal?: AbortSignal
  /** 工具要求本轮到此为止。 */
  concluded?: boolean
}
interface OpenSession {
  id: string
  agent: Agent
  handle: AgentHandle
  live: Live
  toolsKey: string
  setTools(tools: BrainTool[]): void
}
interface ActiveTurn {
  controller: AbortController
  outcome?: Outcome
  session?: OpenSession
  /** 本轮开始前主会话的日志位置。 */
  from?: number
  /** 本轮有图片交给了模型。 */
  pictured?: boolean
  /** 模型没有答成的原因；用户停止和关闭不算。 */
  failure?: Failure
  cancelled: Promise<never>
  cancel(outcome: Outcome): void
}

/** 失败时告诉用户的话。和图片无关的失败里图片还在，不用提。 */
function explain({ failure, pictured }: ActiveTurn): string | undefined {
  if (!failure) return
  const blocked = refused(failure)
  if (!pictured) return blocked ? '模型的内容审核拦下了这条消息，没有给出回答。可以换个说法再试。' : undefined
  if (blocked) return '模型的内容审核拦下了这条消息，没有给出回答。刚发的图片已从对话里去掉，可以换一张，或者用文字说明。'
  return unrelated(failure) ? undefined : '模型没有处理成功。刚发的图片已从对话里去掉，要看请重新发一次。'
}

const toolsKey = (tools: BrainTool[]) => JSON.stringify(tools.map((t) => [t.name, t.description, t.parameters]))
const within = <T>(promise: Promise<T>, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    promise
      .then(
        () => resolve(true),
        () => resolve(true),
      )
      .finally(() => clearTimeout(timer))
  })

export class DshBrain implements Brain {
  readonly ready: Promise<void>
  readonly #o: DshBrainOptions
  readonly #now: () => number
  readonly #secrets = new Set<string>()
  #state: BrainStatus['state'] = 'loading'
  #reason?: string
  #harness?: Harness
  #main?: OpenSession
  #turn?: ActiveTurn
  #disposed = false
  /** 上一轮因上下文装不下而失败，下一轮换新会话。 */
  #overflowed = false
  #rotations = 0
  #rotatedAt?: number
  #compactedAt?: number
  #compactError?: string
  /** 可能有会话不再用到的图片，收尾时清理。 */
  #staleImages = true

  constructor(options: DshBrainOptions) {
    this.#o = options
    this.#now = options.now ?? Date.now
    this.ready = this.#load()
  }

  hasHistory(): boolean {
    return this.#main?.agent.session.snapshotEvents().some(({ type }) => type === 'user/message' || type === 'compaction/summary') ?? false
  }

  status(): BrainStatus {
    const session = this.#main?.agent.session
    const contextTokens = session && this.#harness ? this.#harness.tokenMeter.measure(session).totalTokens : undefined
    const last = session?.snapshotEvents().findLast((event): event is SessionEvent<'assistant/message'> => event.type === 'assistant/message')
    const reportedTokens = last?.data.usage && (last.data.usage.totalTokens ?? last.data.usage.inputTokens + last.data.usage.outputTokens)
    return {
      engine: 'dsh',
      state: this.#state,
      version: harnessVersion(),
      model: this.#o.config.model.id,
      ...(this.#reason ? { reason: this.#reason } : {}),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(reportedTokens ? { reportedTokens } : {}),
      ...(this.#rotations ? { rotations: this.#rotations, rotatedAt: this.#rotatedAt } : {}),
      ...(this.#compactError ? { compactError: this.#compactError } : {}),
      ...(this.#compactedAt === undefined ? {} : { compactedAt: this.#compactedAt }),
    }
  }

  async turn(args: BrainTurn): Promise<string> {
    if (this.#state !== 'ready' || this.#disposed) throw new Error(this.#reason ?? '助理大脑尚未就绪')
    if (args.signal.aborted || this.#o.signal.aborted) throw new Error('本轮已中止')
    if (this.#turn) throw new Error('助理大脑正在处理上一轮')
    const turn = this.#begin()
    const external = () => turn.cancel('external')
    const signals = [args.signal, this.#o.signal]
    for (const signal of signals) signal.addEventListener('abort', external, { once: true })
    const timer = setTimeout(() => turn.cancel('timeout'), this.#o.config.turnTimeoutMs)
    timer.unref()
    const work = this.#run(turn, args)
    work.catch(() => {})
    try {
      return await Promise.race([work, turn.cancelled])
    } catch (error) {
      if (turn.outcome === 'caller') return ''
      if (!turn.outcome || turn.outcome === 'timeout') turn.failure = { code: turn.outcome ? 'TIMEOUT' : codeOf(error), message: reasonOf(error) }
      const failed: BrainFailure = new Error(turn.outcome ? OUTCOME_TEXT[turn.outcome] : this.#clean(error))
      failed.explain = explain(turn)
      throw failed
    } finally {
      clearTimeout(timer)
      for (const signal of signals) signal.removeEventListener('abort', external)
      await this.#finish(turn, args, work)
      if (this.#turn === turn) this.#turn = undefined
    }
  }

  async abort(): Promise<void> {
    const turn = this.#turn
    if (!turn) return
    turn.cancel('caller')
    if (turn.session) await within(turn.session.agent.whenIdle(), SETTLE_MS)
  }

  async compact(): Promise<boolean> {
    if (this.#state !== 'ready' || this.#disposed || !this.#harness) throw new Error(this.#reason ?? '助理大脑尚未就绪')
    if (!this.#main) return false
    const signal = AbortSignal.any([this.#o.signal, AbortSignal.timeout(COMPACT_TIMEOUT_MS)])
    try {
      const result = await this.#harness.compaction.compactNow(this.#main.agent, signal)
      await this.#sweepImages()
      return result !== null
    } catch (error) {
      // 历史太短，摘要不会更小，不算失败。
      if (/could not produce a smaller summary/i.test(String(error))) {
        this.#compactError = undefined
        return false
      }
      throw new Error(this.#clean(error))
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#turn?.cancel('dispose')
    await this.ready
    this.#main = undefined
    await this.#harness?.fiber.dispose()
    this.#harness = undefined
  }

  async #load(): Promise<void> {
    const { ctx, config, root, imageRoot } = this.#o
    try {
      this.#key()
      for (const dir of [root, imageRoot]) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await chmod(dir, 0o700)
      }
      const harness = await mountHarness(ctx, { config, sessionRoot: root, imageRoot, apiKey: () => this.#key() })
      this.#harness = harness
      harness.ctx.on('session/event', (session, event) => {
        if (session.id !== this.#main?.id) return
        if (event.type === 'compaction/summary') {
          this.#compactedAt = event.time
          this.#compactError = undefined
          this.#staleImages = true
        } else if (event.type === 'compaction/end' && event.data.error) this.#compactError = '压缩失败'
        else if (event.type === 'image/offload') this.#staleImages = true
      })
      this.#recoverFromImages(harness)
      await this.#dropBackground()
      await this.#resumeMain()
      await this.#sweepImages()
      this.#state = 'ready'
    } catch (error) {
      if (this.#disposed) return
      this.#state = 'error'
      this.#reason = this.#clean(error)
      this.#o.report(new Error(this.#reason))
    }
  }

  /** 请求失败时省略图片再试，否则它留在会话里，之后每一轮都会失败。临时故障的重试和上下文压缩由 DSH 先做，都不行才到这里。 */
  #recoverFromImages({ ctx, createUserMessage }: Harness): void {
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      const omitted = signal.aborted ? undefined : omitFailed(agent.session, failure)
      if (!omitted) return next()
      this.#o.report(new Error(`带图片的请求没有成功，已去掉图片重试：${failure.code}${refused(failure) ? '（内容审核）' : ''}`))
      const notice = createUserMessage({ content: [{ type: 'text', text: omittedNotice(omitted, failure) }], source: { kind: 'user' } })
      agent.session.append('user/message', notice, { surfaceOp: 'append' })
      return { kind: 'retry' }
    })
    ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, error }, next) => {
      const { code, message } = error as { code?: unknown; message?: unknown }
      return (imageFailure({ code: String(code), message: String(message) }) && omitImages(session, sourceEventSeqs)) || next()
    })
  }

  /** 把图片接进本轮输入：先是本轮的，再是换新会话时要接着看的。 */
  async #content(input: string, images: readonly string[] = [], recovery: readonly string[] = []) {
    const text = (value: string) => ({ type: 'text' as const, text: value })
    if (!images.length && !recovery.length) return [text(input)]
    this.#staleImages = true
    const { attachments } = this.#harness!
    const { images: enabled } = this.#o.config.model
    const report = (code: string) => this.#o.report(new Error(`图片没能交给模型：${code}`))
    const now = await admitImages(attachments, images, enabled, report)
    const missed = missedNotice(now.missed)
    const before = await admitImages(attachments, recovery.slice(0, TURN_IMAGES - now.parts.length), enabled, () => {})
    return [
      text([input, missed].filter(Boolean).join('\n\n')),
      ...now.parts,
      ...(before.parts.length ? [text('下面是前面对话记录里最近一次发来的图片：'), ...before.parts] : []),
    ]
  }

  async #sweepImages(): Promise<void> {
    if (!this.#staleImages || !this.#main || !this.#harness) return
    try {
      await sweepImages(this.#o.imageRoot, this.#harness.attachments, this.#main.agent.session)
      this.#staleImages = false
    } catch (error) {
      this.#o.report(new Error(`清理旧图片失败：${codeOf(error)}`))
    }
  }

  #begin(): ActiveTurn {
    let reject!: (error: Error) => void
    const cancelled = new Promise<never>((_resolve, fail) => {
      reject = fail
    })
    cancelled.catch(() => {})
    const turn: ActiveTurn = {
      controller: new AbortController(),
      cancelled,
      cancel: (outcome) => {
        if (turn.outcome) return
        turn.outcome = outcome
        turn.controller.abort()
        turn.session?.agent.cancel({ kind: 'user' })
        reject(new Error(OUTCOME_TEXT[outcome]))
      },
    }
    this.#turn = turn
    return turn
  }
  #check(turn: ActiveTurn): void {
    if (turn.outcome) throw new Error(OUTCOME_TEXT[turn.outcome])
  }

  async #run(turn: ActiveTurn, args: BrainTurn): Promise<string> {
    const { system, tools, images, background = false, recoveryHistory, onPartial, onEvent } = args
    if (!this.#key()) throw new Error('模型密钥未配置')
    const live: Live = { system, tools: new Map(tools.map((tool) => [tool.name, tool])), signal: turn.controller.signal }
    let { input } = args
    let recovered = !background && !this.hasHistory()
    let session: OpenSession
    if (background) session = await this.#create(`${BACKGROUND}${randomUUID()}`, live)
    else {
      session = this.#main ?? (await this.#newMain(live))
      if (this.#overflowed || this.#full(session, `${system}${input}`)) {
        session = await this.#rotate(live)
        if (recoveryHistory) input = `${recoveryHistory}\n\n${input}`
        recovered = true
      }
    }
    turn.session = session
    // 准备期间被取消：会话已经建好，交给收尾处理。
    this.#check(turn)
    session.live = live
    session.setTools(tools)

    const content = await this.#content(input, images, recovered ? args.recoveryImages : undefined)
    this.#check(turn)
    turn.pictured = content.some(({ type }) => type === 'image')
    const { agent } = session
    const from = agent.session.seq
    turn.from = from
    const offs = [
      this.#harness!.ctx.on('session/event', (target, event) => {
        if (target.id !== session.id || turn.outcome) return
        if (event.type === 'tool/call') partial('')
        if (onEvent) for (const item of toTranscript(event)) onEvent(this.#scrubbed(item))
      }),
      this.#harness!.ctx.on('agent/assistant-stream', ({ agent: target, frame }) => {
        if (target.id !== session.id || turn.outcome) return
        // 重试会重新开始一段回复。只取正文，不输出推理。
        if (frame.type === 'start') partial('', true)
        else if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') partial(text + frame.chunk.text)
      }),
    ]
    let text = ''
    const partial = (value: string, silent = false) => {
      text = value
      if (!silent) onPartial?.(value)
    }
    try {
      agent.followup(this.#harness!.createUserMessage({ content, source: { kind: 'user' } }))
      await agent.whenIdle()
      this.#check(turn)
      return this.#reply(agent.session.snapshotEvents(from), live.concluded)
    } finally {
      for (const off of offs) off()
    }
  }

  #reply(events: readonly SessionEvent[], concluded = false): string {
    const end = events.findLast((event): event is SessionEvent<'turn/end'> => event.type === 'turn/end')
    const reason = end?.data.reason
    if (reason?.kind === 'error') {
      this.#overflowed = reason.error.code === 'CONTEXT_WINDOW_EXCEEDED'
      throw Object.assign(new Error(reason.error.message || '模型返回错误'), { code: reason.error.code })
    }
    if (reason?.kind === 'max-tokens') throw new Error('模型回复达到长度上限，本轮未自动重放')
    const last = events.findLast((event): event is SessionEvent<'assistant/message'> => event.type === 'assistant/message')
    const reply = (last?.data.message.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
      .trim()
    if (reason?.kind !== 'completed' || (!reply && !concluded)) throw new Error('本轮未收到模型回复')
    return reply
  }

  /** 收尾：上报已写入的输入，失败时去掉没答复过的图片，后台会话用完即删；停不下来的主会话丢掉，下次换新的。 */
  async #finish(turn: ActiveTurn, { background, onRecorded }: BrainTurn, work: Promise<unknown>): Promise<void> {
    const { session } = turn
    if (!session) {
      // 会话还在创建，等它完成再收尾，避免和下一轮抢同一条会话。
      if (turn.outcome) await within(work, SETTLE_MS)
      if (!turn.session) return
    }
    const target = turn.session!
    const idle = !turn.outcome || (await within(target.agent.whenIdle(), SETTLE_MS))
    target.live = { system: target.live.system, tools: new Map() }
    if (background) {
      await this.#discard(target)
      return
    }
    if (idle && turn.failure && !unrelated(turn.failure)) omitUnanswered(target.agent.session)
    // 落盘后才算写入，重启能接着用。
    await this.#harness?.sessions.flush(target.agent.session).catch(this.#o.report)
    const { from } = turn
    if (from !== undefined && target.agent.session.snapshotEvents(from as SessionLogOffset).some(({ type }) => type === 'user/message')) onRecorded?.()
    if (!idle && this.#main === target) {
      this.#main = undefined
      void target.handle.dispose().catch(this.#o.report)
    }
    await this.#sweepImages()
  }

  /** 预留输出和本轮输入后仍装不下。自动压缩由 DSH 在请求前完成，这里只兜底。 */
  #full({ agent }: OpenSession, input: string): boolean {
    const { contextWindow, maxTokens } = this.#o.config.model
    const used = this.#harness!.tokenMeter.measure(agent.session).totalTokens
    const limit = contextWindow * ROTATE_RATIO
    return used >= limit || (this.#compactError !== undefined && used + maxTokens + Math.ceil(Buffer.byteLength(input) / 2) >= limit)
  }

  async #rotate(live: Live): Promise<OpenSession> {
    const old = this.#main
    this.#main = undefined
    await old?.handle.dispose()
    const session = await this.#newMain(live)
    this.#overflowed = false
    this.#compactError = undefined
    this.#rotations++
    this.#rotatedAt = this.#now()
    return session
  }

  async #newMain(live: Live): Promise<OpenSession> {
    const session = await this.#create(`main-${this.#now()}`, live)
    this.#main = session
    this.#staleImages = true
    return session
  }

  /** 接着用最近一条主会话；打不开时留在原处，换新的。 */
  async #resumeMain(): Promise<void> {
    const stored = await this.#harness!.persistence.list()
    const [latest] = stored
      .map(({ header }) => header.id as string)
      .filter((id) => MAIN.test(id))
      .sort((a, b) => Number(MAIN.exec(b)![1]) - Number(MAIN.exec(a)![1]))
    if (!latest) return
    try {
      const live: Live = { system: '', tools: new Map() }
      const session = await this.#open(latest, live, (setup) =>
        this.#harness!.agents.resume({ resumeSessionId: latest as SessionId, agentOptions: this.#agentOptions(), setup }),
      )
      this.#main = session
      this.#compactedAt = session.agent.session.snapshotEvents().findLast(({ type }) => type === 'compaction/summary')?.time
    } catch (error) {
      this.#o.report(new Error(`主会话打不开，已换新会话：${this.#clean(error)}`))
    }
  }

  #create(id: string, live: Live): Promise<OpenSession> {
    return this.#open(id, live, (setup) =>
      this.#harness!.agents.create({ sessionId: id as SessionId, meta: { cwd: this.#o.root }, agentOptions: this.#agentOptions(), setup }),
    )
  }

  async #open(id: string, live: Live, start: (setup: (ctx: Context, agent: Agent) => void) => Promise<AgentHandle>): Promise<OpenSession> {
    let scope!: Context
    const session = { id, live, toolsKey: '' } as OpenSession
    const handle = await start((ctx) => {
      scope = ctx
      ctx.systemPrompt.section({ name: 'mesh:assistant', order: 0, interpolate: false, text: () => session.live.system })
    })
    let offs: (() => void)[] = []
    session.setTools = (tools) => {
      const key = toolsKey(tools)
      if (key === session.toolsKey) return
      for (const off of offs) off()
      offs = tools.map((tool) => scope.tools.register(this.#tool(session, tool)))
      session.toolsKey = key
    }
    session.handle = handle
    session.agent = handle.agent
    // 恢复的会话带着上次用的模型，按当前配置改过来。
    const { provider, id: model } = this.#o.config.model
    const current = handle.agent.model.current()
    if (current && (current.provider !== provider || current.model !== model)) handle.agent.model.select({ ...this.#selection(), provider, model })
    session.setTools([...live.tools.values()])
    return session
  }

  #tool(session: OpenSession, { name, description, parameters }: BrainTool) {
    return {
      name,
      description,
      parameters: parameters as Record<string, unknown>,
      output: { schema: {}, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
      execute: async (args: unknown, exec: { callId: string; signal: AbortSignal; concludeTurn(): void }) => {
        const { callId, signal } = exec
        const { live } = session
        const { tools, signal: turnSignal } = live
        const tool = tools.get(name)
        if (!tool || !turnSignal) return { error: '工具未开启' }
        const combined = AbortSignal.any([signal, turnSignal, this.#o.signal])
        if (combined.aborted) return { error: '工具调用已取消' }
        const conclude = () => {
          live.concluded = true
          exec.concludeTurn()
        }
        // 结果要写进会话日志，只留能序列化的部分。
        return JSON.parse(JSON.stringify((await tool.run(args, { toolCallId: callId, signal: combined, conclude })) ?? null))
      },
    }
  }

  #selection() {
    const { model, thinking } = this.#o.config
    return model.reasoning && thinking !== 'off' ? { reasoningEffort: thinking as never } : {}
  }
  #agentOptions() {
    const { model } = this.#o.config
    return { provider: model.provider, model: model.id, maxTokens: model.maxTokens, ...this.#selection() }
  }

  async #discard({ id, handle }: OpenSession): Promise<void> {
    await handle.dispose().catch(this.#o.report)
    await this.#remove(id)
  }
  /** 上次异常退出留下的后台会话。 */
  async #dropBackground(): Promise<void> {
    for (const { header } of await this.#harness!.persistence.list()) if (header.id.startsWith(BACKGROUND)) await this.#remove(header.id)
  }
  async #remove(id: string): Promise<void> {
    const stored = await this.#harness?.persistence.stat(id as SessionId).catch(() => undefined)
    const path = (stored?.location as { path?: string } | undefined)?.path
    if (!path) return
    const dir = path.endsWith('.jsonl') ? dirname(path) : path
    if (dir.startsWith(join(this.#o.root, '/'))) await rm(dir, { recursive: true, force: true }).catch(this.#o.report)
  }

  #key(): string | undefined {
    const key = this.#o.apiKey()?.trim()
    if (key) this.#secrets.add(key)
    return key || undefined
  }
  #scrub(text: string): string {
    return sanitize(text, [...this.#secrets])
  }
  #clean(error: unknown): string {
    return this.#scrub(reasonOf(error)).slice(0, 300)
  }
  #scrubbed<T>(event: T): T {
    return JSON.parse(this.#scrub(JSON.stringify(event))) as T
  }
}
