// 助理面板（收件箱/待办/便签/巡查/设置/运行日志）数据层纯函数：
// 无 DOM/React 依赖，供页面与 Node 单测直接复用。
import { fmtShort, toDate } from '../../lib/format.js'

export const PANEL_POLL_MS = 30000
export const PANEL_PAGE_SIZE = 20

const TODO_STATUS_META = {
  open: { label: '进行中', tone: 'run' },
  done: { label: '已完成', tone: 'ok' },
  cancelled: { label: '已取消', tone: 'na' },
  canceled: { label: '已取消', tone: 'na' },
  expired: { label: '已过期', tone: 'warn' },
}

const NOTE_STATUS_META = {
  active: { label: '有效', tone: 'ok' },
  removed: { label: '已删除', tone: 'na' },
  expired: { label: '已过期', tone: 'warn' },
}

const PATROL_TRIGGER_LABELS = {
  slot: '例行',
  due: '待办到点',
  inbox: '紧急收件',
}

const TOOL_GROUP_ORDER = ['派发任务', '等你决定', '定时任务', '待办事项', '记事便签', '收件箱', '长期记忆']

// 工具的中文名，与标识一起显示。没有登记的只显示标识。
export const TOOL_LABELS = {
  work_create: '派发任务',
  work_message: '续派任务',
  work_recheck: '约定复查',
  work_list: '查看任务列表',
  work_read: '查看任务详情',
  work_stop: '停止任务',
  work_propose: '提议任务',
  decision_show: '展示决策卡',
  decision_answer: '提交你的答复',
  agents_list: '查看可用助手',
  todo_add: '记待办',
  todo_list: '查看待办',
  todo_read: '查看待办详情',
  todo_update: '更新待办',
  note_add: '记便签',
  note_list: '查看便签',
  note_read: '查看便签详情',
  note_update: '更新便签',
  inbox_list: '查看收件箱',
  inbox_read: '阅读收件',
  schedule_create: '新建定时任务',
  schedule_list: '查看定时任务',
  schedule_stop: '停用定时任务',
  stay_quiet: '保持安静',
  mcp__hindsight__recall: '回忆',
  mcp__hindsight__retain: '记住',
  feishu_send_file: '发送飞书文件',
  wechat_send_file: '发送微信文件',
}
const TOOL_ORIGIN_LABELS = { user: '对话', backflow: '任务进展', patrol: '巡查', schedule: '定时任务' }
export const toolOrigins = (origins) =>
  origins
    .map((o) => TOOL_ORIGIN_LABELS[o])
    .filter(Boolean)
    .join('、')
export const toolLabel = (name) => (Object.hasOwn(TOOL_LABELS, name) ? TOOL_LABELS[name] : String(name ?? ''))

export function channelStateLabel(channel) {
  if (!channel.enabled) return '未启用'
  return { connected: '已连接', connecting: '连接中', stopped: '已停止', error: '连接异常' }[channel.state] ?? '未知'
}

export const RECALL_BUDGET_LABELS = {
  low: '少量',
  mid: '适中',
  high: '大量',
}

export const VOICE_BARGE_IN_LABELS = {
  auto: '自动（电脑可插话，手机不行）',
  on: '总是可以',
  off: '总是不行',
}

export function formatDueStatus(dueAt, now = Date.now()) {
  const d = toDate(dueAt)
  if (!d) return { text: '', overdue: false }
  const ref = toDate(now) ?? new Date()
  const overdue = d.getTime() < ref.getTime()
  const formatted = fmtShort(d, ref)
  return { text: overdue ? `已过期 · ${formatted}` : formatted, overdue }
}

export function todoStatusMeta(status) {
  return TODO_STATUS_META[status] ?? { label: String(status || '未知'), tone: 'na' }
}

export function noteStatusMeta(note, now = Date.now()) {
  if (note?.status === 'removed') return NOTE_STATUS_META.removed
  const exp = toDate(note?.expiresAt)
  const ref = toDate(now) ?? new Date()
  if (exp && exp.getTime() <= ref.getTime()) return NOTE_STATUS_META.expired
  return NOTE_STATUS_META.active
}

