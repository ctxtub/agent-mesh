/** 待办与便签：存取规则、提醒时间、给模型的摘要和工具。 */
import { uid } from '@agent-mesh/kernel/crypto'
import { MeshError, reasonOf } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import {
  DEFAULT_PATROL_TIMES,
  DEFAULT_QUIET_HOURS,
  firstSlotOfDay,
  formatLocal,
  formatLocalShort,
  formatLocalWithWeekday,
  formatTimeOfDay,
  isQuietHours,
  nextSlotAfter,
  parseQuietHours,
  prevSlotAtOrBefore,
  quietEndAfter,
  zonedParts,
  zonedToUtc,
} from './clock.ts'
import type { Ports } from './ports.ts'
import { toolTable } from './tool-table.ts'

const MAX_OPEN_TODOS = 50
const MAX_NOTES = 30
const TITLE_MAX_CHARS = 60
const TODO_DETAIL_MAX_CHARS = 500
const NOTE_DETAIL_MAX_CHARS = 1000
const CLOSE_NOTE_MAX_CHARS = 200
const CLOSED_KEEP_DAYS = 90
const CLOSED_KEEP_MAX = 300
const MEMO_RENDER_MAX_CHARS = 2000
const LIST_DEFAULT_LIMIT = 20
const LIST_MAX_LIMIT = 50
const HOUR_MS = 3600000
const DAY_MS = 24 * HOUR_MS

type Time = string | null
interface Common {
  id: string
  title: string
  detail: string
  createdAt: string
  updatedAt: string
}
export interface Todo extends Common {
  status: 'open' | 'done' | 'cancelled' | 'expired'
  /** 来自哪种轮次；网页上新建的算 user。 */
  createdIn: string
  urgency: 'normal' | 'urgent'
  dueAt: Time
  remindAt: string
  remindCount: number
  firstRemindedAt: Time
  lastRemindedAt: Time
  closedAt: Time
  closeNote: string
  workId: Time
}
export interface Note extends Common {
  expiresAt: Time
  status?: 'removed'
  removedAt?: string
}
interface Data {
  todos: Todo[]
  notes: Note[]
}
interface Settings {
  tz: string
  slots: readonly string[]
  quietHours: string
}
interface Env extends Settings {
  now: number
  createdIn: string
}
type Input = Partial<Record<'title' | 'detail' | 'urgency' | 'work_id' | 'id' | 'note' | 'status' | 'expires_at' | 'due_at' | 'remind_at', string>>

const TODO_STATUS_LABELS = { open: '进行中', done: '已办完', cancelled: '已取消', expired: '已过期' }
const charLen = (text: string) => [...text].length
const iso = (ms: number) => new Date(ms).toISOString()
const clean = (value = '') => value.trim()
const byDue = (a: Todo, b: Todo) => Date.parse(a.dueAt ?? a.remindAt) - Date.parse(b.dueAt ?? b.remindAt)

// ---- 时间 ----

/**
 * 解析模型给的时间：`YYYY-MM-DD HH:mm`（或 T 分隔、可带秒）按 tz 当本地时间；
 * 带 Z / 时区偏移的 ISO 按字面；只有日期 `YYYY-MM-DD` 取当天 23:59:59（本地）。
 * 返回时间戳；不合法抛 Error（文字直接给模型看）。
 */
export function parseLocalTime(text: string, tz: string = 'Asia/Shanghai') {
  const raw = text.trim()
  const bad = () => new Error(`时间格式不对：「${raw}」，请写成 YYYY-MM-DD HH:mm（本地时间）`)
  const local = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw)
  if (local) {
    const [y, mo, d] = [Number(local[1]), Number(local[2]), Number(local[3])]
    const hasTime = local[4] !== undefined
    const h = hasTime ? Number(local[4]) : 23
    const mi = hasTime ? Number(local[5]) : 59
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) throw bad()
    let ms = zonedToUtc(y, mo, d, h, mi, tz)
    if (!hasTime) ms += 59 * 1000
    const back = zonedParts(ms, tz)
    if (back.y !== y || back.m !== mo || back.d !== d) throw bad() // 例如 2 月 30 日
    return ms
  }
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return ms
  }
  throw bad()
}

