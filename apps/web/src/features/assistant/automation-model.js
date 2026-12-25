// 定时任务的展示数据：rrule 转中文短句、编辑表单、运行记录整理。
import { timeMs } from '../../lib/format.js'
import { statusOf } from '../../lib/status.js'

export const runStatusLabel = (s) => statusOf('automation', s).label

const CHANNELS = { direct: '个人对话', feishu: '飞书群', inbox: '收件箱', wechat: '微信' }
const DELIVERY = { sent: '已送达', delivered: '已送达', failed: '发送失败', unknown: '未知' }
const channelLabel = (c) => CHANNELS[c] ?? String(c)

// 投递结果 → [{channel, label, status, text}]；未请求的渠道不列出
export function deliveryRows(delivery) {
  const ch = delivery?.channels
  if (!ch || typeof ch !== 'object') return []
  return Object.entries(ch)
    .filter(([, s]) => s && s !== 'not_requested')
    .map(([channel, status]) => ({ channel, label: channelLabel(channel), status, text: DELIVERY[status] ?? String(status) }))
}

// 推送方式：静默与不推送文案不同；按渠道推送的运行看投递结果
const PUSH = { silent: '静默（本次无需推送）', none: '不推送' }
export const pushLabel = (run) => PUSH[run?.push] ?? null
// 执行者：没有记录时显示「—」
export const executorLabel = (run) => (typeof run?.executor === 'string' && run.executor ? run.executor : '—')

// ── 时间 ──

const pad = (n) => String(n).padStart(2, '0')
// ── rrule → 中文 ──

const WEEKDAYS = { MO: '一', TU: '二', WE: '三', TH: '四', FR: '五', SA: '六', SU: '日' }
const WEEK_ORDER = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
// JS getUTCDay 0=周日
const JS_DAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const ALLOWED = new Set(['FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE', 'BYDAY'])

const intList = (s, max) => {
  const out = String(s)
    .split(',')
    .map((x) => x.trim())
  if (!out.length || out.some((x) => !/^\d{1,2}$/.test(x) || Number(x) > max)) return null
  return [...new Set(out.map(Number))].sort((a, b) => a - b)
}

function parse(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  let start = null
  let rule = null
  let ruleLine = ''
  let foreign = false
  for (const line of lines) {
    const ds = /^DTSTART(?:;TZID=([^:]+))?:(\d{8})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(line)
    if (ds) {
      const [, tz, date, hh, mm, , z] = ds
      if (z || (tz && tz !== 'Asia/Shanghai')) {
        foreign = true // 非北京时间的起点，转不了
        continue
      }
      const day = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)))).getUTCDay()
      start = { hour: Number(hh), minute: Number(mm), day: JS_DAY[day] }
      continue
    }
    if (line.startsWith('RRULE:')) {
      ruleLine = line.slice(6)
      rule = {}
      for (const part of ruleLine.split(';')) {
        const i = part.indexOf('=')
        if (i <= 0) return { ruleLine }
        rule[part.slice(0, i).toUpperCase()] = part.slice(i + 1)
      }
    }
  }
  return { start, rule: foreign ? null : rule, ruleLine }
}

const joinTimes = (hours, minutes) => hours.flatMap((h) => minutes.map((m) => `${pad(h)}:${pad(m)}`)).join('、')

// rrule 原文 → 中文短句；COUNT 规则或转不了时返回 RRULE 行原文（没有 RRULE 行时返回整段原文）
export function rruleText(text) {
  const raw = String(text ?? '').trim()
  const { start, rule, ruleLine } = parse(raw)
  const fallback = ruleLine || raw || '—'
  if (!rule) return fallback
  if (Object.keys(rule).some((k) => !ALLOWED.has(k))) return fallback // 含 COUNT 或未知键
  const interval = rule.INTERVAL === undefined ? 1 : Number(rule.INTERVAL)
  if (!Number.isInteger(interval) || interval < 1) return fallback

  const minutes = rule.BYMINUTE !== undefined ? intList(rule.BYMINUTE, 59) : start ? [start.minute] : null
  const hours = rule.BYHOUR !== undefined ? intList(rule.BYHOUR, 23) : start ? [start.hour] : null
  let days = null
  if (rule.BYDAY !== undefined) {
    const list = rule.BYDAY.split(',').map((d) => d.trim().toUpperCase())
    if (list.some((d) => !WEEKDAYS[d])) return fallback // 带序号（如 1MO）等不转
    days = WEEK_ORDER.filter((d) => list.includes(d))
  }

  switch (rule.FREQ) {
    case 'MINUTELY': {
      if (rule.BYMINUTE !== undefined || rule.BYHOUR !== undefined || days) return fallback
      return interval === 1 ? '每分钟' : `每 ${interval} 分钟`
    }
    case 'HOURLY': {
      if (rule.BYHOUR !== undefined || days || !minutes) return fallback
      const every = interval === 1 ? '每小时' : `每 ${interval} 小时`
      return minutes.length === 1 && minutes[0] === 0 ? `${every}整点` : `${every}第 ${minutes.map(pad).join('、')} 分`
    }
    case 'DAILY': {
      if (!hours || !minutes) return fallback
      const times = joinTimes(hours, minutes)
      if (days && days.length < 7) {
        if (interval !== 1) return fallback
        return `每周${days.map((d) => WEEKDAYS[d]).join('、')} ${times}`
      }
      return `${interval === 1 ? '每天' : `每 ${interval} 天`} ${times}`
    }
    case 'WEEKLY': {
      const list = days ?? (start ? [start.day] : null)
      if (!hours || !minutes || !list?.length) return fallback
      const times = joinTimes(hours, minutes)
      if (list.length === 7 && interval === 1) return `每天 ${times}`
      const names = `周${list.map((d) => WEEKDAYS[d]).join('、')}`
      return `${interval === 1 ? `每${names}` : `每 ${interval} 周的${names}`} ${times}`
    }
    default:
      return fallback
  }
}