// 下次巡查：后端给的是北京时间的 HH:mm，早于现在说明是明天。
export function nextPatrolText(next, now = Date.now()) {
  if (!/^\d{2}:\d{2}$/.test(next ?? '')) return ''
  const beijing = new Date((toDate(now)?.getTime() ?? Date.now()) + 8 * 3600000).toISOString().slice(11, 16)
  return next > beijing ? next : `明天 ${next}`
}

export function patrolTriggerLabel(trigger) {
  return PATROL_TRIGGER_LABELS[trigger] ?? String(trigger || '未知')
}

export function recallBudgetLabel(budget) {
  return RECALL_BUDGET_LABELS[budget] ?? String(budget || '')
}

export function voiceBargeInLabel(mode) {
  if (!mode) return '—'
  return VOICE_BARGE_IN_LABELS[mode] ?? String(mode)
}

const timeMs = (value) => toDate(value)?.getTime() ?? 0

// 收件箱排序：未过目在前，同组按 created 倒序。
export function sortInboxItems(items) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  return [...list].sort((a, b) => Number(Boolean(a.seen)) - Number(Boolean(b.seen)) || timeMs(b.created) - timeMs(a.created))
}

// 进行中的待办离现在多近：已经过期，或者今天到期、今天提醒；其余返回空。
// 今天提醒过的，下次提醒已经排到以后，当天仍算今天的。
export function todoUrgency(todo, now = Date.now()) {
  const ref = toDate(now) ?? new Date()
  const tomorrow = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + 1).getTime()
  if (timeMs(todo.dueAt) > 0 && timeMs(todo.dueAt) < ref.getTime()) return { label: '已过期', tone: 'bad' }
  const today = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime()
  if ([todo.dueAt, todo.remindAt].some((at) => timeMs(at) > 0 && timeMs(at) < tomorrow) || timeMs(todo.lastRemindedAt) >= today)
    return { label: '今天', tone: 'warn' }
  return null
}

// 进行中待办排序：已过期的最前，然后是今天的，其余按到期时间，没有到期时间的按提醒时间。
export function sortOpenTodos(items, now = Date.now()) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  const rank = (todo) => ['bad', 'warn', undefined].indexOf(todoUrgency(todo, now)?.tone)
  const at = (todo) => timeMs(todo.dueAt) || timeMs(todo.remindAt) || Number.MAX_SAFE_INTEGER
  return [...list].sort((a, b) => rank(a) - rank(b) || at(a) - at(b) || timeMs(a.createdAt) - timeMs(b.createdAt))
}

// 已结束待办排序：按 closedAt 倒序。
export function sortClosedTodos(items) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  return [...list].sort((a, b) => timeMs(b.closedAt ?? b.updatedAt) - timeMs(a.closedAt ?? a.updatedAt))
}

// 有效便签排序：按 updatedAt 倒序。
export function sortActiveNotes(items) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  return [...list].sort((a, b) => timeMs(b.updatedAt ?? b.createdAt) - timeMs(a.updatedAt ?? a.createdAt))
}

// 已结束便签排序：按结束时间（removedAt 或 expiresAt）倒序。
export function sortEndedNotes(items) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  return [...list].sort((a, b) => timeMs(b.removedAt ?? b.expiresAt ?? b.updatedAt) - timeMs(a.removedAt ?? a.expiresAt ?? a.updatedAt))
}

// 工具按组归类，遵循约定组序（TOOL_GROUP_ORDER），其余按出现顺序追加，「其他」排最后。
export function groupTools(tools) {
  const list = Array.isArray(tools) ? tools.filter((t) => t && typeof t === 'object' && t.name) : []
  const map = new Map()
  for (const name of TOOL_GROUP_ORDER) map.set(name, [])
  for (const tool of list) {
    const group = typeof tool.group === 'string' && tool.group.trim() ? tool.group.trim() : '其他'
    if (!map.has(group)) map.set(group, [])
    map.get(group).push({
      group,
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      origins: Array.isArray(tool.origins) ? tool.origins : [],
    })
  }
  const groups = []
  for (const [group, items] of map.entries()) {
    if (items.length > 0) groups.push({ group, items })
  }
  return groups.sort((a, b) => (a.group === '其他') - (b.group === '其他'))
}

