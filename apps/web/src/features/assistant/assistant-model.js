// 助理「对话」「任务」数据层纯函数：无 DOM/React 依赖，供页面与 Node 单测直接复用。

import { fmtElapsed, fmtShort, timeMs, toDate } from '../../lib/format.js'
import { plainText } from '../../lib/plain-text.js'
import { panelOf } from './assistant-panels.js'
import { brainStateLabel, channelStateLabel, noteStatusMeta, sortOpenTodos, todoUrgency } from './assistant-panels-model.js'
import { recentFailures } from './automation-model.js'

export const POLL_LIVE_MS = 800
export const POLL_BUSY_MS = 2000
export const POLL_IDLE_MS = 10000
export const DONE_PAGE_SIZE = 10

export const WORK_STATES = {
  running: { label: '进行中', tone: 'run' },
  waiting: { label: '等你决定', tone: 'warn' },
  rechecking: { label: '等待复查', tone: 'na' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '已失败', tone: 'bad' },
  canceled: { label: '已取消', tone: 'na' },
  unknown: { label: '结果未知', tone: 'warn' },
}

// 公开派发状态：优先于 state 展示，没有时按 WORK_STATES。
export const DISPATCH_STATUSES = {
  dispatching: { label: '派发中', tone: 'run' },
  accepted: { label: '已受理', tone: 'run' },
  verifying: { label: '待核对', tone: 'warn' },
  'not-submitted': { label: '未提交', tone: 'bad' },
}

// 轮询周期：自己的话在处理（或正在发送）时 0.8 秒，好逐步显示回复；只有后台轮次时 2 秒，否则 10 秒。
export function pollIntervalMs(view, sending = false) {
  if (sending || view?.conversation?.active?.length) return POLL_LIVE_MS
  return view?.conversation?.busy ? POLL_BUSY_MS : POLL_IDLE_MS
}

function sortActions(actions) {
  const list = Array.isArray(actions) ? actions.filter((a) => a && typeof a === 'object' && a.id) : []
  return [...list].sort((a, b) => {
    const ta = toDate(a.createdAt)?.getTime() ?? 0
    const tb = toDate(b.createdAt)?.getTime() ?? 0
    return ta - tb
  })
}

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0)

export function normalizeAssistantView(raw) {
  const conv = raw?.conversation && typeof raw.conversation === 'object' ? raw.conversation : {}
  const board = raw?.board && typeof raw.board === 'object' ? raw.board : {}
  const doneRaw = board.done && typeof board.done === 'object' ? board.done : {}
  const doneItems = normalizeWorks(doneRaw.items)
  const page = Number.isSafeInteger(doneRaw.page) && doneRaw.page >= 1 ? doneRaw.page : 1
  const pages = Number.isSafeInteger(doneRaw.pages) && doneRaw.pages >= 1 ? doneRaw.pages : 1
  return {
    brainLabel: typeof raw?.brainLabel === 'string' ? raw.brainLabel : '',
    voiceAvailable: raw?.voiceAvailable === true,
    conversation: {
      busy: Boolean(conv.busy),
      active: Array.isArray(conv.active) ? conv.active.filter((turn) => turn && typeof turn === 'object' && turn.id) : [],
      background: typeof conv.background === 'string' ? conv.background : '',
      turns: Array.isArray(conv.turns) ? conv.turns : [],
      nextBefore: conv.nextBefore ?? null,
    },
    board: {
      pending: normalizeWorks(board.pending),
      running: normalizeWorks(board.running),
      done: {
        items: doneItems,
        page,
        pages,
        total: Number.isSafeInteger(doneRaw.total) && doneRaw.total >= doneItems.length ? doneRaw.total : null,
        counts: { done: count(doneRaw.counts?.done), failed: count(doneRaw.counts?.failed), canceled: count(doneRaw.counts?.canceled) },
      },
    },
    actions: sortActions(raw?.actions),
  }
}

