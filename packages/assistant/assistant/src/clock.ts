/** 助理的时间换算：巡查时点、免打扰时段和时区里的日期。 */
export const DEFAULT_PATROL_TIMES = Object.freeze(['09:00', '14:00', '19:00', '23:00'])
export const DEFAULT_QUIET_HOURS = '23:00-09:00'

/** 'HH:mm' → 当天第几分钟；不合法返回 null。 */
export function parseTimeOfDay(text: unknown) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  return h <= 23 && mi <= 59 ? h * 60 + mi : null
}

export function formatTimeOfDay(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** 巡查时点列表规范化：去重、排序；有任何一项不合法或为空就整体回落默认。返回 'HH:mm' 数组。 */
export function normalizePatrolTimes(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_PATROL_TIMES]
  const mins = value.map(parseTimeOfDay)
  if (!mins.every((x) => x !== null)) return [...DEFAULT_PATROL_TIMES]
  return [...new Set(mins)].sort((a, b) => a - b).map(formatTimeOfDay)
}

/** 'HH:mm-HH:mm' → { start, end }（分钟，可跨午夜）；不合法返回 null。 */
export function parseQuietHours(text: unknown) {
  const m = /^\s*(\d{1,2}:\d{2})\s*[-–—~]\s*(\d{1,2}:\d{2})\s*$/.exec(String(text ?? ''))
  if (!m) return null
  const start = parseTimeOfDay(m[1])
  const end = parseTimeOfDay(m[2])
  return start === null || end === null || start === end ? null : { start, end }
}

const DAY_MS = 86400000
const formatterCache = new Map<string, Intl.DateTimeFormat>()
function formatterFor(tz: string = 'Asia/Shanghai') {
  let f = formatterCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
    formatterCache.set(tz, f)
  }
  return f
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']
const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

/** 时间戳在某时区的本地各部分：{ y, m, d, h, mi, s, dow }。 */
export function zonedParts(ms: number, tz: string = 'Asia/Shanghai') {
  const parts: Record<string, string> = {}
  for (const p of formatterFor(tz).formatToParts(new Date(ms))) parts[p.type] = p.value
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    h: Number(parts.hour) % 24,
    mi: Number(parts.minute),
    s: Number(parts.second),
    dow: WEEKDAY_INDEX[parts.weekday] ?? 0,
  }
}

/** 本地时间（可超出范围，会进位）→ 时间戳。 */
export function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string = 'Asia/Shanghai') {
  const wall = Date.UTC(y, m - 1, d, h, mi, 0)
  let guess = wall
  // 两次修正足以处理夏令时边界
  for (let i = 0; i < 2; i += 1) {
    const p = zonedParts(guess, tz)
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s)
    guess -= shown - wall
  }
  return guess
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 'YYYY-MM-DD HH:mm'（本地时间）。 */
export function formatLocal(ms: number, tz: string = 'Asia/Shanghai') {
  const p = zonedParts(ms, tz)
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.h)}:${pad2(p.mi)}`
}

/** 'MM-DD HH:mm'（本地时间，注入文本用）。 */
export function formatLocalShort(ms: number, tz: string = 'Asia/Shanghai') {
  return formatLocal(ms, tz).slice(5)
}

/** '2026-11-16 周一 14:00'。 */
export function formatLocalWithWeekday(ms: number, tz: string = 'Asia/Shanghai') {
  const p = zonedParts(ms, tz)
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)} 周${WEEKDAYS[p.dow]} ${pad2(p.h)}:${pad2(p.mi)}`
}

/** 解析 slots（'HH:mm' 数组）为升序分钟数组，不合法回落默认。 */
function slotMinutes(slots: readonly string[] = DEFAULT_PATROL_TIMES) {
  return normalizePatrolTimes(slots).map((x) => Number(parseTimeOfDay(x)))
}

/** 本地 ms 所在日的第 dayOffset 天、某分钟的时间戳。 */
function atLocalMinute(ms: number, tz: string = 'Asia/Shanghai', dayOffset: number, minutes: number) {
  const p = zonedParts(ms, tz)
  return zonedToUtc(p.y, p.m, p.d + dayOffset, Math.floor(minutes / 60), minutes % 60, tz)
}

