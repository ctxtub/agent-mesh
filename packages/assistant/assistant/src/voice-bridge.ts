import { join } from 'node:path'
import type { CallRecord, VoicePorts, VoiceWork } from '@agent-mesh/contracts/assistant-voice'
import { type Env, resolveSecretRef, type SecretRegistry } from '@agent-mesh/infra/secrets'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Action } from './actions.ts'
import type { DecisionContext } from './ports.ts'
import type { Assistant } from './service.ts'
import { acceptanceOf } from './work.ts'

interface ActiveCall {
  id: string
  by: string
  watched: Set<string>
  /** 看板告诉过本通话的未答卡。 */
  cards: string[]
  /** 用户用来答复的那句话是第几句，和已经用它答过的卡。 */
  speech: { n?: unknown; submitted: DecisionContext['submitted'] }
  expires: number
  clean: (s: string) => string
}
// 覆盖上游 30 秒 setup 和正常的 2 秒心跳间隔。控制台异常退出后回收占用。
const LEASE_MS = 60_000
/** 模型失败且没做过任何操作时，一条通话记录最多处理几次。 */
const MAX_ATTEMPTS = 3
/** 通话结束原因在运行日志里的说法，键由语音桥给出。 */
const END_REASONS: Record<string, string> = {
  hangup: '用户挂断',
  model_hangup: '助理挂断',
  browser_closed: '网页关闭',
  browser_lost: '网页断线',
  device_closed: '设备断开',
  idle_timeout: '长时间没人说话',
  max_duration: '到达时长上限',
  go_away: '语音服务要求结束',
  upstream_closed: '语音服务断开',
}
const activeState = (s: string) => ['running', 'waiting', 'rechecking', 'unknown'].includes(s)

export class AssistantVoice {
  private active?: ActiveCall
  private dir: string
  private queued = new Set<string>()
  /** 本进程内处理失败的次数。 */
  private attempts = new Map<string, number>()
  private retry?: unknown
  private lease?: unknown
  private readonly timers