/**
 * 没给 remind_at 时的默认提醒时刻：有到期时间就取到期前最近的一个巡查时点（已经过了就取到期时刻本身，
 * 到期也过了就取下一个时点）；没有到期时间取两小时后的下一个时点。
 */
export function defaultRemindAt({ dueMs, now, slots = DEFAULT_PATROL_TIMES, tz }: Partial<Settings> & { dueMs?: number; now: number }) {
  if (dueMs === undefined) return nextSlotAfter(now + 2 * HOUR_MS, slots, tz)
  const slot = prevSlotAtOrBefore(dueMs, slots, tz)
  if (slot !== null && slot > now) return slot
  return dueMs > now ? dueMs : nextSlotAfter(now, slots, tz)
}

/**
 * 提醒时刻落在免打扰里且为 normal 就改到免打扰结束（当天或次日早上）。
 * 返回 { at, shifted }；shifted 为真时调用方要在返回里告诉模型改成了几点。
 */
export function applyQuietShift(remindMs: number, { urgency = 'normal', quietHours = DEFAULT_QUIET_HOURS, tz }: Partial<Settings> & { urgency?: string } = {}) {
  if (urgency === 'urgent' || !isQuietHours(remindMs, quietHours, tz)) return { at: remindMs, shifted: false }
  return { at: quietEndAfter(remindMs, quietHours, tz), shifted: true }
}

/**
 * 退避表：第一次提醒那天记 D0，提醒日依次是 D0（两次）、D1、D3、D7，D7 那次是最后一次。
 * 同一天第二次取「第一次 + 4 小时」之后的下一个时点，当天没有就落到 D1 第一个时点（此时 D1 那次并入，不重复提醒）；
 * D1、D3、D7 取当天第一个时点。
 * firstAt：第一次提醒的实际时刻；count：已经提醒过几次（≥ 1）；now：只用来保证不排到过去。
 * 返回 { at, final }，已经提醒完整张表返回 null（调用方把待办标 expired）。
 */
export function nextReminder({ firstAt, count, now, slots = DEFAULT_PATROL_TIMES, tz }: Partial<Settings> & { firstAt: number; count: number; now: number }) {
  const day = (ms: number) => formatLocal(ms, tz).slice(0, 10)
  const second = nextSlotAfter(firstAt + 4 * HOUR_MS - 1, slots, tz) // ≥ 第一次 + 4 小时
  const times = [firstAt, day(second) === day(firstAt) ? second : firstSlotOfDay(firstAt, 1, slots, tz)]
  for (const offset of [1, 3, 7]) times.push(firstSlotOfDay(firstAt, offset, slots, tz))
  const list = times.filter((t, i) => i === 0 || t > times[i - 1])
  return count < list.length ? { at: Math.max(list[count], now), final: count === list.length - 1 } : null
}

// ---- 清理 ----

/** 便签的结束时间戳，进行中返回 null。已删除时以删除时间为准。 */
export function noteClosedAt({ status, removedAt, updatedAt, expiresAt }: Note, now: number) {
  if (status === 'removed') return Date.parse(removedAt ?? updatedAt)
  const at = expiresAt ? Date.parse(expiresAt) : Infinity
  return at <= now ? at : null
}
const todoClosedAt = ({ status, closedAt, updatedAt }: Todo) => (status === 'open' ? null : Date.parse(closedAt ?? updatedAt))
const activeNotes = ({ notes }: Data, now: number) => notes.filter((n) => noteClosedAt(n, now) === null)

/** 已结束的条目里该清掉的：超过保留天数，或超出保留条数。 */
function outdated<T>(items: T[], now: number, closedAt: (item: T) => number | null) {
  return items
    .flatMap((item) => {
      const at = closedAt(item)
      return at === null ? [] : [{ item, at }]
    })
    .sort((a, b) => b.at - a.at)
    .filter(({ at }, i) => at < now - CLOSED_KEEP_DAYS * DAY_MS || i >= CLOSED_KEEP_MAX)
    .map(({ item }) => item)
}

// ---- 增改查：就地改 memo，返回给工具拼人话的信息；失败抛 Error，文字直接给模型看 ----

