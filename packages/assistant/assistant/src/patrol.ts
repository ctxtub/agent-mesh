import { uid } from '@agent-mesh/kernel/crypto'
import { DIRECT, type Notice } from '@agent-mesh/notify'
import { dueSlot, formatLocalShort, formatLocalWithWeekday, isQuietHours, nextSlotAfter, slotIndexOf, zonedParts } from './clock.ts'
import type { Failure } from './inbox.ts'
import type { Ledger } from './ledger.ts'
import { applyQuietShift, nextReminder, type Todo } from './memo.ts'
import type { Turn } from './turns.ts'

const HOUR_MS = 3600000
const iso = (ms: number) => new Date(ms).toISOString()
type Trigger = 'slot' | 'due' | 'inbox'
type Entry = {
  kind: 'todo' | 'inbox' | 'stuck' | 'decision' | 'verify'
  key: string
  /** 对话里展示的标题与摘要；line 是给模型的整行。 */
  title: string
  text: string
  line: string
  urgency?: string
  /** 收件箱条目的来源，给用户看的名字。 */
  source?: string
  remindAtSnap?: string
  final?: boolean
  memoWriteFailures?: Failure[]
}
type Run = {
  at: string
  trigger: Trigger
  items: number
  runId?: string
  said?: string
  quiet?: boolean
  reason?: string
  ended?: string
  notPushed?: Turn['notPushed']
}
type State = {
  inboxSince: string
  lastSlot?: string
  dueRetryAt?: string
  deferred?: { slot: number; until: number }
  runs: Run[]
  reminders: Record<string, { firstAt: number; count: number }>
}
export type Round = {
  trigger: Trigger
  id: string
  at: number
  items: Entry[]
  text: string
  failures: Failure[]
  /** 这一轮做过事（派发、提议等），没说成也不能整轮重来。 */
  acted?: boolean
}
/** 收件箱急事那一轮要说的通知编号；其他轮次为空。 */
export const alertIds = (round: Round) => (round.trigger === 'inbox' ? round.items.map((item) => item.key) : [])
function formatSpan(ms: number) {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`
}

/** 例行巡查里怎么标这条。急事已由助理或系统在个人对话里说过的只作了解。undefined 表示这次不列：正等着单独说，或夜里没打扰、要留到早上。 */
function inboxTag({ escalation, channels }: Notice, night: (ms: number) => boolean, now: number): string | undefined {
  const state = escalation?.state
  if (state === 'waiting' || state === 'sending') return
  if (state === 'quiet') return night(now) && night(Date.parse(escalation!.at)) ? undefined : '先前没打扰用户'
  if (state === 'told' || channels[DIRECT] === 'sent') return '已告诉用户'
  if (state === 'unsure' || channels[DIRECT] === 'unknown') return '不确定有没有送到'
  return state === 'repeat' ? '重复' : ''
}

/** 到期时间的人话：今天 / 明天 / MM-DD HH:mm（已过的前面加「已过」）。 */
function describeDue(dueMs: number, now: number, tz: string) {
  const d = zonedParts(dueMs, tz)
  const n = zonedParts(now, tz)
  const hhmm = formatLocalShort(dueMs, tz).slice(6)
  const dayKey = (p: ReturnType<typeof zonedParts>) => p.y * 10000 + p.m * 100 + p.d
  let label: string
  if (dayKey(d) === dayKey(n)) label = '今天'
  else if (dayKey(zonedParts(now + 24 * HOUR_MS, tz)) === dayKey(d)) label = '明天'
  else label = formatLocalShort(dueMs, tz).slice(0, 5)
  return dueMs < now ? `已过期（${label} ${hhmm}）` : `到期${label} ${hhmm}`
}
function formatPatrolMessage({
  trigger,
  now,
  items,
  nextSlot,
  slotIndex,
  tz,
}: {
  trigger: Trigger
  now: number
  items: Entry[]
  nextSlot: number
  slotIndex: number
  tz: string
}) {
  const formatPatrolClock = (ms: number, zone: string) => {
    const p = zonedParts(ms, zone)
    return `${p.m}月${p.d}日 ${formatLocalWithWeekday(ms, zone).slice(11)}`
  }
  const formatNextSlot = (next: number, at: number, zone: string) =>
    (formatLocalShort(next, zone).slice(0, 5) === formatLocalShort(at, zone).slice(0, 5) ? '' : '明天 ') + formatLocalShort(next, zone).slice(6)
  const zoneLabel = tz === 'Asia/Shanghai' ? '北京时间' : tz
  const clock = `${zoneLabel} ${formatPatrolClock(now, tz)}`
  let head: string
  if (trigger === 'due') {
    head = `${clock} 待办到点提醒。要看的事：`
  } else if (trigger === 'inbox') {
    head = `${clock} 收件箱送来紧急通知，现在就告诉用户。要看的事：`
  } else {
    const parts = []
    if (slotIndex > 0) parts.push(`今天第 ${slotIndex} 次`)
    if (Number.isFinite(nextSlot)) parts.push(`下次 ${formatNextSlot(nextSlot, now, tz)}`)
    head = `${clock} 例行巡查${parts.length > 0 ? `（${parts.join('，')}）` : ''}。要看的事：`
  }
  const lines = items.map((item, i) => {
    const line = `${i + 1}. ${item.line}`
    if (!Array.isArray(item.memoWriteFailures) || item.memoWriteFailures.length === 0) return line
    const failures = item.memoWriteFailures.map(({ tool, reason }) => `${tool}（${reason}）`).join('、')
    return `${line}\n   上次处理时有写入失败：${failures}。请根据原因换种方式处理。`
  })
  return [
    '<patrol>',
    head,
    ...lines,
    '列出的任务和待办都已到了该提醒的时候。待办是用户要你这时提醒的，除非确认已经办完或不再需要，否则要告诉用户。收件箱条目按使用说明取舍，标「已告诉用户」的只作了解，不要再说；标「重复」的是几小时内说过的同一件事，合起来提一句就够；标「先前没打扰用户」的是急事，当时没有说，用户还不知道，现在提一句；标「不确定有没有送到」的发过一次但用户可能没收到，补一句并说明之前可能发过。没列出的事不用管。',
    '</patrol>',
    '你能直接做：查进度（work_list / work_read）、用 work_message 重问卡住的任务或续派已有的活、更新待办和便签。',
    '用户亲自交代过的待办，不用再问就能办的，直接用 work_create 带 todo_id 派出；要删除、花钱或对外发送的由执行方发审批。其他新活用 work_propose 提议；不能新建或停用定时任务，不能停任务。',
    '标为「待核对」的任务表示尚未确认是否已派发或已被接收：先用 work_read / work_list 核对公开记录，如实告知用户结果待核对，不要重新提交，也不要用 work_propose 再提议同一件事，不要唤醒或停止它；只有记录明确显示未派发时才说明可重新提交。',
    '简短播报，先说结论和要用户决定的事，一条回复说完。用标题称呼任务和待办，不报括号里的编号；要用户拍板的只问一个。确认没有要说的事时调用 stay_quiet 写明原因，只有无变化的例行收件也可以静默。',
  ].join('\n')
}

export class Patrol {
  flight?: Round
  constructor(private ledger: Ledger) {}
  get p() {
    return this.ledger.p
  }
  state() {
    return this.p.store.get('assistant-patrol', 'state') as State | undefined
  }
  save(state: State) {
    state.runs = state.runs.slice(-60)
    this.p.store.put('assistant-patrol', 'state', state)
  }
  /** 改过巡查时间或重新开启后调用：now 之前的时点不再补跑。 */
  skipPast(now: number) {
    const state = this.state()
    if (!state) return
    state.lastSlot = iso(now)
    delete state.deferred
    this.save(state)
  }
  /** 该起一轮时返回这一轮。alerts 是助理现在该说的急事，先于例行巡查和待办，单独成一轮。 */
  tick(now: number, lastUser: () => number | undefined, alerts: Notice[]): Round | undefined {
    const { enabled, timeZone: tz, times: slots, quietHours } = this.p.config.patrol
    if (!enabled) return
    if (this.flight) {
      // 有一条已由系统直接发出：整轮作废，剩下的马上另起一轮。
      if (this.p.escalations.lost(alertIds(this.flight))) this.drop(this.flight)
      else if (now - this.flight.at <= HOUR_MS / 2) return
      else this.finish(this.flight, undefined)
    }
    let state = this.state()
    if (!state) {
      state = { inboxSince: iso(now), runs: [], reminders: {} }
      this.save(state)
    }
    if (alerts.length)
      return this.#begin(state, {
        trigger: 'inbox',
        now,
        items: alerts.map((n) => this.#inboxEntry(n, '')),
      })
    const slot = dueSlot(now, state.lastSlot, slots, tz)
    const night = isQuietHours(now, quietHours, tz)
    const due = (this.p.store.withField('assistant-todos', 'status', 'open') as Todo[]).filter(
      (t) => t.status === 'open' && Date.parse(t.remindAt) <= now && (!night || t.urgency === 'urgent'),
    )
    if (slot !== null && !due.length) {
      if (state.deferred?.slot === slot) {
        if (now < state.deferred.until) return
      } else if (now - (lastUser() ?? -Infinity) < HOUR_MS / 4) {
        state.deferred = { slot, until: now + HOUR_MS / 2 }
        this.save(state)
        return
      }
    }
    if (slot === null && !(due.length && (!state.dueRetryAt || now >= Date.parse(state.dueRetryAt)))) return
    const items: Entry[] = []
    if (slot !== null) {
      state.lastSlot = iso(slot)
      delete state.deferred
      const active = new Set<string>()
      const remind = (kind: 'stuck' | 'decision', key: string, title: string, text: string, line: string) => {
        active.add(key)
        const rem = state.reminders[key]
        if (rem && (nextReminder({ ...rem, now, slots, tz })?.at ?? Infinity) > now) return
        items.push({ kind, key, title, text, line })
      }
      for (const w of this.ledger.all()) {
        const idle = now - (w.activity ?? w.createdAt)
        if (w.state === 'running' && idle > this.p.config.stallMinutes * 60000)
          remind('stuck', `s-${w.id}-${w.updatedAt}`, w.title, `${formatSpan(idle)}没动静`, `[进行中 · ${formatSpan(idle)}没动静] ${w.title}（${w.id}）`)
      }
      for (const a of this.ledger.actions()) {
        const waited = now - a.createdAt
        active.add(a.id)
        if (!night && waited >= 2 * HOUR_MS)
          remind('decision', a.id, a.title, `等你决定 ${formatSpan(waited)}了`, `[等你决定 · ${formatSpan(waited)}] ${a.title}：${a.brief}（${a.id}）`)
      }
      for (const v of this.ledger.pendingVerification()) {
        if (items.some((item) => item.line.includes(`（${v.id}）`))) continue
        items.push({
          kind: 'verify',
          key: `v-${v.id}`,
          title: v.title,
          text: '结果待核对',
          line: `[待核对] ${v.title}（${v.id}）：${v.conclusion}`,
        })
      }
      for (const key of Object.keys(state.reminders)) if (!active.has(key)) delete state.reminders[key]
    }
    for (const t of due) {
      const count = t.remindCount
      const final = !!(count && t.firstRemindedAt && (nextReminder({ firstAt: Date.parse(t.firstRemindedAt), count, now, slots, tz })?.final ?? true))
      const tag = [
        '待办',
        t.urgency === 'urgent' ? '紧急' : '',
        !final && t.dueAt ? describeDue(Date.parse(t.dueAt), now, tz) : '',
        final ? '提醒一周了，这次说一句「先不提了」' : `第 ${count + 1} 次提醒`,
      ]
        .filter(Boolean)
        .join(' · ')
      items.push({
        kind: 'todo',
        key: t.id,
        title: t.title,
        text: tag,
        urgency: t.urgency,
        final,
        remindAtSnap: t.remindAt,
        line: `[${tag}] ${t.title}（${t.id}）`,
      })
    }
    if (slot !== null)
      for (const n of this.ledger.notices.entries()) {
        const tag = inboxTag(n, (ms) => isQuietHours(ms, quietHours, tz), now)
        if (!n.seenAt && tag !== undefined) items.push(this.#inboxEntry(n, tag))
      }
    return this.#begin(state, { trigger: slot === null ? 'due' : 'slot', now, items, slotIndex: slot === null ? 0 : slotIndexOf(slot, slots, tz) })
  }
  #inboxEntry(notice: Notice, tag: string): Entry {
    const { id, title, text, urgency, retry } = this.ledger.notices.marked(notice)
    const source = this.p.sourceName(notice.source)
    return {
      kind: 'inbox',
      key: id,
      title,
      text,
      urgency,
      source,
      memoWriteFailures: retry?.failures,
      line: `[${['收件箱', source, urgency === 'urgent' ? '紧急' : '', tag].filter(Boolean).join(' · ')}] ${title}：${text}（${id.slice(0, 12)}）`,
    }
  }
  #begin(state: State, { trigger, now, items, slotIndex = 0 }: { trigger: Trigger; now: number; items: Entry[]; slotIndex?: number }): Round | undefined {
    const { timeZone: tz, times: slots } = this.p.config.patrol
    const id = uid()
    state.runs.push({ at: iso(now), trigger, items: items.length, ...(items.length ? { runId: id } : {}) })
    this.save(state)
    if (!items.length) return
    const text = formatPatrolMessage({ trigger, now, items, nextSlot: nextSlotAfter(now, slots, tz), slotIndex, tz })
    this.flight = { trigger, id, at: now, items, text, failures: [] }
    return this.flight
  }
  /** 这一轮要说的急事已由系统说了：不算失败，也不动其余条目。 */
  drop(round: Round) {
    if (this.flight !== round) return
    this.flight = undefined
    this.#record(round, (run) => {
      run.ended = 'dropped'
    })
  }
  #record(round: Round, change: (run: Run) => void) {
    const state = this.state()
    const run = state?.runs.find((r) => r.runId === round.id)
    if (!state || !run) return
    change(run)
    this.save(state)
  }
  finish(round: Round, result?: { reply: string; quiet: boolean; reason?: string; notPushed?: Turn['notPushed']; unsure?: boolean }) {
    if (this.flight !== round) return
    this.flight = undefined
    const alerts = alertIds(round)
    if (alerts.length && !result && round.acted) this.p.escalations.handOver(alerts)
    else if (alerts.length) this.p.escalations.settle(alerts, !result ? 'failed' : result.quiet ? 'quiet' : result.unsure ? 'unsure' : 'told')
    const state = this.state()
    const run = state?.runs.find((r) => r.runId === round.id)
    if (!state || !run) return
    const now = this.p.now(),
      stamp = iso(now)
    if (!result) {
      run.ended = 'failed'
      if (round.items.some((i) => i.kind === 'todo')) state.dueRetryAt = iso(now + HOUR_MS / 2)
    } else {
      // 没有主动推送的巡查回复在巡查记录上标明原因，不写通知。
      if (result.notPushed) run.notPushed = result.notPushed
      if (result.quiet) {
        run.quiet = true
        run.reason = result.reason
      } else run.said = [...result.reply].slice(0, 4000).join('')
      // 急事没打扰用户，或不确定有没有送到，都不算过目，留给例行巡查再提一次。
      const again = alerts.length > 0 && (result.quiet || result.unsure)
      const ids: string[] = []
      for (const item of round.items) {
        if (item.kind === 'inbox') {
          if (!again) ids.push(item.key)
        } else if (item.kind === 'todo') {
          delete state.dueRetryAt
          const t = this.p.store.get('assistant-todos', item.key) as Todo | undefined
          if (t?.status !== 'open' || t.remindAt !== item.remindAtSnap) continue
          t.firstRemindedAt ??= stamp
          t.lastRemindedAt = t.updatedAt = stamp
          t.remindCount++
          const { timeZone: tz, times: slots, quietHours } = this.p.config.patrol
          const next = item.final ? null : nextReminder({ firstAt: Date.parse(t.firstRemindedAt), count: t.remindCount, now, slots, tz })
          if (next) t.remindAt = iso(applyQuietShift(next.at, { urgency: t.urgency, quietHours, tz }).at)
          else {
            t.status = 'expired'
            t.closedAt = stamp
            t.closeNote = '提醒满一周，不再提醒'
          }
          this.p.store.put('assistant-todos', t.id, t)
        } else if (item.kind !== 'verify') {
          state.reminders[item.key] ??= { firstAt: now, count: 0 }
          state.reminders[item.key].count++
        }
      }
      this.ledger.notices.finish(ids, stamp, round.id, round.failures)
    }
    this.save(state)
  }
}