/** 严格晚于 ms 的下一个巡查时点（时间戳）。 */
export function nextSlotAfter(ms: number, slots: readonly string[] = DEFAULT_PATROL_TIMES, tz: string = 'Asia/Shanghai') {
  const mins = slotMinutes(slots)
  for (let day = 0; day <= 2; day += 1) {
    for (const mm of mins) {
      const t = atLocalMinute(ms, tz, day, mm)
      if (t > ms) return t
    }
  }
  return ms + DAY_MS
}

/** 不晚于 ms 的最近一个巡查时点（时间戳）；往前找三天，没有返回 null。 */
export function prevSlotAtOrBefore(ms: number, slots: readonly string[] = DEFAULT_PATROL_TIMES, tz: string = 'Asia/Shanghai') {
  const mins = slotMinutes(slots)
  for (let day = 0; day >= -3; day -= 1) {
    for (let i = mins.length - 1; i >= 0; i -= 1) {
      const t = atLocalMinute(ms, tz, day, mins[i])
      if (t <= ms) return t
    }
  }
  return null
}

/** ms 所在本地日之后 dayOffset 天的第一个时点（时间戳）。 */
export function firstSlotOfDay(ms: number, dayOffset: number, slots: readonly string[] = DEFAULT_PATROL_TIMES, tz: string = 'Asia/Shanghai') {
  return atLocalMinute(ms, tz, dayOffset, slotMinutes(slots)[0])
}

/**
 * 是否在免打扰里：起点之后、终点之前（起点那一分钟本身不算，它是当天收尾那次巡查的时点）。
 * quietHours 不合法按默认。
 */
export function isQuietHours(ms: number, quietHours = DEFAULT_QUIET_HOURS, tz = 'Asia/Shanghai') {
  const q = parseQuietHours(quietHours) ?? { start: 1380, end: 540 }
  const p = zonedParts(ms, tz)
  const m = p.h * 60 + p.mi
  return q.start < q.end ? m > q.start && m < q.end : m > q.start || m < q.end
}

/** 免打扰结束的那个时刻（晚于 ms 的最近一次）；用于把夜里的提醒挪到早上。 */
export function quietEndAfter(ms: number, quietHours = DEFAULT_QUIET_HOURS, tz = 'Asia/Shanghai') {
  const q = parseQuietHours(quietHours) ?? { start: 1380, end: 540 }
  const p = zonedParts(ms, tz)
  const m = p.h * 60 + p.mi
  return atLocalMinute(ms, tz, m < q.end ? 0 : 1, q.end)
}
/** 启动补漏窗口：只补过去 60 分钟内的时点，更早的不补。 */
const PATROL_CATCHUP_MS = 60 * 60 * 1000
const asMs = (value: string | number) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 现在该不该跑「例行巡查」：不晚于 now 的最近一个时点，还没跑过（晚于 lastSlot），且没超过补漏窗口 → 返回该时点的时间戳；否则 null。
 * lastSlot 是上次已处理的时点（ISO 字符串或时间戳，没有就是 null）。
 */
export function dueSlot(
  now: number,
  lastSlot: string | number | null | undefined,
  slots: readonly string[] = DEFAULT_PATROL_TIMES,
  tz: string = 'Asia/Shanghai',
  { catchupMs = PATROL_CATCHUP_MS } = {},
) {
  const slot = prevSlotAtOrBefore(now, slots, tz)
  if (slot === null || now - slot > catchupMs) return null
  const last = lastSlot === null || lastSlot === undefined ? null : asMs(lastSlot)
  return last !== null && slot <= last ? null : slot
}

/** 一个时点是当天的第几个（从 1 起）；对不上返回 0。 */
export function slotIndexOf(slotMs: number, slots: readonly string[] = DEFAULT_PATROL_TIMES, tz: string = 'Asia/Shanghai') {
  const p = zonedParts(slotMs, tz)
  const idx = slotMinutes(slots).indexOf(p.h * 60 + p.mi)
  return idx + 1
}

/** 北京时间的当前时刻、日期和 HH:mm。 */
export function beijing(now: number) {
  const local = new Date(now + 28800000).toISOString()
  const minute = local.slice(11, 16)
  return { now: `${local.slice(0, -1)}+08:00`, day: local.slice(0, 10), minute }
}