function newId(prefix: string, existing: { id: string }[]) {
  for (;;) {
    const id = `${prefix}-${uid().slice(0, 4)}`
    if (!existing.some((x) => x.id === id)) return id
  }
}
function limited(label: string, text: string, max: number) {
  const len = charLen(text)
  if (len > max) throw new Error(`${label}最长 ${max} 字（现在 ${len} 字）`)
  return text
}
function titled(kind: '待办' | '便签', value: string | undefined) {
  const title = clean(value)
  if (!title) throw new Error(`${kind}标题不能为空`)
  return limited(`${kind}标题`, title, TITLE_MAX_CHARS)
}
/** 待办详情超长时截断照记，不让整条待办记不上；cut 为截掉的字数。 */
function clipDetail(value: string | undefined) {
  const chars = [...clean(value)]
  return { detail: chars.slice(0, TODO_DETAIL_MAX_CHARS).join('').trimEnd(), cut: Math.max(0, chars.length - TODO_DETAIL_MAX_CHARS) }
}
function urgencyOf(value = 'normal') {
  if (value !== 'urgent' && value !== 'normal') throw new Error('urgency 只能是 normal 或 urgent')
  return value
}
function find<T extends { id: string }>(kind: '待办' | '便签', items: T[], value: string | undefined) {
  const id = clean(value)
  if (!id) throw new Error(`缺少${kind}编号（id）`)
  const item = items.find((x) => x.id === id)
  if (!item) throw new Error(`找不到${kind}：${id}`)
  return item
}

function addTodo({ todos }: Data, input: Input, { now, tz, slots, quietHours, createdIn }: Env) {
  const title = titled('待办', input.title)
  const { detail, cut } = clipDetail(input.detail)
  if (todos.filter((t) => t.status === 'open').length >= MAX_OPEN_TODOS) throw new Error(`进行中的待办已有 ${MAX_OPEN_TODOS} 条，先办完或划掉一些再记`)
  const dueMs = input.due_at ? parseLocalTime(input.due_at, tz) : undefined
  const urgency = urgencyOf(input.urgency)
  const wanted = input.remind_at ? parseLocalTime(input.remind_at, tz) : defaultRemindAt({ dueMs, now, slots, tz })
  const { at, shifted } = applyQuietShift(wanted, { urgency, quietHours, tz })
  const todo: Todo = {
    id: newId('t', todos),
    title,
    detail,
    status: 'open',
    createdAt: iso(now),
    updatedAt: iso(now),
    createdIn,
    dueAt: dueMs === undefined ? null : iso(dueMs),
    remindAt: iso(at),
    urgency,
    remindCount: 0,
    firstRemindedAt: null,
    lastRemindedAt: null,
    workId: clean(input.work_id) || null,
    closedAt: null,
    closeNote: '',
  }
  return { todo, shifted, cut }
}

/** 改时间、标题、详情，或关掉（done / cancelled）。 */
function updateTodo({ todos }: Data, input: Input, { now, tz, quietHours }: Env) {
  const todo = find('待办', todos, input.id)
  if (todo.status !== 'open') throw new Error(`待办「${todo.title}」已经关闭（${todo.status}），不能再改`)
  let shifted = false
  let cut = 0
  if (input.title !== undefined) todo.title = titled('待办', input.title)
  if (input.detail !== undefined) ({ detail: todo.detail, cut } = clipDetail(input.detail))
  if (input.due_at !== undefined) todo.dueAt = clean(input.due_at) ? iso(parseLocalTime(input.due_at, tz)) : null
  if (input.urgency !== undefined) todo.urgency = urgencyOf(input.urgency)
  if (input.remind_at !== undefined || input.urgency !== undefined) {
    const wanted = input.remind_at !== undefined ? parseLocalTime(input.remind_at, tz) : Date.parse(todo.remindAt)
    const moved = applyQuietShift(wanted, { urgency: todo.urgency, quietHours, tz })
    todo.remindAt = iso(moved.at)
    shifted = moved.shifted
  }
  const status = clean(input.status)
  if (status) {
    if (status !== 'done' && status !== 'cancelled') throw new Error('status 只能是 done 或 cancelled')
    todo.closeNote = limited('关闭原因', clean(input.note), CLOSE_NOTE_MAX_CHARS)
    todo.status = status
    todo.closedAt = iso(now)
  }
  todo.updatedAt = iso(now)
  return { todo, shifted, cut }
}