// 公开工作项只保留界面需要的字段；没有 dispatchStatus 时不补字段，
// 非法值和内部元数据（如 dispatch、delegationRef）一律丢弃。
const WORK_FIELDS = ['id', 'title', 'brief', 'state', 'createdAt', 'updatedAt', 'conclusion', 'taskId', 'executor']

function normalizeWork(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const work = {}
  for (const key of WORK_FIELDS) {
    if (raw[key] !== undefined) work[key] = raw[key]
  }
  work.timeline = Array.isArray(raw.timeline)
    ? raw.timeline
        .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => ({ at: item.at, text: typeof item.text === 'string' ? item.text : '' }))
    : []
  if (typeof raw.dispatchStatus === 'string' && Object.hasOwn(DISPATCH_STATUSES, raw.dispatchStatus)) {
    work.dispatchStatus = raw.dispatchStatus
  }
  if (raw.recheck && typeof raw.recheck === 'object' && toDate(raw.recheck.at)) {
    work.recheck = { at: raw.recheck.at, text: typeof raw.recheck.text === 'string' ? raw.recheck.text : '' }
  }
  return work
}

function normalizeWorks(list) {
  return Array.isArray(list) ? list.map(normalizeWork).filter(Boolean) : []
}

// 合并更早历史轮次（before 翻页）与最新轮询轮次：按 id 去重，保留时间顺序。
export function mergeTurns(olderTurns, currentTurns) {
  const older = Array.isArray(olderTurns) ? olderTurns : []
  const current = Array.isArray(currentTurns) ? currentTurns : []
  const currentIds = new Set(current.map((t) => t?.id).filter(Boolean))
  const prefix = older.filter((t) => !t?.id || !currentIds.has(t.id))
  return [...prefix, ...current]
}

// 将一条对话轮次整理为渲染模型：用户轮显示右气泡+左回复；非用户轮显示默认折叠的后台卡（静默轮无回复）。
// 后台轮次的内部提示词不进页面。
export function describeTurn(turn) {
  const origin = turn?.origin === 'user' ? 'user' : turn?.origin === 'system' ? 'system' : 'backflow'
  const input = typeof turn?.input === 'string' ? turn.input.trim() : ''
  const reply = typeof turn?.reply === 'string' ? turn.reply.trim() : ''
  const quiet = Boolean(turn?.quiet)
  if (origin === 'user') {
    return {
      id: turn?.id ?? '',
      at: turn?.at ?? null,
      origin: 'user',
      userText: input,
      replyText: quiet ? '' : reply,
      quiet,
      card: null,
    }
  }
  const rawCard = turn?.card && typeof turn.card === 'object' ? turn.card : null
  const fallbackTitle = origin === 'system' ? '系统消息' : '任务进展'
  const title = typeof rawCard?.title === 'string' && rawCard.title.trim() ? rawCard.title.trim() : fallbackTitle
  const items = Array.isArray(rawCard?.items)
    ? rawCard.items.map((item) => ({
        workId: item?.workId ?? null,
        title: typeof item?.title === 'string' ? item.title : '',
        text: typeof item?.text === 'string' ? item.text : '',
      }))
    : []
  return {
    id: turn?.id ?? '',
    at: turn?.at ?? null,
    origin,
    userText: '',
    replyText: quiet ? '' : reply,
    quiet,
    card: { title, items, reason: quiet && typeof turn.reason === 'string' ? turn.reason.trim() : '' },
  }
}