function normalizePage(raw) {
  const page = Number.isSafeInteger(raw?.page) && raw.page >= 1 ? raw.page : 1
  const pages = Number.isSafeInteger(raw?.pages) && raw.pages >= 1 ? raw.pages : 1
  return { page, pages, ...(Number.isSafeInteger(raw?.total) && raw.total >= 0 ? { total: raw.total } : {}) }
}

export function normalizeInboxPanel(raw) {
  const paging = normalizePage(raw)
  return {
    items: sortInboxItems(raw?.items),
    ...paging,
    ...(Number.isSafeInteger(raw?.unread) && raw.unread >= 0 ? { unread: raw.unread } : {}),
  }
}

export function normalizeTodosPanel(raw) {
  const closedRaw = raw?.closed && typeof raw.closed === 'object' ? raw.closed : {}
  const paging = normalizePage(closedRaw)
  return {
    open: sortOpenTodos(raw?.open),
    closed: {
      items: sortClosedTodos(closedRaw.items),
      ...paging,
    },
  }
}

export function normalizeNotesPanel(raw) {
  const endedRaw = raw?.ended && typeof raw.ended === 'object' ? raw.ended : {}
  const paging = normalizePage(endedRaw)
  return {
    active: sortActiveNotes(raw?.active),
    ended: {
      items: sortEndedNotes(endedRaw.items),
      ...paging,
    },
  }
}

export function normalizePatrolPanel(raw) {
  const recent = Array.isArray(raw?.recent) ? raw.recent.filter((r) => r && typeof r === 'object') : []
  return {
    enabled: Boolean(raw?.enabled),
    times: Array.isArray(raw?.times) ? raw.times : [],
    quietHours: typeof raw?.quietHours === 'string' ? raw.quietHours : '',
    timeZone: typeof raw?.timeZone === 'string' ? raw.timeZone : 'Asia/Shanghai',
    next: typeof raw?.next === 'string' ? raw.next : null,
    last: raw?.last && typeof raw.last === 'object' ? raw.last : null,
    recent,
  }
}

export function normalizeSettingsPanel(raw) {
  const patrol = raw?.patrol && typeof raw.patrol === 'object' ? raw.patrol : {}
  const memory = raw?.memory && typeof raw.memory === 'object' ? raw.memory : {}
  const rawVoice = raw?.voice && typeof raw.voice === 'object' && !Array.isArray(raw.voice) ? raw.voice : null
  const voice = rawVoice
    ? {
        enabled: Boolean(rawVoice.enabled),
        model: typeof rawVoice.model === 'string' ? rawVoice.model : '',
        voice: typeof rawVoice.voice === 'string' ? rawVoice.voice : '',
        bargeIn: typeof rawVoice.bargeIn === 'string' ? rawVoice.bargeIn : '',
        inCall: Boolean(rawVoice.inCall),
        hasApiKey:
          typeof rawVoice.hasApiKey === 'boolean'
            ? rawVoice.hasApiKey
            : typeof rawVoice.configured === 'boolean'
              ? rawVoice.configured
              : Boolean(rawVoice.enabled),
      }
    : null
  const brain = raw?.brain && typeof raw.brain === 'object' ? raw.brain : {}
  return {
    persona: typeof raw?.persona === 'string' ? raw.persona : '',
    personaCustom: raw?.personaCustom === true,
    rules: typeof raw?.rules === 'string' ? raw.rules : '',
    rulesCustom: raw?.rulesCustom === true,
    executionRules: typeof raw?.executionRules === 'string' ? raw.executionRules : '',
    tools: Array.isArray(raw?.tools) ? raw.tools : [],
    patrol: {
      enabled: Boolean(patrol.enabled),
      times: Array.isArray(patrol.times) ? patrol.times : [],
      quietHours: typeof patrol.quietHours === 'string' ? patrol.quietHours : '',
      timeZone: typeof patrol.timeZone === 'string' ? patrol.timeZone : 'Asia/Shanghai',
    },
    memory: {
      enabled: Boolean(memory.enabled),
      recallBudget: typeof memory.recallBudget === 'string' ? memory.recallBudget : 'low',
      mcp: typeof memory.mcp === 'string' ? memory.mcp : '',
    },
    voice,
    brain: {
      state: ['loading', 'ready', 'error'].includes(brain.state) ? brain.state : 'loading',
      version: typeof brain.version === 'string' ? brain.version : '',
      model: typeof brain.model === 'string' ? brain.model : '',
      reason: typeof brain.reason === 'string' ? brain.reason : '',
      contextTokens: typeof brain.contextTokens === 'number' ? brain.contextTokens : null,
      compactedAt: typeof brain.compactedAt === 'number' ? brain.compactedAt : null,
    },
    model: typeof raw?.model === 'string' ? raw.model : '',
    // 能在网页上启停的连接，键为设置项名
    switches: Object.fromEntries((Array.isArray(raw?.switches) ? raw.switches : []).map((s) => [s.key, s.enabled === true])),
    history: (Array.isArray(raw?.history) ? raw.history : []).filter((entry) => entry?.id && Array.isArray(entry.changes) && entry.changes.length > 0),
    executor: typeof raw?.executor === 'string' ? raw.executor : 'auto',
    maxRunning: typeof raw?.maxRunning === 'number' ? raw.maxRunning : 0,
    stallMinutes: typeof raw?.stallMinutes === 'number' ? raw.stallMinutes : 0,
    channels: Array.isArray(raw?.channels) ? raw.channels.filter((channel) => channel?.name) : [],
  }
}