/** open（默认，按到期 / 提醒时间升序）、closed（按关闭时间倒序）或 all。 */
function listTodos({ todos }: Data, { status = 'open', limit }: { status?: string; limit?: number }) {
  if (!['open', 'closed', 'all'].includes(status)) throw new Error('status 只能是 open、closed 或 all')
  const cap = Math.min(Math.max(limit || LIST_DEFAULT_LIMIT, 1), LIST_MAX_LIMIT)
  const open = todos.filter((t) => t.status === 'open').sort(byDue)
  const closed = todos.filter((t) => t.status !== 'open').sort((a, b) => todoClosedAt(b)! - todoClosedAt(a)!)
  const all = status === 'open' ? open : status === 'closed' ? closed : [...open, ...closed]
  return { items: all.slice(0, cap), total: all.length }
}

function ensureNoteRoom(memo: Data, now: number) {
  if (activeNotes(memo, now).length >= MAX_NOTES) throw new Error(`进行中的便签已有 ${MAX_NOTES} 条，先删掉一些再记`)
}
function expiryOf(value: string | undefined, { now, tz }: Env): Time {
  if (!clean(value)) return null
  const at = parseLocalTime(value!, tz)
  if (at <= now) throw new Error('有效期已经过了，请写一个未来的时间')
  return iso(at)
}
function addNote(memo: Data, input: Input, env: Env): Note {
  const title = titled('便签', input.title)
  const detail = limited('便签详情', clean(input.detail), NOTE_DETAIL_MAX_CHARS)
  const expiresAt = expiryOf(input.expires_at, env)
  ensureNoteRoom(memo, env.now)
  return { id: newId('n', memo.notes), title, detail, expiresAt, createdAt: iso(env.now), updatedAt: iso(env.now) }
}
/** 改标题、详情、有效期，或以 status: removed 删除；detail、expires_at 传空串清空。 */
function updateNote(memo: Data, input: Input, env: Env): Note {
  const note = find('便签', memo.notes, input.id)
  if (note.status === 'removed') throw new Error('这条便签已经删除了')
  const status = clean(input.status)
  if (status && status !== 'removed') throw new Error('status 只能是 removed')
  if (status) {
    note.status = 'removed'
    note.removedAt = iso(env.now)
  } else {
    if (input.expires_at !== undefined) {
      const expiresAt = expiryOf(input.expires_at, env)
      // 过期的便签改有效期等于重新启用，要占名额。
      if (noteClosedAt(note, env.now) !== null) ensureNoteRoom(memo, env.now)
      note.expiresAt = expiresAt
    }
    if (input.title !== undefined) note.title = titled('便签', input.title)
    if (input.detail !== undefined) note.detail = limited('便签详情', clean(input.detail), NOTE_DETAIL_MAX_CHARS)
  }
  note.updatedAt = iso(env.now)
  return note
}

// ---- 给模型看的文字 ----