// 标准化决策卡题单：优先使用 action.questions，缺失时按 kind 兜底一题审批。
export function normalizeActionQuestions(action) {
  const raw = Array.isArray(action?.questions) ? action.questions.filter((q) => q && typeof q === 'object') : []
  if (raw.length > 0) {
    return raw.map((q, index) => ({
      id: typeof q.id === 'string' && q.id ? q.id : `q${index + 1}`,
      kind: ['single', 'multi', 'text', 'approval'].includes(q.kind) ? q.kind : 'text',
      prompt: typeof q.prompt === 'string' ? q.prompt : '',
      options: Array.isArray(q.options)
        ? q.options
            .filter((o) => o && typeof o === 'object')
            .map((o, optIndex) => ({
              id: typeof o.id === 'string' && o.id ? o.id : `opt${optIndex + 1}`,
              label: typeof o.label === 'string' ? o.label : String(o.id ?? ''),
            }))
        : [],
      recommended: typeof q.recommended === 'string' ? q.recommended : null,
    }))
  }
  const fallbackPrompt =
    action?.kind === 'recovery'
      ? action?.title || '任务被重启打断，是否继续？'
      : action?.kind === 'proposal'
        ? action?.title || '是否安排这项任务？'
        : action?.title || '是否同意此操作？'
  return [{ id: 'decision', kind: 'approval', prompt: fallbackPrompt, options: [], recommended: null }]
}

export function isRecommendedOption(question, option) {
  return Boolean(question?.recommended && option?.id && question.recommended === option.id)
}

// 逐题作答推进：未到末题前进一题，答完末题标记 done:true 以自动提交。
export function recordQuestionAnswer(questions, step, draftAnswers, answer) {
  const list = Array.isArray(questions) ? questions : []
  const index = Math.min(Math.max(0, step), Math.max(0, list.length - 1))
  const current = list[index]
  if (!current) return { done: false, nextStep: index, answers: { ...(draftAnswers ?? {}) } }
  const answers = { ...(draftAnswers ?? {}), [current.id]: answer }
  if (index >= list.length - 1) {
    return { done: true, nextStep: index, answers }
  }
  return { done: false, nextStep: index + 1, answers }
}

export function actionCounterLabel(total) {
  return total > 1 ? `1/${total}` : ''
}

export function questionStepLabel(step, total) {
  return total > 1 ? `第 ${Math.min(Math.max(0, step), total - 1) + 1}/${total} 题` : ''
}

// 将待决策动作与台账 pending 任务合并为「待决策」列表条目：
// 同一 workId 的任务与动作合为一条；没有对应 pending 任务的独立动作（如提议卡）也保留呈现。
// 带公开派发进度、又没有对应决策卡的待派/待核对/已受理项无需用户决定，改由「进行中」展示。
const PROGRESS_DISPATCH_STATUSES = new Set(['dispatching', 'verifying', 'accepted'])

function isProgressDispatchWork(work) {
  return typeof work?.dispatchStatus === 'string' && PROGRESS_DISPATCH_STATUSES.has(work.dispatchStatus)
}

export function pendingBoardEntries(view) {
  const normalized = normalizeAssistantView(view)
  const actionsByWork = new Map()
  const orphanActions = []
  const pendingWorkIds = new Set(normalized.board.pending.map((w) => w?.id).filter(Boolean))
  for (const action of normalized.actions) {
    if (action.workId && pendingWorkIds.has(action.workId)) {
      if (!actionsByWork.has(action.workId)) actionsByWork.set(action.workId, action)
      else orphanActions.push(action)
    } else {
      orphanActions.push(action)
    }
  }
  const entries = []
  for (const work of normalized.board.pending) {
    const action = actionsByWork.get(work.id) ?? null
    if (!action && isProgressDispatchWork(work)) continue
    entries.push({ key: `work:${work.id}`, work, action })
  }
  for (const action of orphanActions) {
    const linkedWork = action.workId ? (normalized.board.running.find((w) => w.id === action.workId) ?? null) : null
    entries.push({
      key: `action:${action.id}`,
      work: linkedWork,
      action,
    })
  }
  return entries
}

// 进行中列表：running 工作项，加上 pending 中无决策卡的派发中/待核对/已受理项（按 id 去重）。
export function runningBoardWorks(view) {
  const normalized = normalizeAssistantView(view)
  const actionWorkIds = new Set(normalized.actions.map((a) => a.workId).filter(Boolean))
  const works = []
  const seen = new Set()
  const add = (work) => {
    if (!work?.id || seen.has(work.id)) return
    seen.add(work.id)
    works.push(work)
  }
  for (const work of normalized.board.running) add(work)
  for (const work of normalized.board.pending) {
    if (isProgressDispatchWork(work) && !actionWorkIds.has(work.id)) add(work)
  }
  return works
}

