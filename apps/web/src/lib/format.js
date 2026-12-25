// 控制台所有数字、时间和大小的写法都在这里，页面和数据层不自己拼。
// 时间按浏览器时区；空值或坏值统一写「—」，唯独 fmtShort 返回空串，方便拼接。

const pad = (n) => String(n).padStart(2, '0')
const finite = (n) => typeof n === 'number' && Number.isFinite(n)

/** 时间值 → Date，不可解析为 null。 */
export function toDate(value) {
  if (value === null || value === undefined || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}
/** 时间值 → 毫秒，不可解析为 0，供排序和比较。 */
export const timeMs = (value) => toDate(value)?.getTime() ?? 0
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

const day = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const minute = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const second = (d) => `${minute(d)}:${pad(d.getSeconds())}`
/** 不是今年的日期前面带年份。 */
const datedYear = (d, now) => (d.getFullYear() === now.getFullYear() ? day(d) : `${d.getFullYear()}-${day(d)}`)

/** 日期：12-22。 */
export const fmtDay = (value, now = Date.now()) => {
  const d = toDate(value)
  return d ? datedYear(d, toDate(now)) : '—'
}
/** 日期和时间：12-22 22:10。 */
export const fmtTime = (value, now = Date.now()) => {
  const d = toDate(value)
  return d ? `${datedYear(d, toDate(now))} ${minute(d)}` : value === null || value === undefined || value === '' ? '—' : String(value)
}
/** 列表和属性行用的短时间：今天只写 22:10，其他日子写 12-22 22:10。 */
export const fmtShort = (value, now = Date.now()) => {
  const d = toDate(value)
  if (!d) return ''
  const ref = toDate(now) ?? new Date()
  return sameDay(d, ref) ? minute(d) : `${datedYear(d, ref)} ${minute(d)}`
}
/** 带秒的短时间，用于逐条动作：今天 22:10:05，其他日子 12-22 22:10。 */
export const fmtClock = (value, now = Date.now()) => {
  const d = toDate(value)
  if (!d) return '—'
  return sameDay(d, toDate(now)) ? second(d) : `${datedYear(d, toDate(now))} ${minute(d)}`
}
/** 完整时间：2026-12-22 22:10:05。 */
export const fmtStamp = (value) => {
  const d = toDate(value)
  return d ? `${d.getFullYear()}-${day(d)} ${second(d)}` : '—'
}
/** 精确到秒的时间，详情里用：12-22 22:10:05。有起止两个时间的写成一段，同一天只写一次日期。 */
export function fmtSpan(start, end, now = Date.now()) {
  const [a, b] = [toDate(start), toDate(end)]
  const full = (d) => `${datedYear(d, toDate(now))} ${second(d)}`
  if (!a || !b) return a || b ? full(a ?? b) : ''
  return `${full(a)} – ${sameDay(a, b) ? second(b) : full(b)}`
}
/** 过去的时间：3 分钟前。超过 7 天或在未来时写日期。 */
export const fmtRelative = (value) => {
  const at = timeMs(value)
  const diff = Date.now() - at
  if (!at || diff < 0 || diff >= 604800e3) return fmtTime(value)
  if (diff < 10e3) return '刚刚'
  if (diff < 60e3) return `${Math.floor(diff / 1e3)} 秒前`
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`
  return `${Math.floor(diff / 86400e3)} 天前`
}
/** 未来的时间：4 时 6 分后。 */
export const fmtCountdown = (value, now = Date.now()) => {
  const d = toDate(value)
  if (!d) return '—'
  const diff = d.getTime() - now
  if (diff < 0) return '已过期'
  return diff < 60e3 ? '即将' : `${fmtLeft(diff)}后`
}
/** 剩余时长：不到 1 分 / 12 分 / 1 时 20 分 / 1 天 2 时。 */
export function fmtLeft(ms) {
  const min = finite(ms) ? Math.floor(ms / 60e3) : 0
  if (min < 1) return '不到 1 分'
  if (min < 60) return `${min} 分`
  const hours = Math.floor(min / 60)
  if (hours < 24) return min % 60 ? `${hours} 时 ${min % 60} 分` : `${hours} 时`
  return hours % 24 ? `${Math.floor(hours / 24)} 天 ${hours % 24} 时` : `${hours / 24} 天`
}
/** 进行中已用时长：不到 1 分写秒，其余同剩余时长。 */
export function fmtElapsed(since, now = Date.now()) {
  const start = toDate(since)
  if (!start) return ''
  const diff = Math.max(0, timeMs(now) - start.getTime())
  return diff < 60e3 ? `${Math.max(1, Math.floor(diff / 1e3))} 秒` : fmtLeft(diff)
}
/** 通话计时：04:09。 */
export function fmtTimer(ms) {
  const total = Math.max(0, Math.floor((finite(ms) ? ms : 0) / 1000))
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}
/** 任务耗时：9 秒 / 1 分 40 秒 / 2 时 5 分；非法值为 null，由调用方不显示。 */
export const fmtDuration = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return '<1 秒'
  if (ms < 60000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3600000) return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`
  return `${Math.floor(ms / 3600000)} 时 ${Math.round((ms % 3600000) / 60000)} 分`
}
/** 单次调用耗时：不到 1 秒写毫秒，不到 10 秒留一位小数，其余同任务耗时。 */
export const fmtLatency = (ms) => {
  if (!finite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return ms < 9950 ? `${Number((ms / 1000).toFixed(1))} 秒` : fmtDuration(ms)
}
/** 设置里的秒数：4 分钟 / 1 分 30 秒。 */
export function fmtSeconds(s) {
  if (!finite(s) || s < 0) return '—'
  if (s < 60) return `${s} 秒`
  return s % 60 === 0 ? `${s / 60} 分钟` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`
}

/** 大小，1 KB = 1024 B。 */
export const fmtBytes = (n) => {
  if (!finite(n)) return '—'
  if (n < 1024) return `${n} B`
  return n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
}
/** 文件路径，家目录写成 ~。 */
export const fmtPath = (path) => String(path ?? '').replace(/^(?:\/root|\/(?:Users|home)\/[^/]+)(?=\/|$)/, '~')
/** 任务编号，写前 8 位，delegation: 这类前缀不写。 */
export const fmtId = (id) =>
  String(id ?? '')
    .replace(/^[a-z]+:/, '')
    .slice(0, 8)
/** 数量，带千分位。 */
export const fmtCount = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US') : '—')
/** token 数：820 / 96K / 1.05M，1M = 1,000,000。 */
export const fmtTokens = (n) =>
  finite(n) && n > 0 ? (n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n < 1000 ? String(Math.round(n)) : `${Math.round(n / 1000)}K`) : '—'
/** 每百万 token 美元价：≥1 留 2 位小数，更小的最多 4 位有效数字、至少 2 位小数。 */
export const fmtPrice = (n) => {
  if (!finite(n) || n < 0) return '—'
  if (n >= 1) return n.toFixed(2)
  const value = +n.toPrecision(4)
  const text = String(value)
  return text.includes('e') ? n.toPrecision(4) : value.toFixed(Math.max(2, (text.split('.')[1] ?? '').length))
}