/** 一条待办的一行说明，工具返回与摘要共用。 */
function describeTodo(todo: Todo, tz: string) {
  const at = (value: string) => formatLocalShort(Date.parse(value), tz)
  const parts = [`${todo.id} ${todo.title}`]
  if (todo.urgency === 'urgent') parts.push('紧急')
  if (todo.dueAt) parts.push(`到期 ${at(todo.dueAt)}`)
  if (todo.status === 'open') {
    parts.push(`下次提醒 ${at(todo.remindAt)}`)
    if (todo.remindCount > 0) parts.push(`已提醒 ${todo.remindCount} 次`)
  } else {
    parts.push([TODO_STATUS_LABELS[todo.status], todo.closedAt && at(todo.closedAt)].filter(Boolean).join(' '))
    if (todo.closeNote) parts.push(todo.closeNote)
  }
  if (todo.detail) parts.push('有详情')
  return parts.join(' · ')
}
function describeNote(note: Note, tz: string) {
  const until = note.expiresAt ? `（有效到 ${formatLocalShort(Date.parse(note.expiresAt), tz)}）` : ''
  return `${note.id} ${note.title}${until}${note.detail ? ' · 有详情' : ''}`
}
function todoDetail(todo: Todo, tz: string) {
  const at = (value: Time) => (value ? formatLocal(Date.parse(value), tz) : '无')
  return [
    `${todo.id} ${todo.title}`,
    `状态：${TODO_STATUS_LABELS[todo.status]}${todo.urgency === 'urgent' ? '（紧急）' : ''}`,
    `到期时间：${at(todo.dueAt)}`,
    `提醒时间：${at(todo.remindAt)}`,
    `提醒次数：${todo.remindCount}`,
    `关联任务：${todo.workId ?? '无'}`,
    ...(todo.closedAt ? [`关闭时间：${at(todo.closedAt)}`] : []),
    `关闭原因：${todo.closeNote || '无'}`,
    `创建时间：${at(todo.createdAt)}`,
    `更新时间：${at(todo.updatedAt)}`,
    '',
    todo.detail ? `详情：\n${todo.detail}` : '详情：（无）',
  ].join('\n')
}
function noteDetail(note: Note, tz: string, now: number) {
  const at = (ms: number) => formatLocal(ms, tz)
  const closedAt = noteClosedAt(note, now)
  return [
    `${note.id} ${note.title}`,
    `有效期：${note.expiresAt ? at(Date.parse(note.expiresAt)) : '长期'}`,
    `创建时间：${at(Date.parse(note.createdAt))}`,
    `更新时间：${at(Date.parse(note.updatedAt))}`,
    ...(closedAt === null ? [] : [`状态：${note.status === 'removed' ? '已删除' : '已过期'}`, `结束时间：${at(closedAt)}`]),
    '',
    note.detail ? `详情：\n${note.detail}` : '详情：（无）',
  ].join('\n')
}

/** 每轮注入的摘要，便签在前、待办在后；放不下的略过，末尾说明还有几条没列出。 */
function renderMemo(memo: Data, now: number, tz: string, maxChars: number) {
  const notes = activeNotes(memo, now)
  const todos = memo.todos.filter((t) => t.status === 'open').sort(byDue)
  if (!notes.length && !todos.length) return ''
  const lines = [`现在是 ${formatLocalWithWeekday(now, tz)}（${tz}）。`]
  const HINT = 36 // 一行「还有 N 条没列出」的长度
  let used = charLen(lines[0])
  const push = (line: string) => {
    lines.push(line)
    used += 1 + charLen(line)
  }
  const section = (title: string, rows: string[], reserve: number, hint: (skipped: number) => string) => {
    if (!rows.length) return
    push(title)
    let skipped = 0
    for (const row of rows) {
      if (used + 1 + charLen(row) + reserve <= maxChars) push(row)
      else skipped++
    }
    if (skipped) push(hint(skipped))
  }
  section(
    '便签：',
    notes.map((n) => `- ${describeNote(n, tz)}`),
    todos.length ? 2 * HINT + 8 : HINT,
    (n) => `（还有 ${n} 条便签没列出，用 note_list 查看）`,
  )
  section(
    '进行中的待办：',
    todos.map((t) => `- ${describeTodo(t, tz)}`),
    HINT,
    (n) => `（还有 ${n} 条待办没列出，用 todo_list 查看）`,
  )
  return lines.join('\n')
}