// 导航角标与任务条计数：待决策数取待处理动作数（若无动作则取待决策条目数），进行中取进行中列表数（含无决策卡的派发进度项且不重复）。
export function assistantSummaryCounts(view) {
  const normalized = normalizeAssistantView(view)
  const deciding = Math.max(normalized.actions.length, pendingBoardEntries(normalized).length)
  const running = runningBoardWorks(normalized).length
  return { deciding, running, hasAny: deciding > 0 || running > 0 }
}

// 任务的公开状态；等待复查的带上时间。
export function workMeta(work, now = Date.now()) {
  if (work?.state === 'rechecking' && work.recheck) {
    return { label: `${fmtShort(work.recheck.at, now)} 复查`, tone: 'na' }
  }
  return workStateMeta(work?.state, work?.dispatchStatus)
}

export function workStateMeta(state, dispatchStatus) {
  if (typeof dispatchStatus === 'string' && Object.hasOwn(DISPATCH_STATUSES, dispatchStatus)) {
    return { ...DISPATCH_STATUSES[dispatchStatus] }
  }
  return WORK_STATES[state] ? { ...WORK_STATES[state] } : { label: '未知', tone: 'na' }
}

// 混排时标题旁的状态标签：对方已受理就是在做，写“进行中”。
export function workTag(work) {
  return workStateMeta(work?.state, work?.dispatchStatus === 'accepted' ? undefined : work?.dispatchStatus)
}

// 待决策列表条目的徽标：带决策卡时保留「等你决定」，其余按公开状态展示。
export function pendingEntryMeta(entry) {
  if (!entry?.action) {
    const dispatchStatus = entry?.work?.dispatchStatus
    if (typeof dispatchStatus === 'string' && Object.hasOwn(DISPATCH_STATUSES, dispatchStatus)) {
      return { ...DISPATCH_STATUSES[dispatchStatus] }
    }
  }
  return { label: '等你决定', tone: 'warn' }
}

export function workTaskHref(work) {
  const taskId = typeof work?.taskId === 'string' ? work.taskId.trim() : ''
  return taskId ? `#/tasks/${encodeURIComponent(taskId)}` : ''
}

// 派出任务面板里某件任务的详情地址，刷新或从总览点进来都能直接打开。
export function workDetailHref(work) {
  return work?.id ? assistantHref('tasks', work.id) : assistantHref('tasks')
}

// 待决策条目：有任务的进任务详情；只有决策卡的按决策编号打开。
export function pendingEntryHref(entry) {
  return entry.key.startsWith('action:') ? assistantHref('tasks', 'action', entry.action.id) : workDetailHref(entry.work)
}

// 状态点之外还要写明的状态：由所在分段就能看出的不重复写；mixed 为真（各种结果混排）时写明失败和取消。
export function workNote(work, now = Date.now(), mixed = false) {
  const { label } = workMeta(work, now)
  return ['进行中', '已完成', ...(mixed ? [] : ['已失败', '已取消'])].includes(label) ? '' : label
}

export function orderedTimeline(timeline) {
  const items = Array.isArray(timeline) ? timeline.filter((item) => item && typeof item === 'object') : []
  return [...items].reverse()
}

const ENDED_WORK_STATES = ['done', 'failed', 'canceled']

/** 执行者 `节点/Agent` 拆成两段，供 AgentRef 使用；没有时为 null。 */
export function workExecutor(work) {
  const [node, agent] = String(work?.executor ?? '').split('/')
  return node && agent ? { node, agent } : null
}

/** 摘要行右侧：派出时间和用时，结束的算到结束为止。 */
export function workSpan(work, now = Date.now()) {
  const until = ENDED_WORK_STATES.includes(work?.state) ? work.updatedAt : now
  return `${fmtShort(work?.createdAt, now)} 派出 · 用时 ${fmtElapsed(work?.createdAt, until)}`
}

