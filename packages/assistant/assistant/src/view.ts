/** 控制台助理页的读取入口：对话、台账和决策卡；带 panel 时转给对应面板。 */
import { ASSISTANT_LOG_LEVELS, ASSISTANT_OUTCOMES, ASSISTANT_PANELS, ASSISTANT_RECORD_PANELS } from '@agent-mesh/contracts/assistant-commands'
import { ensure, integer, MeshError } from '@agent-mesh/kernel/errors'
import { RETENTION_MS } from '@agent-mesh/store/retention'
import { hidePaths, sentFiles, shownInput, turnFiles } from './attachments.ts'
import { publicFiles } from './io/files.ts'
import type { LogLevel } from './logs.ts'
import { inboxPanel, notesPanel, PANEL_PAGE_SIZE, patrolPanel, settingsPanel, todosPanel } from './panels.ts'
import { PROCESS_BUCKET, type ProcessRecord } from './process.ts'
import type { Assistant } from './service.ts'
import { type LiveTurn, publicTurn } from './turns.ts'
import type { EndedState } from './work.ts'

const TURN_PAGE_SIZE = 50
export interface ViewArgs {
  page?: number
  outcome?: string
  level?: string
  before?: string
  since?: number
  panel?: string
  id?: string
}
const includes = (list: readonly string[], value: string | undefined) => value !== undefined && list.includes(value)

function check({ outcome, level, panel, id }: ViewArgs) {
  ensure(outcome === undefined || includes(ASSISTANT_OUTCOMES, outcome), '无效的任务分类')
  ensure(panel === undefined || includes(ASSISTANT_PANELS, panel) || includes(ASSISTANT_RECORD_PANELS, panel), '无效的面板名称')
  ensure(level === undefined || (panel === 'logs' && includes(ASSISTANT_LOG_LEVELS, level)), '无效的日志等级')
  if (id === undefined) return
  ensure(includes(ASSISTANT_RECORD_PANELS, panel), 'id 仅适用于收件箱和处理过程')
  ensure(typeof id === 'string' && id.trim().length > 0 && id.length <= 128, '无效的条目编号')
}

/** 在途轮次读内存，结束的读保存下来的记录；过期后没有步骤。 */
function processOf(assistant: Assistant, id?: string): { id: string; events: ProcessRecord['events']; truncated?: true } {
  if (!id) throw new MeshError(-32602, '缺少轮次编号')
  const live = assistant.live.find((turn) => turn.id === id)
  const record = live?.process?.view(live.at) ?? (assistant.p.store.get(PROCESS_BUCKET, id) as ProcessRecord | undefined)
  return { id, events: record?.events ?? [], ...(record?.truncated ? { truncated: true } : {}) }
}

export function assistantView(assistant: Assistant, args: ViewArgs = {}) {
  check(args)
  const page = integer(args.page, 1, 1, 1000000)
  if (args.panel === 'inbox') return inboxPanel(assistant, args.id, page)
  if (args.panel === 'process') return processOf(assistant, args.id)
  if (args.panel === 'todos') return todosPanel(assistant, page)
  if (args.panel === 'notes') return notesPanel(assistant, page)
  if (args.panel === 'patrol') return patrolPanel(assistant)
  if (args.panel === 'settings') return settingsPanel(assistant)
  if (args.panel === 'logs') {
    return assistant.p.logs?.page(page, PANEL_PAGE_SIZE, args.level as LogLevel | undefined) ?? { items: [], page, pages: 0, total: 0 }
  }
  const { model, engine } = assistant.p.brain.status()
  return {
    brainLabel: model || engine,
    conversation: conversation(assistant, args),
    board: assistant.ledger.board(page, args.outcome as EndedState | undefined),
    actions: assistant.ledger.actions(),
  }
}

/** 按轮次和附件编号找到一个附件。 */
export function findFile(assistant: Assistant, turnId: string, fileId: string) {
  const turn = assistant.live.find((t) => t.id === turnId) ?? assistant.history().turns.find((t) => t.id === turnId)
  const file = turn && [...turnFiles(turn), ...sentFiles(turn)].find((f) => f.id === fileId)
  if (!file) throw new MeshError(-32001, '没有这个附件')
  return file
}

/** before 往前翻页，since 只取之后的增量；都不带时附上在途轮次。 */
function conversation(assistant: Assistant, { before, since: from }: ViewArgs) {
  const { turns } = assistant.history()
  const end = before === undefined ? turns.length : turns.findIndex((t) => t.id === before)
  ensure(end >= 0, '无效的会话游标')
  const since = integer(from, 0, 0, Number.MAX_SAFE_INTEGER)
  const start = Math.max(0, end - TURN_PAGE_SIZE)
  const expired = assistant.p.now() - RETENTION_MS
  const activeTurn = ({ id, input, files, at, channel, state, partial, process }: LiveTurn) => ({
    id,
    input: shownInput({ input, files, channel }),
    at,
    state,
    ...assistant.originOf(channel),
    ...(files?.length ? { files: publicFiles(files) } : {}),
    ...(partial && state === 'running' ? { partial: hidePaths(partial) } : {}),
    ...(process?.steps ? { steps: process.steps } : {}),
  })
  return {
    busy: assistant.queue.busy,
    turns: turns
      .slice(start, end)
      .filter((t) => from === undefined || t.at > since)
      .map((turn) => publicTurn(turn.at < expired ? { ...turn, steps: undefined } : turn, assistant.originOf(turn.channel), publicFiles)),
    nextBefore: start ? turns[start].id : null,
    ...(before === undefined && from === undefined
      ? {
          active: assistant.live.map(activeTurn),
          ...(assistant.backgroundTitle ? { background: assistant.backgroundTitle } : {}),
        }
      : {}),
  }
}
