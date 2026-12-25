/**
 * 定时任务用的 RRULE 子集：一行 `DTSTART;TZID=<IANA>:…` 加一行 `RRULE:`，FREQ 限 MINUTELY 到 WEEKLY。
 * 按 TZID 的本地时间展开；夏令时跳过的时刻不算一次，重复的时刻取第一次。DTSTART 不满足规则时也不算一次。
 */
import { MeshError } from '@agent-mesh/kernel/errors'

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const WEEK = 7 * DAY
/** COUNT 上限保护。 */
const RRULE_MAX_COUNT = 100_000
/** 单次查询最多扫描的周期数；规则在此范围内不产生时刻视为没有时刻。 */
const MAX_STEPS = 2_000_000
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const FREQS = ['MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY'] as const
const KEYS = new Set(['FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE', 'BYDAY', 'COUNT'])

export type Freq = (typeof FREQS)[number]

export interface ParsedRule {
  tzid: string
  freq: Freq
  interval: number
  /** DTSTART 的本地「无时区」毫秒（把本地分量当 UTC 编码）。 */
  startLocal: number
  /** 展开或限定用的小时集合（升序）；HOURLY/MINUTELY 下 null 表示不限定。 */
  hours: number[] | null
  /** 展开或限定用的分钟集合（升序）；MINUTELY 下 null 表示不限定。 */
  minutes: number[] | null
  /** 星期集合（0=周日）；DAILY/HOURLY/MINUTELY 下 null 表示不限定。 */
  days: number[] | null
  second: number
  count: number | null
  /** 第 0 个周期的本地起点与周期长度。 */
  periodStart: number
  periodLen: number
  text: string
}

const bad = (message: string): never => {
  throw new MeshError(-32602, `rrule: ${message}`)
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz)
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
    })
    formatters.set(tz, f)
  }
  return f
}

/** 某一 UTC 时刻在 tz 的偏移（毫秒，本地 − UTC）。 */
function offsetAt(tz: string, utc: number): number {
  const p: Record<string, number> = {}
  for (const part of formatter(tz).formatToParts(new Date(utc))) if (part.type !== 'literal') p[part.type] = Number(part.value)
  const local = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second)
  return local - Math.floor(utc / 1000) * 1000
}

/** UTC 时刻对应的本地无时区毫秒。 */
function toLocal(tz: string, utc: number): number {
  return utc + offsetAt(tz, utc)
}

/** 本地无时区毫秒换算 UTC：不存在（夏令时跳过）返回 null，重复取较早的一次。 */
function fromLocal(tz: string, local: number): number | null {
  const offsets = new Set([offsetAt(tz, local - DAY), offsetAt(tz, local), offsetAt(tz, local + DAY)])
  let best: number | null = null
  for (const o of offsets) {
    const utc = local - o
    if (offsetAt(tz, utc) === o && (best === null || utc < best)) best = utc
  }
  return best
}