// 台账里的一步写成「事项：内容」，答复写成「用户答复：问题 → 答案」。
const ANSWERED = /^用户答复：([\s\S]*) → ([^\n]*)$/
const NAMED_STEP = /^(续派|补充|\d\d-\d\d \d\d:\d\d 复查)：([\s\S]*)$/

function workStep(text, brief) {
  if (text === '等待用户答复') return { text: '等你决定' }
  const [, question, answer] = ANSWERED.exec(text) ?? []
  // 提议的问题就是任务内容，页面下方已有
  if (answer) return { text: `你的答复：${answer}`, ...(question.trim() === String(brief ?? '').trim() ? {} : { body: question.trim() }) }
  const [, name, body] = NAMED_STEP.exec(text) ?? []
  return name ? { text: name, body: body.trim() } : { text: plainText(text) }
}

/** 任务的进展，最新的在前。结束时的一步只写状态，结论在页面上另有一块。 */
export function workSteps(work, now = Date.now()) {
  const { label, tone } = workMeta(work, now)
  const ended = ENDED_WORK_STATES.includes(work?.state)
  return orderedTimeline(work?.timeline).map(({ at, text }, index, all) => ({
    key: all.length - index,
    tone: index === 0 ? tone : 'na',
    time: fmtShort(at, now),
    ...(index === 0 && ended && work.conclusion?.includes(text) ? { text: label } : workStep(text, work?.brief)),
  }))
}

// 数据或代码到达前用的标题和占位版式（shape 见 AssistantKit 的 PanelLoading）。
const SETTINGS_LOADING = {
  persona: ['人设与规则', 'props'],
  brain: ['模型与记忆', 'props'],
  dispatch: ['派发方式', 'props'],
  tools: ['助理工具', 'list'],
  logs: ['运行日志', 'list'],
  history: ['修改记录', 'list'],
  voice: ['语音通话', 'props'],
  notify: ['通知', 'props'],
}
const PERSONA_PARTS = { persona: '人设', rules: '对话规则', execution: '派发规则' }
export function panelLoading(panel, detail = []) {
  const [key, part] = detail
  const { title = '', shape = 'list' } = panelOf(panel) ?? {}
  if (!key) return { title, shape }
  if (panel === 'settings') {
    if (key === 'persona' && PERSONA_PARTS[part]) return { title: PERSONA_PARTS[part], shape: 'text' }
    const [name, layout] = SETTINGS_LOADING[key] ?? [title, shape]
    return { title: name, shape: layout }
  }
  if (panel === 'schedules') return { title: key === 'patrol' ? '定时巡查' : '定时任务', shape: 'props' }
  return { title, shape: 'detail' }
}
export const DEFAULT_ASSISTANT_PANEL = 'overview'
export const ASSISTANT_FULLSCREEN_QUERY = '(width < 1200px)'

const panelOrNull = (key) => panelOf(key)?.key ?? null

// 路由 #/assistant/<key> 里的面板键；不是已登记的面板时返回 null。
export function assistantPanelKey(route) {
  if (route?.page !== 'assistant') return null
  return panelOrNull(route.parts?.[0])
}

// 路由 #/assistant/<面板>/<条目…> 里面板之后的部分；没有时是空数组，即列表页。
export function assistantDetail(route) {
  if (!assistantPanelKey(route)) return []
  try {
    return route.parts.slice(1).filter(Boolean).map(decodeURIComponent)
  } catch {
    return []
  }
}

export function assistantHref(panel, ...detail) {
  return ['#/assistant', panel, ...detail.map(encodeURIComponent)].join('/')
}

// 详情页的上一级：编辑页回到所编辑的那一条，设置里的正文与修改记录回到各自列表，其余都回到所在面板。
export function assistantParentHref(panel, detail) {
  if (detail.at(-1) === 'edit') return assistantHref(panel, ...detail.slice(0, -1))
  return panel === 'settings' && ['persona', 'history'].includes(detail[0]) && detail.length > 1 ? assistantHref('settings', detail[0]) : assistantHref(panel)
}