// ── 编辑表单 ──

const WORKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR']
export const WEEKDAY_OPTIONS = WEEK_ORDER.map((day) => [day, WEEKDAYS[day]])
export const REPEAT_OPTIONS = [
  ['daily', '每天'],
  ['workdays', '工作日'],
  ['weekly', '每周'],
  ['hourly', '每隔几小时'],
]
export const NEW_SCHEDULE = { repeat: 'daily', days: [], times: ['09:00'], every: 1, minute: 0 }

// rrule 原文 → 表单取值；表单表达不了的规则 repeat 为 keep，保存时不改时间。
export function scheduleForm(text) {
  const { start, rule } = parse(text)
  const keep = { ...NEW_SCHEDULE, repeat: 'keep' }
  if (!rule || !start || Object.keys(rule).some((k) => !ALLOWED.has(k))) return keep
  const every = rule.INTERVAL === undefined ? 1 : Number(rule.INTERVAL)
  const minutes = rule.BYMINUTE === undefined ? [start.minute] : intList(rule.BYMINUTE, 59)
  if (rule.FREQ === 'HOURLY') {
    if (rule.BYHOUR !== undefined || rule.BYDAY !== undefined || minutes?.length !== 1 || !(every >= 1)) return keep
    return { ...NEW_SCHEDULE, repeat: 'hourly', every, minute: minutes[0] }
  }
  const hours = rule.BYHOUR === undefined ? [start.hour] : intList(rule.BYHOUR, 23)
  if (!['DAILY', 'WEEKLY'].includes(rule.FREQ) || every !== 1 || !hours || minutes?.length !== 1) return keep
  const listed = rule.BYDAY?.split(',').map((d) => d.trim().toUpperCase())
  if (listed?.some((d) => !WEEKDAYS[d])) return keep
  const days = listed ? WEEK_ORDER.filter((d) => listed.includes(d)) : rule.FREQ === 'WEEKLY' ? [start.day] : WEEK_ORDER
  const times = hours.map((h) => `${pad(h)}:${pad(minutes[0])}`)
  if (days.length === 7) return { ...NEW_SCHEDULE, times }
  return { ...NEW_SCHEDULE, repeat: days.join() === WORKDAYS.join() ? 'workdays' : 'weekly', days, times }
}

// 表单不能保存的原因，没有问题时为空
export function scheduleFormError(form) {
  if (['keep', 'hourly'].includes(form.repeat)) return ''
  if (form.repeat === 'weekly' && form.days.length === 0) return '请选择星期几'
  if (form.times.length === 0 || form.times.some((t) => !/^\d{2}:\d{2}$/.test(t))) return '请填写时间'
  return new Set(form.times.map((t) => t.slice(3))).size > 1 ? '一天多次时，每次的分钟要相同；不同的分钟请分开建' : ''
}

export function buildRrule(form, now = Date.now()) {
  const date = new Date(now + 8 * 3600e3).toISOString().slice(0, 10).replaceAll('-', '')
  const at = (time) => `DTSTART;TZID=Asia/Shanghai:${date}T${time.replace(':', '')}00`
  if (form.repeat === 'hourly') return `${at(`00:${pad(form.minute)}`)}\nRRULE:FREQ=HOURLY;INTERVAL=${form.every}`
  const times = [...new Set(form.times)].sort()
  const days = form.repeat === 'workdays' ? WORKDAYS : form.repeat === 'weekly' ? WEEK_ORDER.filter((d) => form.days.includes(d)) : null
  const rule = [days ? `FREQ=WEEKLY;BYDAY=${days.join()}` : 'FREQ=DAILY']
  if (times.length > 1) rule.push(`BYHOUR=${times.map((t) => Number(t.slice(0, 2))).join()}`, `BYMINUTE=${Number(times[0].slice(3))}`)
  return `${at(times[0])}\nRRULE:${rule.join(';')}`
}

// ── 数据整形 ──

// 多节点观察结果中取开启了定时任务的那一个；都没开启时返回 null
export function automationOf(meshes) {
  const hit = (meshes ?? []).find((m) => m?.ok && m.result?.enabled === true)
  if (!hit) return null
  const r = hit.result
  return {
    mesh: hit,
    version: r.version ?? null,
    jobs: Array.isArray(r.jobs) ? r.jobs.filter((j) => j && typeof j === 'object' && j.id) : [],
    runs: Array.isArray(r.runs) ? r.runs.filter((x) => x && typeof x === 'object' && x.runId) : [],
  }
}

// 某任务的运行：按开始时间（无则计划时隙）新到旧
export function runsOfJob(runs, jobId) {
  const key = (r) => timeMs(r.startedAt || r.slot)
  return (runs ?? []).filter((r) => r?.jobId === jobId).sort((a, b) => key(b) - key(a))
}

export function assistantJobs(meshes) {
  const data = automationOf(meshes)
  return (
    data?.jobs.map((job) => ({
      ...job,
      recentRuns: job.recentRuns ?? runsOfJob(data.runs, job.id).slice(0, 3),
    })) ?? []
  )
}

export function recentFailures(jobs, now = Date.now()) {
  return jobs
    .flatMap((job) => {
      const run = job.recentRuns.find((r) => r.status === 'failed' && timeMs(r.startedAt || r.slot) >= now - 86400000)
      const at = job.lastFailedAt || run?.startedAt || run?.slot
      return at && timeMs(at) >= now - 86400000 ? [{ id: job.id, title: job.title || job.id, at }] : []
    })
    .sort((a, b) => timeMs(b.at) - timeMs(a.at))
}
