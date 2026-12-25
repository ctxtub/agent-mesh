// 把宿主无关的标准展示事件拼成对话与处理过程。
import { taskState } from '../lib/status.js'

// 通用状态短语（大小写不敏感，前缀匹配）：不当作任务标题或回答
const GENERIC_STATUS_PREFIXES = [
  'completed',
  'runtime failed',
  'runtime canceled',
  'runtime cancelled',
  'runtime process has disappeared',
  'the request was cancelled by the client',
  'the request was canceled by the client',
]
export const isGenericStatusPhrase = (text) => {
  if (typeof text !== 'string') return false
  const t = text.trim().toLowerCase()
  return Boolean(t) && GENERIC_STATUS_PREFIXES.some((p) => t.startsWith(p))
}

const ENVELOPE_KEYS = new Set(['silent', 'title', 'text', 'urgency', 'format'])

// 定时任务要求执行者回投递信封：只含上面几个键的 JSON 对象，可包在代码块里。取出标题和正文给人看，其他回复原样返回。
export function replyText(text) {
  const raw = String(text ?? '').trim()
  const body = /^```(?:json)?([\s\S]*)```$/i.exec(raw)?.[1] ?? raw
  if (!body.trimStart().startsWith('{')) return text
  let envelope
  try {
    envelope = JSON.parse(body)
  } catch {
    return text
  }
  if (!Object.keys(envelope).every((key) => ENVELOPE_KEYS.has(key))) return text
  const title = envelope.silent === true ? '这次不用通知' : envelope.title
  return [title && `**${title}**`, envelope.text].filter(Boolean).join('\n\n') || text
}

/** 审批请求里给人看的部分：哪个工具、为什么、完整命令，其余参数一行一个。 */
export function approvalView({ resource = {}, expiresAt } = {}) {
  const { command, reason, cwd } = resource.native ?? {}
  const input = resource.input ?? { command, description: reason, cwd }
  const params = new Map(
    typeof input === 'string'
      ? [['command', input]]
      : Object.entries(input).flatMap(([name, value]) =>
          value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [[name, value]],
        ),
  )
  const take = (...names) => {
    const name = names.find((x) => params.get(x))
    const value = params.get(name)
    params.delete(name)
    return value
  }
  return {
    tool: resource.tool,
    about: take('description'),
    command: take('command', 'CommandLine'),
    params: [...params]
      .filter(([, value]) => value != null && value !== '')
      .map(([name, value]) => [name, typeof value === 'object' ? JSON.stringify(value) : String(value)]),
    expiresAt,
  }
}

// 统一文本提取：支持 string、{text}、{parts:[{text}]}、{content:[...]}
const msgText = (v) => {
  if (v == null) return null
  if (typeof v === 'string') return v.trim() ? v : null
  if (typeof v.text === 'string' && v.text.trim()) return v.text
  if (Array.isArray(v.parts)) {
    const t = v.parts
      .map((p) => (typeof p === 'string' ? p : (p?.text ?? '')))
      .filter(Boolean)
      .join('\n')
    return t.trim() ? t : null
  }
  if (Array.isArray(v.content)) {
    const t = v.content
      .map((p) => (typeof p === 'string' ? p : (p?.text ?? '')))
      .filter(Boolean)
      .join('\n')
    return t.trim() ? t : null
  }
  return null
}

// Standard display is the only presentation input. Raw data is kept separately.
export function normalizeEvent(row) {
  if (!row || typeof row !== 'object') return null
  const e = row.event ?? row
  if (typeof e.type !== 'string') return null
  return {
    seq: row.seq ?? e.seq ?? 0,
    type: e.type,
    turn: e.turn,
    ts: e.ts,
    id: e.id,
    nativeType: e.nativeType,
    truncated: e.truncated === true || e.display?.outputTruncated === true,
    ...(e.display ?? { cat: 'internal' }),
  }
}