// ISO 时间 → 输入框用的北京时间 YYYY-MM-DDTHH:mm，与守护解析输入时用的时区一致
export function toTimeInput(value) {
  const ms = Date.parse(value ?? '')
  return Number.isFinite(ms) ? new Date(ms + 8 * 3600000).toISOString().slice(0, 16) : ''
}

// 上次看的面板，没有记录时用默认面板。
export function lastAssistantPanel(prefs) {
  return panelOrNull(prefs?.key) ?? DEFAULT_ASSISTANT_PANEL
}

// 当前该打开的面板：路由指定优先；否则面板被关掉时为 null，开着时用上次看的面板。
export function resolveAssistantPanel(routeKey, prefs) {
  if (panelOrNull(routeKey)) return routeKey
  if (prefs?.open === false) return null
  return lastAssistantPanel(prefs)
}

// 面板偏好（是否打开、上次看的面板）存于浏览器 localStorage 的这一键。
export const ASSISTANT_PANEL_PREFS_KEY = 'agent-mesh:assistant-panel'

export function parseAssistantPanelPrefs(raw) {
  try {
    const v = JSON.parse(raw ?? 'null')
    return { open: v?.open !== false, key: panelOrNull(v?.key) ?? DEFAULT_ASSISTANT_PANEL }
  } catch {
    return { open: true, key: DEFAULT_ASSISTANT_PANEL }
  }
}

// 断点：<768px 面板全屏；768–1199px 面板是右侧抽屉（对话仍可见，按面板偏好开关）；≥1200px 是 480px 侧栏。
export const ASSISTANT_DRAWER_QUERY = '(min-width: 768px) and (width < 1200px)'
export const ASSISTANT_NARROW_QUERY = '(width < 768px)'

// 收件箱角标与总览「未读」的条数：以服务端给的总数为准，没有时数第 1 页。
export function unreadInboxCount(inboxPanel) {
  if (Number.isSafeInteger(inboxPanel?.unread)) return inboxPanel.unread
  const items = Array.isArray(inboxPanel?.items) ? inboxPanel.items : []
  return items.filter((item) => item?.seen === false).length
}

export function unreadInboxItems(inboxPanel, limit = Infinity) {
  const items = Array.isArray(inboxPanel?.items) ? inboxPanel.items : []
  return items.filter((item) => item?.seen === false).slice(0, limit)
}

// 面板菜单里的数量，是 0 的不返回：派发任务是等用户决定的加进行中的，待办是没办完的，便签是没过期的，收件箱是未读的。
// 有要用户处理的带 tone，颜色与总览里同一状态相同，note 写给读屏软件；没有 tone 的只是数量。
export function panelCounts({ view, todos, notes, inbox, now = Date.now() }) {
  const { deciding, running } = assistantSummaryCounts(view)
  const nearest = sortOpenTodos(todos?.open, now)[0]
  const urgency = nearest ? todoUrgency(nearest, now) : null
  // 先显示的可能是上次的内容，这期间到期的便签不算
  const active = (notes?.active ?? []).filter((note) => noteStatusMeta(note, now).tone === 'ok')
  const counts = {
    tasks: { count: deciding + running, ...(deciding > 0 ? { tone: 'warn', note: '有等你决定的' } : {}) },
    inbox: { count: unreadInboxCount(inbox), tone: 'run', note: '未读' },
    todos: { count: todos?.open.length ?? 0, ...(urgency ? { tone: urgency.tone, note: `有${urgency.label}的` } : {}) },
    notes: { count: active.length },
  }
  return Object.fromEntries(Object.entries(counts).filter(([, { count }]) => count > 0))
}

// 近 24 小时失败的台账任务，新的在前。
export function recentFailedWorks(works, now = Date.now()) {
  const ref = toDate(now)?.getTime() ?? 0
  return (Array.isArray(works) ? works : [])
    .filter((work) => work?.state === 'failed' && (timeMs(work.updatedAt) || timeMs(work.createdAt)) >= ref - 86400000)
    .sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt))
}