// 修改记录里每一项的名称与取值
const SETTING_NAMES = {
  persona: '人设',
  rules: '对话规则',
  executor: '默认交给',
  maxRunning: '同时进行',
  stallMinutes: '多久没进展提醒',
  'brain.model.id': '使用模型',
  'memory.enabled': '长期记忆',
  'memory.recallBudget': '每次回忆',
  'patrol.enabled': '定时巡查',
  'patrol.times': '巡查时间',
  'patrol.quietHours': '夜间不打扰',
  'voice.enabled': '语音通话',
  'voice.voice': '音色',
  'voice.bargeIn': '说话时打断',
}
export function settingName(key, channels = []) {
  const kind = /^channels\.(.+)\.enabled$/.exec(key)?.[1]
  return kind ? (channels.find((c) => c.kind === kind)?.name ?? kind) : (SETTING_NAMES[key] ?? key)
}
export function settingValue(key, value) {
  if (key === 'persona' || key === 'rules') return value ? '自定义' : '默认'
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  if (Array.isArray(value)) return value.join('、')
  if (key === 'executor' && value === 'auto') return '自动选择'
  if (key === 'maxRunning') return `最多 ${value} 件`
  if (key === 'stallMinutes') return `${value} 分钟`
  if (key === 'memory.recallBudget') return recallBudgetLabel(value)
  if (key === 'voice.bargeIn') return voiceBargeInLabel(value)
  return String(value ?? '—')
}

const LOG_LEVEL_META = {
  error: { label: '错误', tone: 'bad' },
  warn: { label: '警告', tone: 'warn' },
  info: { label: '信息', tone: 'na' },
}
export const LOG_FILTERS = [['all', '全部'], ...Object.entries(LOG_LEVEL_META).map(([key, { label }]) => [key, label])]

export function normalizeLogsPanel(raw) {
  const items = (Array.isArray(raw?.items) ? raw.items : [])
    .filter((item) => item?.id && Object.hasOwn(LOG_LEVEL_META, item.level) && typeof item.text === 'string')
    .map(({ id, at, level, source, text, count }) => ({
      key: id,
      tone: LOG_LEVEL_META[level].tone,
      text,
      sub: [LOG_LEVEL_META[level].label, source, count > 1 ? `重复 ${count} 次` : ''].filter(Boolean).join(' · '),
      time: fmtShort(at),
    }))
  return { items, ...normalizePage(raw) }
}

export function normalizeSettingsOptions(raw) {
  const texts = (list) => (Array.isArray(list) ? list.filter((v) => typeof v === 'string' && v) : [])
  return { models: texts(raw?.models), executors: texts(raw?.executors), voices: texts(raw?.voices) }
}

export function brainStateLabel(state) {
  return { ready: '已就绪', loading: '加载中', error: '未加载' }[state] ?? '加载中'
}