function intList(value: string, key: string, min: number, max: number): number[] {
  const out = new Set<number>()
  for (const item of value.split(',')) {
    if (!/^\d{1,2}$/.test(item)) bad(`${key} must be a list of integers ${min}..${max}`)
    const n = Number(item)
    if (n < min || n > max) bad(`${key} value ${item} is out of range ${min}..${max}`)
    out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

/** 解析两行 RRULE 文本；任何不认的写法都抛 -32602。 */
export function parseRrule(text: string): ParsedRule {
  if (typeof text !== 'string' || !text.trim()) bad('must be a non-empty string')
  const lines = text.trim().split(/\r?\n/)
  if (lines.length !== 2) bad('expected exactly two lines: DTSTART;TZID=… and RRULE:…')
  const dt = /^DTSTART;TZID=([A-Za-z0-9_+\-/]+):(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(lines[0])
  if (!dt) bad('first line must be DTSTART;TZID=<IANA zone>:YYYYMMDDTHHMMSS')
  const [, tzid, ys, mos, ds, hs, mis, ss] = dt as RegExpExecArray
  try {
    formatter(tzid).format(0)
  } catch {
    bad(`unknown TZID ${tzid}`)
  }
  const [y, mo, d, h, mi, s] = [ys, mos, ds, hs, mis, ss].map(Number)
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59 || d < 1) bad('DTSTART is out of range')
  const startLocal = Date.UTC(y, mo - 1, d, h, mi, s)
  if (new Date(startLocal).getUTCDate() !== d) bad('DTSTART is not a valid date')
  const rr = /^RRULE:(.+)$/.exec(lines[1])
  if (!rr) bad('second line must start with RRULE:')
  const fields = new Map<string, string>()
  for (const part of (rr as RegExpExecArray)[1].split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) bad(`malformed part "${part}"`)
    const key = part.slice(0, eq)
    const value = part.slice(eq + 1)
    if (!KEYS.has(key)) bad(`unsupported key ${key}`)
    if (fields.has(key)) bad(`duplicate key ${key}`)
    if (!value) bad(`empty value for ${key}`)
    fields.set(key, value)
  }
  const freq = fields.get('FREQ') as Freq | undefined
  if (!freq) bad('FREQ is required')
  if (!FREQS.includes(freq as Freq)) bad(`unsupported FREQ ${freq}`)
  let interval = 1
  if (fields.has('INTERVAL')) {
    const v = fields.get('INTERVAL') as string
    if (!/^\d{1,4}$/.test(v) || Number(v) < 1) bad('INTERVAL must be an integer 1..9999')
    interval = Number(v)
  }
  let count: number | null = null
  if (fields.has('COUNT')) {
    const v = fields.get('COUNT') as string
    if (!/^\d{1,6}$/.test(v) || Number(v) < 1 || Number(v) > RRULE_MAX_COUNT) bad(`COUNT must be an integer 1..${RRULE_MAX_COUNT}`)
    count = Number(v)
  }
  const byHour = fields.has('BYHOUR') ? intList(fields.get('BYHOUR') as string, 'BYHOUR', 0, 23) : null
  const byMinute = fields.has('BYMINUTE') ? intList(fields.get('BYMINUTE') as string, 'BYMINUTE', 0, 59) : null
  let byDay: number[] | null = null
  if (fields.has('BYDAY')) {
    const set = new Set<number>()
    for (const item of (fields.get('BYDAY') as string).split(',')) {
      const i = DAYS.indexOf(item)
      if (i < 0) bad(`BYDAY value ${item} is not one of SU,MO,TU,WE,TH,FR,SA (ordinals are not supported)`)
      set.add(i)
    }
    byDay = [...set].sort((a, b) => a - b)
  }
  const startDay = Date.UTC(y, mo - 1, d)
  let periodStart: number
  let periodLen: number
  let hours = byHour
  let minutes = byMinute
  let days = byDay
  switch (freq as Freq) {
    case 'DAILY':
      periodStart = startDay
      periodLen = interval * DAY
      hours ??= [h]
      minutes ??= [mi]
      break
    case 'WEEKLY': {
      // WKST 缺省 MO：第 0 周从包含 DTSTART 的那个周一开始。
      const weekday = new Date(startDay).getUTCDay()
      periodStart = startDay - ((weekday + 6) % 7) * DAY
      periodLen = interval * WEEK
      hours ??= [h]
      minutes ??= [mi]
      days ??= [weekday]
      break
    }
    case 'HOURLY':
      periodStart = Date.UTC(y, mo - 1, d, h)
      periodLen = interval * HOUR
      minutes ??= [mi]
      break
    default:
      periodStart = Date.UTC(y, mo - 1, d, h, mi)
      periodLen = interval * MIN
  }
  const rule: ParsedRule = {
    tzid,
    freq: freq as Freq,
    interval,
    startLocal,
    hours,
    minutes,
    days,
    second: s,
    count,
    periodStart,
    periodLen,
    text: text.trim(),
  }
  if (firstOccurrence(rule) === null) bad('rule never produces an occurrence')
  return rule
}

/** 第 k 个周期内满足规则的本地时刻（升序，已去掉早于 DTSTART 的）。 */
function candidates(rule: ParsedRule, k: number): number[] {
  const base = rule.periodStart + k * rule.periodLen
  const out: number[] = []
  const sec = rule.second * 1000
  const dayOk = (t: number) => rule.days === null || rule.days.includes(new Date(t).getUTCDay())
  const push = (t: number) => {
    if (t >= rule.startLocal) out.push(t)
  }
  switch (rule.freq) {
    case 'DAILY':
      if (!dayOk(base)) return out
      for (const h of rule.hours as number[]) for (const m of rule.minutes as number[]) push(base + h * HOUR + m * MIN + sec)
      return out
    case 'WEEKLY':
      for (let i = 0; i < 7; i++) {
        const day = base + i * DAY
        if (!dayOk(day)) continue
        for (const h of rule.hours as number[]) for (const m of rule.minutes as number[]) push(day + h * HOUR + m * MIN + sec)
      }
      return out
    case 'HOURLY': {
      const hour = new Date(base).getUTCHours()
      if ((rule.hours && !rule.hours.includes(hour)) || !dayOk(base)) return out
      for (const m of rule.minutes as number[]) push(base + m * MIN + sec)
      return out
    }
    default: {
      const t = new Date(base)
      if (rule.hours && !rule.hours.includes(t.getUTCHours())) return out
      if (rule.minutes && !rule.minutes.includes(t.getUTCMinutes())) return out
      if (!dayOk(base)) return out
      push(base + sec)
      return out
    }
  }
}

/** 从第 k 个周期起向后产出 UTC 时刻（跳过不存在的本地时刻）。 */
function* forwardFrom(rule: ParsedRule, k: number): Generator<number> {
  for (let steps = 0; steps < MAX_STEPS; steps++, k++) {
    for (const local of candidates(rule, k)) {
      const utc = fromLocal(rule.tzid, local)
      if (utc !== null) yield utc
    }
  }
}

function firstOccurrence(rule: ParsedRule): number | null {
  for (const utc of forwardFrom(rule, 0)) return utc
  return null
}

const countCache = new WeakMap<ParsedRule, number[]>()

/** COUNT 规则的全部时刻（≤ COUNT 条，按需算一次并缓存）。 */
function counted(rule: ParsedRule): number[] {
  let list = countCache.get(rule)
  if (!list) {
    list = []
    for (const utc of forwardFrom(rule, 0)) {
      list.push(utc)
      if (list.length >= (rule.count as number)) break
    }
    countCache.set(rule, list)
  }
  return list
}

/** 查询时刻对应的周期号（向下取整，可能为负）。 */
function periodIndex(rule: ParsedRule, local: number): number {
  return Math.floor((local - rule.periodStart) / rule.periodLen)
}

/** 严格大于 afterMs 的第一个时刻；没有返回 null。 */
export function nextAfter(rule: ParsedRule, afterMs: number): number | null {
  for (const utc of forwardAfter(rule, afterMs)) return utc
  return null
}

function* forwardAfter(rule: ParsedRule, afterMs: number): Generator<number> {
  if (rule.count !== null) {
    for (const utc of counted(rule)) if (utc > afterMs) yield utc
    return
  }
  // 留两天余量覆盖时区偏移与夏令时，再向后扫描。
  const k = Math.max(0, periodIndex(rule, toLocal(rule.tzid, afterMs) - 2 * DAY))
  for (const utc of forwardFrom(rule, k)) if (utc > afterMs) yield utc
}

/** 小于等于 atMs 的最后一个时刻；没有返回 null。 */
export function latestAtOrBefore(rule: ParsedRule, atMs: number): number | null {
  if (rule.count !== null) {
    let found: number | null = null
    for (const utc of counted(rule)) {
      if (utc > atMs) break
      found = utc
    }
    return found
  }
  let k = periodIndex(rule, toLocal(rule.tzid, atMs) + 2 * DAY)
  for (let steps = 0; k >= 0 && steps < MAX_STEPS; steps++, k--) {
    const list = candidates(rule, k)
    for (let i = list.length - 1; i >= 0; i--) {
      const utc = fromLocal(rule.tzid, list[i])
      if (utc !== null && utc <= atMs) return utc
    }
  }
  return null
}

/** (fromExclusiveMs, toInclusiveMs] 内的时刻，最多 limit 个。 */
export function occurrencesBetween(rule: ParsedRule, fromExclusiveMs: number, toInclusiveMs: number, limit: number): number[] {
  const out: number[] = []
  if (limit <= 0 || toInclusiveMs <= fromExclusiveMs) return out
  for (const utc of forwardAfter(rule, fromExclusiveMs)) {
    if (utc > toInclusiveMs || out.length >= limit) break
    out.push(utc)
  }
  return out
}
