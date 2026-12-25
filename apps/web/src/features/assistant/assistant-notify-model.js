// 助理浏览器通知与会话提醒纯函数数据层：无 DOM/React 依赖，供页面与 Node 单测直接复用。
import { plainText } from '../../lib/plain-text.js'

export const NOTIFY_STORAGE_KEY = 'agent-mesh:assistant-notify'

export const DEFAULT_PREFS = Object.freeze({
  notification: false,
  sound: false,
  volume: 60,
  events: Object.freeze({
    decision: true,
    reply: true,
    complete: true,
  }),
})

const COMPLETE_TITLES = {
  done: '任务完成',
  failed: '任务失败',
  canceled: '任务已取消',
}

/** 浏览器通知正文：先去 Markdown 压成一行，再按字符数截断（默认 60 字），超出加「…」。 */
export function noticeBody(text, max = 60) {
  const plain = plainText(text)
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 60
  const chars = Array.from(plain)
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : plain
}

/** 读取并归一化提醒偏好：支持 JSON 字符串或普通对象，坏输入回退默认值。 */
export function readPrefs(raw) {
  let obj = raw
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj)
    } catch {
      obj = null
    }
  }
  const src = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  const ev = src.events && typeof src.events === 'object' && !Array.isArray(src.events) ? src.events : {}
  const rawVolume = typeof src.volume === 'number' && Number.isFinite(src.volume) ? src.volume : DEFAULT_PREFS.volume
  const volume = Math.round(Math.min(100, Math.max(0, rawVolume)))
  return {
    notification: typeof src.notification === 'boolean' ? src.notification : DEFAULT_PREFS.notification,
    sound: typeof src.sound === 'boolean' ? src.sound : DEFAULT_PREFS.sound,
    volume,
    events: {
      decision: typeof ev.decision === 'boolean' ? ev.decision : DEFAULT_PREFS.events.decision,
      reply: typeof ev.reply === 'boolean' ? ev.reply : DEFAULT_PREFS.events.reply,
      complete: typeof ev.complete === 'boolean' ? ev.complete : DEFAULT_PREFS.events.complete,
    },
  }
}

/** 是否开启了任一提醒方式（决定页面不可见时是否维持轮询）。 */
export function hasAnyNotifyChannel(prefs) {
  const p = readPrefs(prefs)
  const anyChannel = p.notification || p.sound
  const anyEvent = p.events.decision || p.events.reply || p.events.complete
  return Boolean(anyChannel && anyEvent)
}

function firstQuestionText(action) {
  const first = Array.isArray(action?.questions) ? action.questions[0] : null
  if (!first || typeof first !== 'object') return ''
  if (typeof first.prompt === 'string' && first.prompt.trim()) return first.prompt.trim()
  if (typeof first.question === 'string' && first.question.trim()) return first.question.trim()
  return ''
}

/**
 * 从 assistant.view 提取当前三类提醒候选：
 * - decisions：待决策动作列表
 * - reply：最新一条非静默、有回复的轮次
 * - done：board.done 第 1 页已结束任务列表（非第 1 页返回 null，不参与比对）
 */