// 页内按序合并。物理行游标可跨过坏行，也可在空页前进。
export function mergeTranscriptPage(rows, after, page) {
  const incoming = page.events.filter((row) => Number.isSafeInteger(row.seq) && row.seq > after)
  const cursor = Math.max(after, incoming.at(-1)?.seq ?? after, Number.isSafeInteger(page.scannedTo) ? page.scannedTo : after)
  const gap = incoming.some((row, index) => row.seq !== (incoming[index - 1]?.seq ?? after) + 1) || cursor > (incoming.at(-1)?.seq ?? after)
  if (!incoming.length) return { rows, cursor, gap }
  if (incoming[0].seq > (rows.at(-1)?.seq ?? 0)) return { rows: [...rows, ...incoming], cursor, gap }
  const bySeq = new Map(rows.map((row) => [row.seq, row]))
  for (const row of incoming) bySeq.set(row.seq, row)
  return { rows: [...bySeq.values()].sort((a, b) => a.seq - b.seq), cursor, gap }
}

const closeTools = (steps) => steps.map((step) => (step.type === 'tool' && step.status === 'running' ? { ...step, status: 'unknown' } : step))

// 事件流 → 过程模型
export function assembleProcess(rows) {
  const turns = []
  let cur = null,
    latestModel = null
  let truncated = false
  let finalIds = new Set()
  const internal = []

  const openTurn = (n, explicit, ts) => {
    if (explicit && cur?.implicit && (cur.steps.length === 0 || cur.n === n || !n)) {
      cur.implicit = false
      if (n != null) cur.n = n
      if (ts && !cur.startedAt) cur.startedAt = ts
      return cur
    }
    finalIds = new Set()
    cur = { n: n ?? turns.length + 1, implicit: !explicit, reason: null, model: null, startedAt: ts ?? null, endedAt: null, steps: [], stats: null }
    turns.push(cur)
    return cur
  }
  const inTurn = ({ ts, turn }) => {
    if (!cur) return openTurn(turn, false, ts)
    if (turn > cur.n && cur.steps.length) {
      cur.steps = closeTools(cur.steps)
      planStepIndex = null
      return openTurn(turn, false, ts)
    }
    return cur
  }

  const toolMaps = new Map(),
    msgMaps = new Map()
  let planStepIndex = null

  for (const row of rows ?? []) {
    const norm = normalizeEvent(row)
    if (!norm) continue

    if (norm.cat === 'internal') {
      internal.push({ seq: norm.seq, type: norm.type, nativeType: norm.nativeType, data: (row.event ?? row).data })
      continue
    }
    if (norm.cat === 'user') {
      inTurn(norm)
      continue
    }
    if (norm.cat === 'turn-start') {
      const t = openTurn(norm.turn, true, norm.ts)
      if (norm.model) {
        t.model = norm.model
        latestModel = norm.model
      }
      planStepIndex = null
      continue
    }
    if (norm.cat === 'turn-end') {
      const t = inTurn(norm)
      t.reason = norm.reason ?? 'TASK_STATE_COMPLETED'
      if (Array.isArray(norm.final)) t.final = norm.final
      else if (finalIds.size) t.final = [...finalIds]
      t.endedAt = norm.ts ?? t.endedAt
      t.steps = closeTools(t.steps)
      cur = null
      planStepIndex = null
      continue
    }

    const t = inTurn(norm)

    if (norm.cat === 'plan') {
      if (planStepIndex !== null && t.steps[planStepIndex]) {
        t.steps[planStepIndex].entries = norm.entries
      } else {
        const step = { type: 'plan', entries: norm.entries }
        planStepIndex = t.steps.length
        t.steps.push(step)
      }
      continue
    }
    if (norm.cat === 'error') {
      if (norm.code === 'TRANSCRIPT_QUOTA') truncated = true
      else t.steps.push({ type: 'error', code: norm.code, message: norm.message, ...(norm.truncated && { truncated: true }) })
      continue
    }
    if (norm.cat === 'assistant' || norm.cat === 'reasoning') {
      const parts = norm.parts?.length ? norm.parts : [{ kind: norm.cat === 'reasoning' ? 'reasoning' : 'text', text: norm.text }]
      const blocks = new Map()
      for (const part of parts) {
        if (!part.text?.trim()) continue
        const type = part.kind === 'reasoning' ? 'reasoning' : 'text'
        const block = blocks.get(type) ?? []
        block.push(part.text)
        blocks.set(type, block)
      }
      if (norm.final === true && norm.id) finalIds.add(norm.id)
      for (const [subType, block] of blocks) {
        const text = block.join('\n')
        const key = `${norm.id ?? `anon:${norm.seq}`}:${subType}`
        const map = msgMaps.get(t) ?? new Map()
        msgMaps.set(t, map)
        if (map.has(key)) {
          const idx = map.get(key)
          if (t.steps[idx]) {
            t.steps[idx].text = text
            t.steps[idx].truncated = norm.truncated
          }
        } else {
          const step = { type: subType, id: norm.id ?? `anon:${norm.seq}`, text, truncated: norm.truncated }
          map.set(key, t.steps.length)
          t.steps.push(step)
        }
      }
      continue
    }
    if (norm.cat === 'tool-call') {
      const key = norm.id ?? `anon:${norm.seq}`
      const map = toolMaps.get(t) ?? new Map()
      toolMaps.set(t, map)
      if (map.has(key)) {
        const info = map.get(key)
        const step = t.steps[info.stepIndex]
        if (step) {
          Object.assign(step, { title: norm.title, kind: norm.kind, arg: norm.arg, delegate: norm.delegate, truncated: step.truncated || norm.truncated })
          info.call ??= norm
          step.raw.call = norm
          step.unpaired = false
        }
      } else {
        const step = {
          type: 'tool',
          id: key,
          kind: norm.kind,
          title: norm.title,
          arg: norm.arg,
          status: 'running',
          output: null,
          changes: null,
          durationMs: null,
          truncated: norm.truncated,
          unpaired: false,
          raw: { call: norm, result: null },
          ...(norm.kind === 'delegate' ? { delegate: norm.delegate } : {}),
        }
        map.set(key, { stepIndex: t.steps.length, call: norm, result: null })
        t.steps.push(step)
      }
      continue
    }
    if (norm.cat === 'tool-result') {
      const key = norm.id ?? `anon:${norm.seq}`
      const map = toolMaps.get(t) ?? new Map()
      toolMaps.set(t, map)
      if (map.has(key)) {
        const info = map.get(key)
        info.result = norm
        const step = t.steps[info.stepIndex]
        if (step) {
          step.output = norm.output
          step.changes = norm.changes
          step.truncated = step.truncated || norm.truncated
          step.status = norm.isError || norm.status === 'failed' ? 'failed' : norm.status === 'running' ? 'running' : 'done'
          // 运行中的进度更新不是结束时刻，不显示耗时。
          step.durationMs = step.status !== 'running' && info.call?.ts && norm.ts ? Math.max(0, norm.ts - info.call.ts) : null
          step.raw.result = norm
        }
      } else {
        const step = {
          type: 'tool',
          id: key,
          kind: 'other',
          title: '工具结果',
          arg: null,
          status: norm.isError || norm.status === 'failed' ? 'failed' : norm.status === 'running' ? 'running' : 'done',
          output: norm.output,
          changes: norm.changes,
          durationMs: null,
          truncated: norm.truncated,
          unpaired: true,
          raw: { call: null, result: norm },
        }
        map.set(key, { stepIndex: t.steps.length, call: null, result: norm })
        t.steps.push(step)
      }
    }
  }

  if (cur && finalIds.size) cur.final = [...finalIds]

  for (const t of turns) {
    let commands = 0,
      reads = 0,
      edits = 0,
      searches = 0,
      fetches = 0,
      delegations = 0,
      others = 0,
      failed = 0
    for (const s of t.steps) {
      if (s.type === 'tool') {
        if (s.kind === 'command') commands++
        else if (s.kind === 'read') reads++
        else if (s.kind === 'edit') edits++
        else if (s.kind === 'search') searches++
        else if (s.kind === 'fetch') fetches++
        else if (s.kind === 'delegate') delegations++
        else others++
        if (s.status === 'failed') failed++
      } else if (s.type === 'error') failed++
    }
    t.stats = { total: t.steps.length, commands, reads, edits, searches, fetches, delegations, others, failed }
    delete t.implicit
  }

  const hasProcess = turns.some((t) => t.steps.some((s) => s.type !== 'error'))
  return { turns, model: latestModel, internal, hasProcess, ...(truncated && { truncated: true }) }
}

