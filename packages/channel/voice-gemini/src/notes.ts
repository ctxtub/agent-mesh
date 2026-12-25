import type { Question, VoiceWork, WorkResult } from '@agent-mesh/contracts/assistant-voice'

export type { VoiceWork } from '@agent-mesh/contracts/assistant-voice'
export interface Folded {
  works: Map<string, VoiceWork>
}
export interface Note {
  key: string
  urgent: boolean
  workId: string
  text: string
  title?: string
  truncated?: boolean
  check?: Pick<VoiceWork, 'acceptance' | 'supplemented'>
}
// 通话中的回报：台账变化换成给模型的系统提示，以及只在模型静默时才放出的提示队列。纯逻辑，时钟注入。

const NOTE_QUIET_MS = 1000
/** 模型该开口了（用户刚说完，提示或工具结果刚发出）：最多等它这么久。 */
export const REPLY_WAIT_MS = 4000
/** 用户开始说话后，最多等他说这么久。 */
export const TALK_WAIT_MS = 60_000
export const NOTE_PREFIX = '[系统提示]'

function clip(text: unknown, max: number) {
  const s = String(text ?? '').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

const RESULT_HOW =
  '请在电话里把用户问的这件事答完整：先说结论，再把用户关心的要点和数字说清楚，用口语串起来，不念 Markdown 符号和链接。不要让用户去「助手事务」或别处看，也不要提「助手事务」。内容很长（比如几十项的清单）时，说总数和最要紧的几项，问用户要不要接着往下念，用户要就接着念。数字、时间、名字照上面的结果说，以它为准，你之前说过的不一致就纠正；不要编造，不要为此再派任务。'

/**
 * 结果提示的正文。body 是任务结果原文，不截断：精简由模型在转告时做。
 * 派的时候写了验收要求的，没核实的不能说成确定；补查由后台的任务进展轮次派，只补一次。
 */
export function resultNoteText(title: string, body: unknown, { acceptance, supplemented }: Pick<VoiceWork, 'acceptance' | 'supplemented'> = {}) {
  const text = String(body ?? '').trim()
  if (!acceptance) return [`${NOTE_PREFIX} 任务「${title}」有结果了。结果：`, text, RESULT_HOW].join('\n')
  const next = supplemented
    ? '已经补查过一次，不会再自动查，不要说还在查；问用户要不要另派一个任务重新核对。'
    : '后台会再核对一遍，有新结果再告诉他，不要为此再派任务。'
  // 没写依据就是没核实，由代码认定，不靠模型自己看出来。
  if (!/^[\s*#>-]*依据[\s*]*[：:]/m.test(text))
    return [
      `${NOTE_PREFIX} 任务「${title}」只有初步结果，还没有核实，不能当成确定的说。初步结果：`,
      text,
      `派任务时要求核对：${acceptance}。执行方没说查过这些。`,
      `用一两句话告诉用户：初步查到什么，哪一点还没核实，所以还不能确定。${next}`,
    ].join('\n')
  return [
    `${NOTE_PREFIX} 任务「${title}」有结果了。结果：`,
    text,
    RESULT_HOW,
    `派任务时要求核对：${acceptance}。开口前先拿「依据」对照：都核对过就只说结果，不提核对，也不问要不要再查。依据里写了没查、不确定的，必须在说完结果后接一句哪一点还没核实、结果可能不全：${next}`,
  ].join('\n')
}

function resultNote(work: VoiceWork, r: WorkResult) {
  return {
    key: `result:${work.id}:${r.n}`,
    urgent: false,
    workId: work.id,
    title: work.title,
    // 台账里的结果只存前一段；被截断的由通话在发出前去执行会话取完整原文
    truncated: Boolean(r.truncated),
    check: { acceptance: work.acceptance, supplemented: work.supplemented },
    text: resultNoteText(work.title, r.preview || r.conclusion, work),
  }
}

function failureNote(work: VoiceWork, r: WorkResult) {
  const reason = clip(r.error?.message || r.conclusion || '没有给出原因', 300)
  return {
    key: `result:${work.id}:${r.n}`,
    urgent: false,
    workId: work.id,
    text: `${NOTE_PREFIX} 任务「${work.title}」没做成：${reason}。用一句话告诉用户原因，不要自己重派。`,
  }
}

function waitingNote(work: VoiceWork, action: NonNullable<VoiceWork['pendingAction']>) {
  const key = `wait:${work.id}:${action.actionId}`
  const head =
    action.kind === 'proposal'
      ? `${NOTE_PREFIX} 有一条建议「${work.title}」等用户决定`
      : `${NOTE_PREFIX} 任务「${work.title}」（任务号 ${work.id}）停下来等用户决定`
  const answer = (choices: string) =>
    `决策卡片编号 ${action.actionId.slice(0, 10)} 不要念出。本人明确表态后调用 decision_answer，${choices}quote 使用这次完整用户原话；不确定先追问。`
  if (action.by === 'plugin') {
    return {
      key,
      urgent: true,
      workId: work.id,
      text: `${head}：它被重启打断了，要不要继续。用一句话问用户要不要继续。${answer('choices 填「继续」或「放弃」，')}`,
    }
  }
  if (action.kind === 'approval') {
    const impact = action.impact ? `影响：${clip(action.impact, 200)}。` : ''
    return {
      key,
      urgent: true,
      workId: work.id,
      text: `${head}：${clip(action.question, 300)}。${impact}用一两句话把要批准的事告诉用户，问同不同意。${answer('choices 填「同意」或「拒绝」，')}`,
    }
  }
  const questions: Question[] =
    Array.isArray(action.questions) && action.questions.length > 0
      ? action.questions
      : [{ question: action.question, options: action.options, recommended: action.recommended }]
  const lines = questions.map((q, i) => {
    const options =
      Array.isArray(q.options) && q.options.length > 0
        ? `选项：${q.options.map((o, j) => `${o.label}${q.recommended === o.key || q.recommended === j + 1 ? '（推荐）' : ''}`).join('；')}${q.multi ? '，可多选' : ''}。`
        : ''
    return `${questions.length > 1 ? `第 ${i + 1} 题：` : ''}${clip(q.question, 300)}。${options}`
  })
  const how =
    questions.length > 1
      ? '用一两句话把问题和选项一题一题念给用户；请用户在控制台的决策卡片上作答，不要替用户决定。念的时候不报任务号。'
      : `用一两句话把问题和选项念给用户，不要替用户决定。${answer(questions[0].options?.length ? 'choices 填选项文字，' : '这是文字题，不填 choices，')}`
  return { key, urgent: false, workId: work.id, text: `${head}：${lines.join('')}${how}` }
}

/**
 * 比较前后两次折叠台账，只对 watchSet 里的任务产出提示：
 * 新出现的待决策、新的结果（成功给结论预览，失败给原因）。静默结果（notify 为假）不提示。
 * 同一次变化里既有新结果又有新待决策时，只提示待决策。
 */
export function diffWorks(prevFolded: Folded | null, nextFolded: Folded, watchSet: Set<string>) {
  const notes: Note[] = []
  for (const id of watchSet) {
    const next = nextFolded.works.get(id)
    if (!next) continue
    const prev = prevFolded?.works.get(id)
    const seen = new Set((prev?.results ?? []).map((r) => r.n))
    const action = next.pendingAction
    const newAction = action && action.actionId !== prev?.pendingAction?.actionId ? action : null

    const fresh = next.results.filter((r) => !seen.has(r.n) && r.notify)
    for (const r of fresh) {
      if (newAction && r === next.results.at(-1)) continue
      notes.push(r.outcome === 'completed' ? resultNote(next, r) : failureNote(next, r))
    }
    if (newAction) notes.push(waitingNote(next, newAction))
  }
  return notes
}

/**
 * 提示队列：模型最后一次出声（音频或字幕）后静默够久才放出一条；一次一条，先进先出，紧急的排在前面。
 * send 成功才出队，发送失败的提示留着下次再发。
 */
export function createNoteQueue({
  send,
  now = () => Date.now(),
  quietMs = NOTE_QUIET_MS,
}: {
  send: (note: Note) => unknown
  now?: () => number
  quietMs?: number
}) {
  const notes: Note[] = []
  const seen = new Set()
  let readyAt = -Infinity
  const hold = (ms = quietMs) => {
    readyAt = now() + ms
  }

  return {
    /** 推迟放出：模型正在出声时不传，按静默时长算；在等用户说完或模型开口时传最多等多久，出声后重新算。 */
    hold,
    push(note: Note) {
      if (!note.text || (note.key && seen.has(note.key))) return false
      if (note.key) seen.add(note.key)
      if (note.urgent) {
        let i = 0
        while (i < notes.length && notes[i].urgent) i++
        notes.splice(i, 0, note)
      } else {
        notes.push(note)
      }
      return true
    },
    waiting: () => notes.length,
    /** 静默够久就发出队首一条，返回是否发出。 */
    async release() {
      if (notes.length === 0 || now() < readyAt) return false
      await send(notes[0])
      notes.shift()
      // 发出后模型要开口回答，给它留出时间，免得紧接着又发下一条
      hold(REPLY_WAIT_MS)
      return true
    },
  }
}