// 近 24 小时失败的全部取回：服务端分页，新的在前，取到更早的或取完为止。
export async function allRecentFailures(fetchPage, now = Date.now()) {
  const first = await fetchPage(1)
  const found = new Map(first.items.map((work) => [work.id, work]))
  let last = first.items
  for (let page = 2; page <= first.pages && last.length > 0 && recentFailedWorks(last, now).length === last.length; page++) {
    last = (await fetchPage(page)).items
    for (const work of last) found.set(work.id, work)
  }
  return { ...first, items: [...found.values()] }
}

// 总览里进行中的任务和未读消息最多列这么多条，更多的点「全部」
const OVERVIEW_ROW_LIMIT = 3

// 总览的数据模型：只列眼下要关心的事，没有内容的区块不返回，顺序固定为
// 系统状态 → 等你决定 → 任务列表（近 24 小时失败的和进行中的）→ 待办事项（过期的和今天的）→ 未读消息。
// 以后的待办和便签不在这里，面板菜单里有它们的数量。more 为真表示没列全，标题右侧给出「全部」。
// quiet 为真（除了系统状态都没有内容）时页面显示「现在没有要你关心的事」。
export function overviewSections({ view, todos, inbox, jobs, settings, failedWorks, now = Date.now() } = {}) {
  const sections = []
  const normalized = normalizeAssistantView(view)

  // 状态行只说不正常或正在发生的事；一切正常时不占位置
  if (settings) {
    const items = []
    const brain = settings.brain ?? {}
    if (brain.state === 'error')
      items.push({ key: 'brain', label: brain.reason || brainStateLabel('error'), tone: 'bad', href: assistantHref('settings', 'brain') })
    else if (brain.state !== 'ready')
      items.push({ key: 'brain', label: `大脑${brainStateLabel(brain.state)}`, tone: 'warn', href: assistantHref('settings', 'brain') })
    for (const channel of Array.isArray(settings.channels) ? settings.channels : []) {
      if (!channel?.enabled || channel.state === 'connected') continue
      items.push({
        key: `channel:${channel.kind}`,
        label: `${channel.name}${channelStateLabel(channel)}`,
        tone: channel.state === 'error' ? 'bad' : 'warn',
        href: assistantHref('settings', 'channel', channel.kind),
      })
    }
    if (settings.voice?.inCall) items.push({ key: 'voice', label: '语音通话中', tone: 'run', href: assistantHref('settings', 'voice') })
    if (items.length > 0) sections.push({ key: 'status', items })
  }

  const deciding = pendingBoardEntries(view)
  if (deciding.length > 0) sections.push({ key: 'deciding', count: deciding.length, entries: deciding })

  const failed = [
    ...recentFailures(jobs ?? [], now).map((job) => ({ key: `job:${job.id}`, at: job.at, job })),
    ...recentFailedWorks(failedWorks, now).map((work) => ({ key: `work:${work.id}`, at: work.updatedAt ?? work.createdAt, work })),
  ].sort((a, b) => timeMs(b.at) - timeMs(a.at))
  const running = runningBoardWorks(normalized).map((work) => ({ key: `work:${work.id}`, work }))
  const tasks = [...failed, ...running.slice(0, OVERVIEW_ROW_LIMIT)]
  if (tasks.length > 0) sections.push({ key: 'tasks', count: failed.length + running.length, items: tasks, more: running.length > OVERVIEW_ROW_LIMIT })

  const open = sortOpenTodos(todos?.open, now)
  const near = open.filter((todo) => todoUrgency(todo, now))
  if (near.length > 0) sections.push({ key: 'todos', count: near.length, items: near, more: open.length > near.length })

  const unread = unreadInboxItems(inbox, OVERVIEW_ROW_LIMIT)
  const unreadCount = unreadInboxCount(inbox)
  if (unread.length > 0) sections.push({ key: 'inbox', count: unreadCount, items: unread, more: unreadCount > unread.length })

  return { sections, quiet: !sections.some((section) => section.key !== 'status') }
}