export function notifyCandidates(view) {
  const actions = Array.isArray(view?.actions) ? view.actions : []
  const decisions = []
  for (const action of actions) {
    if (!action || typeof action !== 'object') continue
    const id = typeof action.id === 'string' ? action.id.trim() : ''
    if (!id) continue
    const actionTitle = typeof action.title === 'string' ? action.title.trim() : ''
    const detail = firstQuestionText(action) || (typeof action.brief === 'string' ? action.brief.trim() : '')
    const rawBody = actionTitle && detail ? `${actionTitle}：${detail}` : actionTitle || detail
    decisions.push({
      type: 'decision',
      id,
      title: '需要你决定',
      body: noticeBody(rawBody),
      tag: `agent-mesh-decide-${id}`,
      renotify: false,
      target: '#/assistant',
    })
  }

  const turns = Array.isArray(view?.conversation?.turns) ? view.conversation.turns : []
  let reply = null
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (!turn || typeof turn !== 'object' || turn.quiet) continue
    const id = typeof turn.id === 'string' ? turn.id.trim() : ''
    const text = typeof turn.reply === 'string' ? turn.reply.trim() : ''
    if (!id || !text) continue
    reply = {
      type: 'reply',
      id,
      title: '助理回复了',
      body: noticeBody(text),
      tag: 'agent-mesh-reply',
      renotify: true,
      target: '#/assistant',
    }
    break
  }

  const doneRaw = view?.board?.done
  const donePage = typeof doneRaw?.page === 'number' && Number.isSafeInteger(doneRaw.page) ? doneRaw.page : 1
  let done = null
  if (donePage === 1) {
    const items = Array.isArray(doneRaw?.items) ? doneRaw.items : []
    done = []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      if (!id) continue
      const workTitle = typeof item.title === 'string' ? item.title.trim() : ''
      const conclusion = typeof item.conclusion === 'string' ? item.conclusion.trim() : ''
      const rawBody = workTitle && conclusion ? `${workTitle}：${conclusion}` : workTitle || conclusion
      const title = item.dispatchStatus === 'not-submitted' ? '任务未提交' : (COMPLETE_TITLES[item.state] ?? '任务结束')
      done.push({
        type: 'complete',
        id,
        state: typeof item.state === 'string' ? item.state : '',
        title,
        body: noticeBody(rawBody),
        tag: `agent-mesh-work-${id}`,
        renotify: false,
        target: '#/assistant/tasks',
      })
    }
  }

  return { decisions, reply, done }
}

/**
 * 比对上一次基线与最新 view，计算本次应触发的提醒列表并推进基线。
 * prevState 为 null 时只记基线不提醒；页面可见且在助理对话页时不弹系统通知。
 */
export function notifyEvents(prevState, view, prefs = DEFAULT_PREFS, context = {}) {
  const p = readPrefs(prefs)
  const candidates = notifyCandidates(view)
  const seenActionIds = candidates.decisions.map((d) => d.id)
  const currentDoneIds = candidates.done === null ? null : candidates.done.map((d) => d.id)

  if (!prevState) {
    return {
      state: {
        replyId: candidates.reply?.id ?? null,
        seenActionIds,
        doneIds: currentDoneIds,
      },
      notices: [],
    }
  }

  // 页面可见且就在助理对话页：用户正看着，不触发提醒，只推进基线。
  const watching = Boolean(context?.visible && context?.onAssistantChat)
  const channelsFor = () => ({
    notification: Boolean(p.notification && !watching),
    sound: Boolean(p.sound && !watching),
  })

  const notices = []
  const push = (candidate) => {
    const channels = channelsFor()
    if (!channels.notification && !channels.sound) return
    notices.push({ ...candidate, channels })
  }

  // 待决策：只记当前还在等的 id，答掉的动作移出基线。
  const prevActionSet = new Set(Array.isArray(prevState.seenActionIds) ? prevState.seenActionIds : [])
  if (p.events.decision) {
    for (const decision of candidates.decisions) {
      if (!prevActionSet.has(decision.id)) push(decision)
    }
  }

  // 助理回复：最新一条非静默、有回复的轮次 id 变化时提醒。
  const prevReplyId = prevState.replyId ?? null
  const nextReplyId = candidates.reply?.id ?? prevReplyId
  if (p.events.reply && candidates.reply && candidates.reply.id !== prevReplyId) {
    push(candidates.reply)
  }

  // 任务结束：仅比对 board.done 第 1 页；首次见到第 1 页时只记基线。
  let nextDoneIds = Array.isArray(prevState.doneIds) ? prevState.doneIds : null
  if (candidates.done !== null) {
    if (Array.isArray(prevState.doneIds)) {
      const prevDoneSet = new Set(prevState.doneIds)
      if (p.events.complete) {
        for (const item of candidates.done) {
          if (!prevDoneSet.has(item.id)) push(item)
        }
      }
    }
    nextDoneIds = currentDoneIds
  }

  return {
    state: {
      replyId: nextReplyId,
      seenActionIds,
      doneIds: nextDoneIds,
    },
    notices,
  }
}
