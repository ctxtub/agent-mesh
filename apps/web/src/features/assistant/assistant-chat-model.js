// 助理对话页数据层纯函数：历史累积、消息行、附件与停止规则。无 DOM/React 依赖。

import { fmtShort } from '../../lib/format.js'
import { describeTurn, mergeTurns } from './assistant-model.js'

// 连续的用户消息相隔不超过这个时长时收成一组，只在组末显示时间
const GROUP_GAP_MS = 5 * 60000
export const MAX_ATTACHMENTS = 6
export const MAX_ATTACHMENT_BYTES = 30 * 1024 * 1024
// 控制台单次请求体上限 256 KiB，base64 后要放得下
export const UPLOAD_CHUNK_BYTES = 180 * 1024

const dayOf = (at) => {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function dayLabel(at, now = Date.now()) {
  const days = Math.round((dayOf(now) - dayOf(at)) / 86400000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  const d = new Date(at)
  const text = `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  return d.getFullYear() === new Date(now).getFullYear() ? text : `${d.getFullYear()} 年 ${text}`
}

// 已看到的历史与最新一页拼接。最新一页会随新消息前移，被挤出去的轮次留在已看历史里；
// 两段没有交集（离开太久）时丢掉旧段，避免中间缺一截。
export function foldTurns(history, conversation) {
  const current = conversation?.turns ?? []
  const seen = history?.turns ?? []
  if (current.length === 0) return history ?? { turns: [], nextBefore: conversation?.nextBefore ?? null }
  const ids = new Set(current.map((turn) => turn.id))
  if (!seen.some((turn) => ids.has(turn.id))) return { turns: current, nextBefore: conversation.nextBefore ?? null }
  return { turns: mergeTurns(seen, current), nextBefore: history.nextBefore }
}

const BACKGROUND_TEXT = {
  巡查: '正在巡查',
  定时任务: '正在处理定时任务',
  任务进展: '正在整理任务进展',
  通话记录: '正在整理通话记录',
}

export function backgroundText(title) {
  return BACKGROUND_TEXT[title] ?? '正在处理'
}

// 停止按钮作用的轮次：先是处理中的，其次最早排队的；已停止的不再列入。
export function stoppableTurn(active) {
  const list = Array.isArray(active) ? active : []
  return list.find((turn) => turn.state === 'running') ?? list.find((turn) => turn.state === 'queued') ?? null
}

/** 附件的地址：按轮次和附件编号取。刚从这个页面传上去的图用本地预览，不重新下载。 */
const located = (turnId, files, previews) =>
  (Array.isArray(files) ? files : []).map((file) => ({
    ...file,
    url: file.url ?? previews?.get(file.id) ?? `/api/assistant/file?turn=${encodeURIComponent(turnId)}&file=${encodeURIComponent(file.id)}`,
  }))

const turnNote = (turn) => (turn.stopped ? '已停止' : turn.failed ? '没有处理成功' : '')
const ACTIVE_NOTE = { queued: '排队中', stopped: '正在停止' }

// 历史、在途与刚发出的消息整理成渲染行：日期分隔、用户消息、处理过程、助理正文、后台卡片、处理中提示。
// 后台轮次的处理过程放在卡片展开后的内容里，不单独成行。
// tight 表示与上一行同组，time 只在同组最后一条上有值。
export function chatRows({ turns = [], active = [], pending = [], background = '', busy = false, previews, now = Date.now() } = {}) {
  const rows = []
  let day = null
  const push = (row, at) => {
    if (at) {
      const next = dayOf(at)
      if (next !== day) {
        rows.push({ kind: 'day', key: `day:${next}`, label: dayLabel(at, now) })
        day = next
      }
    }
    const last = rows.at(-1)
    if (row.kind === 'user' && last?.kind === 'user' && row.at - last.at <= GROUP_GAP_MS && row.channel === last.channel) {
      row.tight = true
      last.time = ''
    }
    if (row.kind === 'card' && last?.kind === 'card') row.tight = true
    rows.push(row)
  }
  const user = (turn, extra) =>
    push(
      {
        kind: 'user',
        key: `${turn.id}:user`,
        id: turn.id,
        at: turn.at,
        text: typeof turn.input === 'string' ? turn.input.trim() : '',
        files: located(turn.id, turn.files, previews),
        channel: turn.channelName ?? '',
        // 日期已由分隔线写明，这里只留时刻
        time: fmtShort(turn.at, turn.at),
        note: '',
        tight: false,
        ...extra,
      },
      turn.at,
    )
  const sent = (turn) => {
    const files = located(turn.id, turn.sent, previews)
    if (files.length) push({ kind: 'files', key: `${turn.id}:files`, files })
  }
  const known = new Set()
  for (const turn of turns) {
    known.add(turn.id)
    const item = describeTurn(turn)
    if (item.origin === 'user') {
      const stoppedOnly = turn.stopped && item.replyText === '已停止。'
      if (item.userText || turn.files?.length) user(turn, { note: turnNote(turn) })
      if (turn.steps) push({ kind: 'process', key: `${turn.id}:process`, id: turn.id, steps: turn.steps, live: false })
      if (item.replyText && !stoppedOnly) push({ kind: 'reply', key: `${turn.id}:reply`, text: item.replyText })
      sent(turn)
    } else {
      push({ kind: 'card', key: `${turn.id}:card`, id: turn.id, card: item.card, at: item.at, steps: turn.steps ?? 0, tight: false }, item.at)
      if (item.replyText) push({ kind: 'reply', key: `${turn.id}:reply`, text: item.replyText })
      sent(turn)
    }
  }
  let running = false
  for (const turn of active) {
    if (known.has(turn.id)) continue
    known.add(turn.id)
    user(turn, { note: ACTIVE_NOTE[turn.state] ?? '', queued: turn.state === 'queued' })
    if (turn.state !== 'running') continue
    running = true
    if (turn.steps) push({ kind: 'process', key: `${turn.id}:process`, id: turn.id, steps: turn.steps, live: true })
    if (turn.partial) push({ kind: 'reply', key: `${turn.id}:reply`, text: turn.partial, live: true })
    else if (!turn.steps) push({ kind: 'working', key: 'working', text: '正在处理' })
  }
  for (const turn of pending) {
    if (turn.id && known.has(turn.id)) continue
    user({ ...turn, id: turn.id ?? turn.key }, { key: `${turn.id ?? turn.key}:user`, note: turn.id ? '' : '发送中' })
  }
  if (!running && background) push({ kind: 'working', key: 'working', text: backgroundText(background) })
  else if (!running && busy && active.length === 0) push({ kind: 'working', key: 'working', text: '正在处理' })
  return rows
}

// 新选的文件里哪些能加：超出数量、过大或为空的给出原因。
export function admitFiles(files, count) {
  const accepted = []
  let reason = ''
  for (const file of files) {
    if (file.size > MAX_ATTACHMENT_BYTES) reason = `「${file.name}」超过 30 MB`
    else if (file.size === 0) reason = `「${file.name}」是空文件`
    else if (count + accepted.length >= MAX_ATTACHMENTS) {
      reason = `一次最多 ${MAX_ATTACHMENTS} 个附件`
      break
    } else accepted.push(file)
  }
  return { accepted, reason }
}

export function canSend(text, attachments) {
  const list = Array.isArray(attachments) ? attachments : []
  return list.every((item) => item.status === 'done') && Boolean(text.trim() || list.length)
}