export class Memo {
  constructor(private readonly p: { store: Ports['store']; now: () => number; env: () => Settings }) {}
  read(): Data {
    // KV 按键排序并附带 key，恢复创建顺序，避免把存储元数据写回。
    const rows = <T extends Todo | Note>(bucket: string) =>
      (this.p.store.all(bucket) as (T & { key: string })[])
        .map(({ key: _, ...row }) => row as unknown as T)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    return { todos: rows<Todo>('assistant-todos'), notes: rows<Note>('assistant-notes') }
  }
  render(now: number) {
    const body = renderMemo(this.read(), now, this.p.env().tz, MEMO_RENDER_MAX_CHARS - '<memo></memo>'.length)
    return body ? `<memo>${body}</memo>` : ''
  }
  /** 清掉过期和超量的已结束条目，返回清掉的条数。 */
  prune(now: number) {
    const { todos, notes } = this.read()
    const drop = [
      ...outdated(todos, now, todoClosedAt).map(({ id }) => ['assistant-todos', id]),
      ...outdated(notes, now, (n) => noteClosedAt(n, now)).map(({ id }) => ['assistant-notes', id]),
    ]
    for (const [bucket, id] of drop) this.p.store.del(bucket, id)
    return drop.length
  }
  /** 用户在网页上新建或修改一条待办、便签，规则与助理的工具一致。 */
  edit(kind: 'todo' | 'note', input: Input) {
    const env = { ...this.p.env(), now: this.p.now(), createdIn: 'user' }
    const data = this.read()
    try {
      const row =
        kind === 'todo' ? (input.id ? updateTodo(data, input, env) : addTodo(data, input, env)).todo : (input.id ? updateNote : addNote)(data, input, env)
      this.p.store.put(`assistant-${kind}s`, row.id, row)
      return { id: row.id }
    } catch (e) {
      throw new MeshError(-32602, reasonOf(e))
    }
  }
  tools(origin: string) {
    const { tools, add } = toolTable()
    const settings = this.p.env()
    const { tz } = settings
    const env = (): Env => ({ ...settings, now: this.p.now(), createdIn: origin })
    const q = parseQuietHours(settings.quietHours)!
    const clock = (minutes: number) => formatTimeOfDay(minutes).replace(/^0/, '')
    const end = clock(q.end)
    const slots = settings.slots.map((x) => x.replace(/^0/, '').replace(/:00$/, '')).join('/')
    const saveTodo = (label: string, { todo, shifted, cut }: { todo: Todo; shifted: boolean; cut: number }) => {
      this.p.store.put('assistant-todos', todo.id, todo)
      return [
        `${label}：${describeTodo(todo, tz)}。`,
        shifted ? `提醒时间落在免打扰时段，已改到 ${formatLocalShort(Date.parse(todo.remindAt), tz)}。` : '',
        cut ? `详情超过 ${TODO_DETAIL_MAX_CHARS} 字，只记下前 ${TODO_DETAIL_MAX_CHARS} 字（截掉末尾 ${cut} 字）。` : '',
      ].join('')
    }

    add(
      'todo_add',
      `记一条待办：答应用户的事、要盯的事、短期提醒。remind_at 到点就单独提醒，不等巡查时点。没写 remind_at 时按 due_at 或两小时后的下一个巡查时点（${slots} 点）自动定；落在免打扰时段（${clock(q.start)}–${end}）且 urgency 为 normal 会改到 ${end}，返回里会说明。时间一律写本地时间 YYYY-MM-DD HH:mm。`,
      {
        title: Type.String({ description: '待办标题，一句话（最长 60 字）。' }),
        detail: Type.Optional(Type.String({ description: '补充说明（最长 500 字，超出的部分截掉）。' })),
        due_at: Type.Optional(Type.String({ description: '到期时间，本地时间 YYYY-MM-DD HH:mm。' })),
        remind_at: Type.Optional(Type.String({ description: '想被提醒的时间，本地时间 YYYY-MM-DD HH:mm；不写由系统定。' })),
        urgency: Type.Optional(
          Type.String({
            description: `normal（默认）夜里改到 ${end}；urgent 夜里也准点提醒，只在用户明确要在夜里被提醒、或等到 ${end.replace(/:00$/, '')} 点就来不及时用。`,
            enum: ['normal', 'urgent'],
          }),
        ),
        work_id: Type.Optional(Type.String({ description: '关联的任务编号。' })),
      },
      (args) => saveTodo('已记下待办', addTodo(this.read(), args, env())),
    )
    add(
      'todo_update',
      '改待办的提醒时间、到期时间、标题、详情，或把它关掉（办完 done、不用了 cancelled，note 写原因）。',
      {
        id: Type.String({ description: '待办编号（t- 开头）。' }),
        urgency: Type.Optional(Type.String({ description: '紧急程度，含义见 todo_add；改为 normal 时会按免打扰规则改时。', enum: ['normal', 'urgent'] })),
        status: Type.Optional(Type.String({ description: '关掉待办：done 办完了，cancelled 不用了。', enum: ['done', 'cancelled'] })),
        remind_at: Type.Optional(Type.String({ description: '新的提醒时间，本地时间 YYYY-MM-DD HH:mm。' })),
        due_at: Type.Optional(Type.String({ description: '新的到期时间，本地时间 YYYY-MM-DD HH:mm；传空字符串表示清空。' })),
        title: Type.Optional(Type.String({ description: '新标题（最长 60 字）。' })),
        detail: Type.Optional(Type.String({ description: '新详情（最长 500 字，超出的部分截掉）；传空字符串表示清空。' })),
        note: Type.Optional(Type.String({ description: '关掉时写原因，例如「用户说已交」。' })),
      },
      (args) => {
        const saved = updateTodo(this.read(), args, env())
        return saveTodo(saved.todo.status === 'open' ? '已更新待办' : '已关掉待办', saved)
      },
    )
    add(
      'todo_list',
      '查看待办。默认只看进行中的；查已经办完、取消、过期的历史用 closed，两种都要用 all。',
      {
        status: Type.Optional(Type.String({ description: '看哪些：open 进行中（默认）、closed 已关闭、all 全部。', enum: ['open', 'closed', 'all'] })),
        limit: Type.Optional(Type.Integer({ description: '最多返回几条，默认 20，最多 50。' })),
      },
      (args) => {
        const { items, total } = listTodos(this.read(), args)
        if (!items.length) return '没有符合条件的待办。'
        const lines = items.map((t) => `- ${describeTodo(t, tz)}`)
        if (total > items.length) lines.push(`（共 ${total} 条，只列前 ${items.length} 条）`)
        return lines.join('\n')
      },
    )
    add('todo_read', '按编号读一条待办的全部信息，包括详情全文和关闭原因。', { id: Type.String({ description: '待办编号（t- 开头）。' }) }, ({ id }) =>
      todoDetail(find('待办', this.read().todos, id), tz),
    )
    add(
      'note_add',
      '记一条便签：不需要行动、但要记着的背景（用户这周出差、某个价格）。标题一句话说清是什么，细节写 detail。任务的结果不用记（用 work_read 能读到），经验和用户的偏好、决定，有记忆工具就写进记忆，没有就记便签。会变的事写有效期 expires_at，过期后从摘要和 note_list 移除。',
      {
        title: Type.String({ description: '便签标题，一句话（最长 60 字）。' }),
        detail: Type.Optional(Type.String({ description: '细节（最长 1000 字）。' })),
        expires_at: Type.Optional(Type.String({ description: '有效期，本地时间 YYYY-MM-DD HH:mm 或只写日期 YYYY-MM-DD（算到当天结束）。' })),
      },
      (args) => {
        const note = addNote(this.read(), args, env())
        this.p.store.put('assistant-notes', note.id, note)
        return `已记下便签：${describeNote(note, tz)}`
      },
    )
    add(
      'note_update',
      '改便签的标题、详情或有效期，或写 status: removed 删除。可延长过期便签的有效期，已删除的便签不能再改。',
      {
        id: Type.String({ description: '便签编号（n- 开头）。' }),
        title: Type.Optional(Type.String({ description: '便签标题，一句话（最长 60 字）。' })),
        detail: Type.Optional(Type.String({ description: '细节（最长 1000 字）；传空字符串表示清空。' })),
        expires_at: Type.Optional(Type.String({ description: '有效期，本地时间 YYYY-MM-DD HH:mm 或只写日期 YYYY-MM-DD（算到当天结束）。' })),
        status: Type.Optional(Type.String({ description: '写 removed 将便签删除，移到已结束。', enum: ['removed'] })),
      },
      (args) => {
        const note = updateNote(this.read(), args, env())
        this.p.store.put('assistant-notes', note.id, note)
        return note.status === 'removed' ? `已删掉便签：${note.id} ${note.title}` : `已更新便签：${describeNote(note, tz)}`
      },
    )
    add('note_list', '查看进行中的全部便签（每轮摘要里列不下的也在这里）。', {}, () => {
      const lines = activeNotes(this.read(), this.p.now()).map((n) => `- ${describeNote(n, tz)}`)
      return lines.length ? lines.join('\n') : '没有进行中的便签。'
    })
    add(
      'note_read',
      '按编号读一条便签的详情全文。已结束的便签也能读，返回其状态和结束时间。',
      { id: Type.String({ description: '便签编号（n- 开头）。' }) },
      ({ id }) => noteDetail(find('便签', this.read().notes, id), tz, this.p.now()),
    )

    for (const tool of tools.values()) {
      const { run } = tool
      tool.run = async (raw) => {
        try {
          return await run(raw)
        } catch (e) {
          return { error: reasonOf(e) }
        }
      }
    }
    return tools
  }
}