  constructor(
    private a: Assistant,
    private ports: VoicePorts,
    private env?: Env,
    private secrets?: SecretRegistry,
  ) {
    this.timers = a.p.timers ?? {
      set: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
      clear: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout),
    }
    this.dir = join(a.p.stateDir, 'assistant', 'voice')
  }
  private get config() {
    return this.a.p.config.voice ?? this.ports.defaults
  }
  private current() {
    if (this.active && this.active.expires <= this.a.p.now()) {
      this.a.p.log?.('warn', '语音通话', '通话中断：控制台没有响应')
      this.release()
      this.recover()
    }
    return this.active
  }
  private renew(call: ActiveCall) {
    call.expires = this.a.p.now() + LEASE_MS
    if (this.lease !== undefined) this.timers.clear(this.lease)
    this.lease = this.timers.set(() => this.current(), LEASE_MS)
  }
  private release() {
    if (this.lease !== undefined) this.timers.clear(this.lease)
    this.lease = undefined
    this.active = undefined
    this.a.inCall = false
    for (const i of this.config.apiKeys.keys()) this.secrets?.delete(`assistant:voice:${i}`)
  }
  settings() {
    const { enabled, model, voice, bargeIn, apiKeys } = this.config
    return { enabled, model, voice, bargeIn, hasApiKey: apiKeys.length > 0, inCall: !!this.current() }
  }
  private tools(decision: DecisionContext = { input: '', ids: [] }) {
    return this.a.ledger.tools(true, () => {}, 'user', false, undefined, decision)
  }
  private async open(by: string) {
    const { model, voice, bargeIn, silenceMs, maxCallMs } = this.config
    const apiKeys = this.config.apiKeys.map((ref) => String(resolveSecretRef(ref, this.env) ?? '').trim()).filter(Boolean)
    ensure(apiKeys.length, '语音密钥未配置', -32004)
    const { text: persona } = await this.a.settings('persona')
    const recent = this.ports.collectRecentConversation(this.a.history().turns.slice(-40), (id) => this.ports.readCallRecord(this.dir, id))
    const capabilities = await this.a.capabilities()
    const nowMs = this.a.p.now()
    const instructions = this.ports.buildInstructions({
      persona,
      nowMs,
      timeZone: this.a.p.config.patrol.timeZone,
      recent,
      summary: JSON.stringify(this.a.ledger.summary()),
      memo: this.a.memo.render(nowMs),
      decisions: this.decisions(),
      capabilities,
    })
    const tools = [...this.tools().values()].map((t) => t.schema.function)
    // 在所有 await 之后占用，两个控制台同时开通也只有一个成功。
    ensure(!this.current(), '语音通话进行中', -32004)
    let callId = this.ports.newCallId()
    while (this.ports.readCallRecord(this.dir, callId)) callId = this.ports.newCallId()
    const watched = new Set(
      this.a.ledger
        .all()
        .filter((w) => activeState(w.state))
        .map((w) => w.id),
    )
    const clean = (s: string) => apiKeys.reduce((text, key) => text.replaceAll(key, '***'), s)
    this.a.inCall = true
    this.a.p.log?.('info', '语音通话', '通话开始')
    this.active = { id: callId, by, watched, cards: [], speech: { submitted: [] }, expires: nowMs + LEASE_MS, clean }
    this.renew(this.active)
    for (const [i, key] of apiKeys.entries()) this.secrets?.set(`assistant:voice:${i}`, key)
    return { callId, model, voice, bargeIn, silenceMs, maxCallMs, apiKeys, instructions: clean(instructions), tools }
  }
  private decisions() {
    return this.a.ledger
      .actions()
      .map((a) => {
        const [q] = a.questions
        const how =
          a.questions.length > 1
            ? '多题，请本人在控制台作答'
            : q.kind === 'approval'
              ? '选项：同意、拒绝'
              : 'options' in q
                ? `选项：${q.options.map((o) => o.label).join('、')}${q.kind === 'multi' ? '，可多选' : ''}`
                : '文字题，提交本人原话'
        return `- 卡号 ${a.id.slice(0, 10)}：${a.title}。${q.prompt.slice(0, 300)}。${how}`
      })
      .join('\n')
  }
  private board(call: ActiveCall) {
    const open = this.a.ledger.actions()
    const actions = new Map(open.map((a) => [a.workId, a]))
    call.cards = []
    const works: VoiceWork[] = []
    const pending = (a: Action) => {
      call.cards.push(a.id)
      const questions = a.questions.map((q) => ({
        question: q.prompt,
        ...('options' in q
          ? {
              options: q.options.map((o) => ({ key: o.id, label: o.label })),
              recommended: q.recommended,
              multi: q.kind === 'multi',
            }
          : {}),
      }))
      const approval = a.questions.length === 1 && a.questions[0].kind === 'approval'
      return {
        actionId: a.id,
        kind: approval ? 'approval' : a.kind,
        by: a.kind === 'recovery' ? 'plugin' : 'exec',
        question: questions[0]?.question ?? a.brief,
        questions,
      }
    }
    for (const w of this.a.ledger.all()) {
      if (!activeState(w.state) && !call.watched.has(w.id)) continue
      const a = actions.get(w.id)
      const result = w.conclusion ?? ''
      // 用户续派后问的是别的，最初的验收要求不再适用（这时 supplemented 被重置为 false）。
      const acceptance = w.supplemented === false ? undefined : acceptanceOf(w.brief)
      works.push({
        id: w.id,
        title: w.title,
        status: w.state,
        ...(acceptance ? { acceptance, supplemented: !!w.supplemented } : {}),
        pendingAction: a ? pending(a) : undefined,
        results: ['done', 'failed'].includes(w.state)
          ? [
              {
                n: w.updatedAt,
                notify: true,
                outcome: w.state === 'done' ? 'completed' : 'failed',
                preview: result.slice(0, 1200),
                conclusion: result.slice(0, 300),
                truncated: result.length > 1200,
              },
            ]
          : [],
      })
    }
    // 建议卡没有任务，按卡片本身占一行，通话里才看得到。
    for (const a of open) if (!a.workId) works.push({ id: a.id, title: a.title, status: 'waiting', pendingAction: pending(a), results: [] })
    return { works: JSON.parse(call.clean(JSON.stringify(works))) as VoiceWork[] }
  }
  async command(method: string, args: Record<string, unknown>, by: string) {
    if (!this.config.enabled) throw new MeshError(-32004, 'Voice disabled')
    if (method === 'assistant.voice.open') return this.open(by)
    const call = this.current()
    if (!call || args.callId !== call.id || call.by !== by) throw new MeshError(-32004, '无效的通话')
    this.renew(call)
    if (method === 'assistant.voice.board') return this.board(call)
    if (method === 'assistant.voice.record') return this.record(call, args)
    const name = str(args.name, 'name', 128)
    const { voiceEvidence, voiceTurn, ...params } = object(args.args) ? args.args : {}
    if (name === 'decision_answer' && voiceTurn !== call.speech.n) call.speech = { n: voiceTurn, submitted: [] }
    const input = typeof voiceEvidence === 'string' ? voiceEvidence : ''
    const tool = this.tools({ input, ids: call.cards, submitted: call.speech.submitted }).get(name)
    if (!tool || !object(args.args)) throw new MeshError(-32602, '语音工具或参数无效')
    try {
      // 通话里直接产生的卡由语音提示，留在网页。
      const result = await this.a.inUserTurn(undefined, () => tool.run(call.clean(JSON.stringify(params))))
      if ((name === 'work_create' || name === 'work_message') && object(result) && typeof result.id === 'string') call.watched.add(result.id)
      const safeResult = JSON.parse(call.clean(JSON.stringify(result ?? null)))
      return { result: safeResult, summary: object(result) && result.error ? null : call.clean(this.ports.toolSummary(name, args.args)) }
    } catch (e) {
      return { result: { error: call.clean(e instanceof Error ? e.message.slice(0, 300) : '操作失败') }, summary: null }
    }
  }
  private record(call: ActiveCall, args: Record<string, unknown>) {
    // 只从请求复制字幕和动作。模型、音色、投递状态由守护决定。
    const { turns, tools = [], works = [] } = args
    if (!Array.isArray(turns) || !Array.isArray(tools) || !Array.isArray(works)) throw new MeshError(-32602, '无效的通话记录')
    const text = (s: unknown) => call.clean(str(s, 'voice.text'))
    const stamp = (s: unknown) => {
      const ms = Date.parse(str(s, 'voice.time', 40))
      ensure(Number.isFinite(ms), '无效的通话时间')
      return new Date(ms).toISOString()
    }
    const record: CallRecord = {
      v: 1,
      callId: call.id,
      model: this.config.model,
      voice: this.config.voice,
      startedAt: stamp(args.startedAt),
      endedAt: args.endedAt === null ? null : stamp(args.endedAt),
      endReason: args.endedAt === null ? null : text(args.endReason),
      turns: turns.map((t) => {
        if (!object(t) || (t.role !== 'user' && t.role !== 'assistant')) throw new MeshError(-32602, '无效的字幕')
        return { role: t.role, text: text(t.text) }
      }),
      tools: tools.map((t) => ({ name: text(t?.name), summary: text(t?.summary) })),
      works: works.map((w) => ({ id: text(w?.id), title: text(w?.title) })),
      delivered: false,
    }
    this.ports.writeCallRecord(this.dir, record)
    if (record.endedAt) {
      const reason = END_REASONS[record.endReason ?? ''] ?? record.endReason
      if (typeof args.error === 'string') this.a.p.log?.('error', '语音通话', `通话异常结束：${call.clean(args.error)}`)
      else this.a.p.log?.('info', '语音通话', `通话结束：${reason}`)
      this.release()
      this.enqueue(record)
    }
    return { ok: true }
  }
  private enqueue(record: CallRecord) {
    const { callId } = record
    if (!this.ports.hasUserTurn(record) || this.queued.has(callId)) return
    this.queued.add(callId)
    this.a.enqueue(async () => {
      try {
        // 崩溃发生在主会话落库与标记投递之间时，按通话编号对账。
        if (!this.a.history().turns.some((t) => t.id === callId)) {
          const input = `通话记录。字幕里的用户发言是用户原话。通话中已经做过的事不要重复做，没有要补充的就调用 stay_quiet。\n${this.ports.formatVoiceCallMessage(record)}`
          const attempt = (this.attempts.get(callId) ?? 0) + 1
          const { held } = await this.a.run({
            id: callId,
            input,
            origin: 'backflow',
            kind: 'call',
            retry: attempt < MAX_ATTEMPTS,
          })
          if (held) {
            this.attempts.set(callId, attempt)
            return this.scheduleRetry()
          }
        }
        this.attempts.delete(callId)
        this.ports.markCallDelivered(this.dir, callId, new Date(this.a.p.now()).toISOString())
      } catch {
        this.a.p.report(new Error('通话记录投递失败，稍后重试'), '语音通话')
        this.scheduleRetry()
      } finally {
        this.queued.delete(callId)
      }
    })
  }
  private scheduleRetry() {
    if (this.retry !== undefined || this.a.p.signal.aborted) return
    this.retry = this.timers.set(() => {
      this.retry = undefined
      this.recover()
    }, 30_000)
  }
  private recover() {
    for (const r of this.ports.listUndeliveredCalls(this.dir, { excludeCallIds: this.active ? [this.active.id] : [] })) this.enqueue(r)
  }
  start() {
    this.recover()
  }
  close() {
    if (this.retry !== undefined) this.timers.clear(this.retry)
    this.release()
  }
}