function hideFinalSteps(turn, answer) {
  const ids = new Set(turn.final)
  const finalSteps = turn.steps.filter((step) => step.type === 'text' && ids.has(step.id))
  turn.finalText = finalSteps.map((step) => step.text).join('\n\n')
  turn.finalTruncated = finalSteps.some((step) => step.truncated)
  const reply = (answer || turn.finalText).trim()
  turn.steps = turn.steps.filter((step) => {
    if (step.type !== 'text') return true
    const text = step.text.trim()
    return !ids.has(step.id) && (!reply || (text !== reply && !(step.truncated && text && reply.startsWith(text))))
  })
  turn.stats = { ...turn.stats, total: turn.steps.length }
}

// ── A2A 任务 → 对话消息 ──────────────────────────────────────────────
export function buildConversation({ task, process }) {
  const normState = taskState(task?.status?.state ?? task?.state)
  const proc = Array.isArray(process)
    ? assembleProcess(process)
    : process && typeof process === 'object' && Array.isArray(process.turns)
      ? process
      : { turns: [], model: null, internal: [], hasProcess: false }

  const history = Array.isArray(task?.history) ? task.history : []
  const callerHistory = history.filter((h) => h && (h.role === 'ROLE_USER' || h.role === 'user'))
  const agentHistory = history.filter((h) => h && (h.role === 'ROLE_AGENT' || h.role === 'agent' || h.role === 'assistant'))

  const callerTurns = []
  for (const item of callerHistory) {
    if (!item.metadata?.mesh?.steer || !callerTurns.length) callerTurns.push([])
    callerTurns.at(-1).push(item)
  }
  if (!callerTurns.length && task?.prompt) {
    callerTurns.push([{ text: task.prompt, ts: task.createdAt ? new Date(task.createdAt).getTime() : undefined }])
  }
  if (!callerTurns.length && !agentHistory.length && !task) return { messages: [], state: normState }

  const pairCount = Math.max(callerTurns.length, 1)
  const messages = []

  for (let i = 0; i < pairCount; i++) {
    for (const cItem of callerTurns[i] ?? []) {
      const cText = msgText(cItem) ?? ''
      const ts = cItem.ts ?? (cItem.createdAt ? new Date(cItem.createdAt).getTime() : undefined)
      messages.push({ role: 'caller', text: cText, ...(ts != null ? { ts } : {}) })
    }

    const isLast = i === pairCount - 1
    let answer = null,
      partial = null,
      ask = null,
      approval = null,
      error = null,
      canceled = false
    const turn = proc.turns[i] ? { ...proc.turns[i], steps: [...proc.turns[i].steps] } : null

    if (!isLast) {
      answer = msgText(agentHistory[i])
    } else {
      const statusMsg = msgText(task?.status?.message)
      switch (normState) {
        case 'completed': {
          const replyArt = task?.artifacts?.findLast((a) => a && (a.name === 'reply' || a.name === 'final_response'))
          answer = msgText(agentHistory[agentHistory.length - 1]) ?? (replyArt ? msgText(replyArt) : null)
          break
        }
        case 'input-required': {
          ask = statusMsg
          break
        }
        case 'auth-required': {
          approval = task?.metadata?.approval ?? null
          break
        }
        case 'failed':
        case 'rejected': {
          const code = task?.metadata?.failureCode ?? task?.status?.code ?? 'FAILED'
          // 有宿主原话时卡片正文显示原话、折叠区放完整失败说明；没有时（如执行结局未确认）
          // 失败说明本身就是 mesh 观察到的原因，直接作为正文。
          const hostError = task?.metadata?.hostError ?? null
          error = { code, message: hostError ?? statusMsg ?? null }
          partial = hostError ? statusMsg || null : null
          break
        }
        case 'canceled': {
          canceled = true
          const isGeneric = statusMsg && isGenericStatusPhrase(statusMsg)
          const code = task?.metadata?.failureCode ?? task?.status?.code ?? 'CANCELED'
          if (isGeneric) error = { code, message: statusMsg }
          else if (statusMsg) {
            partial = statusMsg
            error = { code, message: null }
          } else error = { code, message: null }
          break
        }
        default:
          break
      }
    }

    const hasExtraTurns = isLast && proc.turns.length > pairCount
    const taskAnswer = answer
    if (hasExtraTurns) answer = null
    const state = turn?.reason ?? (isLast && !hasExtraTurns ? normState : null)
    const settled = isTerminal(state)
    if (turn && settled) turn.steps = closeTools(turn.steps)
    if (turn && (answer || taskState(state) === 'completed')) hideFinalSteps(turn, answer)

    const answerTruncated = !answer && Boolean(turn?.finalTruncated)
    if (!answer && turn?.finalText && !error && !canceled) answer = turn.finalText

    const turnState = turn?.reason ? taskState(turn.reason) : null
    if (['failed', 'rejected', 'canceled'].includes(turnState)) {
      answer = null
      error ??= { code: turnState.toUpperCase(), message: null }
      canceled = turnState === 'canceled'
    }

    const agentMsg = { role: 'agent', answer, answerTruncated, partial, ask, approval, error, canceled, turn }
    if (hasExtraTurns) {
      const extra = proc.turns.slice(pairCount).map((t) => ({ ...t, steps: [...t.steps] }))
      const last = extra.at(-1)
      for (const t of extra) {
        const end = taskState(t.reason ?? (t === last ? normState : null))
        if (isTerminal(end)) t.steps = closeTools(t.steps)
        if (end === 'completed') hideFinalSteps(t, t === last ? taskAnswer : null)
      }
      if (taskAnswer && normState === 'completed') {
        last.finalText = taskAnswer
        last.finalTruncated = false
      }
      agentMsg.extraTurns = extra
    }
    messages.push(agentMsg)
  }

  return { messages, state: normState }
}

const isTerminal = (state) => ['completed', 'failed', 'rejected', 'canceled'].includes(taskState(state))

/**
 * 转录不完整时区分有无可显示的事件。
 */
export function fmtTruncNotice(count) {
  const n = typeof count === 'number' ? count : 0
  return n > 0 ? '转录不完整' : '转录读取不完整'
}

/**
 * 一轮里没有步骤时，过程的位置写什么；不用写时为 null。
 * - 记录不完整：说明不完整；
 * - 还在读，或还在执行：不写，免得刚出现就变；
 * - 一条事件都没有：宿主没有上报；
 * - 有答复：没有用工具，直接答的。没有答复的（取消、失败）不写。
 */
export function processFoldHint({ turn, answered = false, running = false, truncated = false, eventCount = 0, loaded = false, failed = false } = {}) {
  if (turn?.steps?.length) return null
  if (truncated) return { text: fmtTruncNotice(eventCount), warn: true }
  if (running || (!loaded && !failed)) return null
  if (eventCount === 0) return { text: '该宿主未上报执行过程', warn: false }
  return answered ? { text: '本轮未调用工具，直接作答', warn: false } : null
}
