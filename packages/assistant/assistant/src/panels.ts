/** 控制台助理页的侧栏面板：收件箱、待办、便签、巡查和设置的只读视图。 */

import type { BrainStatus } from '@agent-mesh/brain'
import { MeshError } from '@agent-mesh/kernel/errors'
import { formatLocal, nextSlotAfter } from './clock.ts'
import { type Note, noteClosedAt, type Todo } from './memo.ts'
import type { Assistant } from './service.ts'
import type { Origin } from './work.ts'

const TOOL_ORIGINS: readonly Origin[] = ['user', 'backflow', 'patrol', 'schedule']
export const PANEL_PAGE_SIZE = 20
export const DECISION_SHOW = '根据用户意图展示待决策卡。明确是哪项时填其 code，否则留空列出全部。仅展示，由用户下一条消息作答。'
function paginate<T>(list: T[], page: number) {
  return { items: list.slice((page - 1) * PANEL_PAGE_SIZE, page * PANEL_PAGE_SIZE), page, pages: Math.ceil(list.length / PANEL_PAGE_SIZE), total: list.length }
}
function toolGroup(name: string) {
  if (name.startsWith('work_') || name === 'agents_list') return '派发任务'
  if (name.startsWith('decision_')) return '等你决定'
  if (name.startsWith('todo_')) return '待办事项'
  if (name.startsWith('note_')) return '记事便签'
  if (name.startsWith('inbox_')) return '收件箱'
  if (name.startsWith('schedule_')) return '定时任务'
  if (name.startsWith('mcp__hindsight__')) return '长期记忆'
  return '其他'
}

export function inboxPanel({ ledger, p }: Assistant, id: string | undefined, page: number) {
  const entries = ledger.notices.entries()
  const summary = (n: (typeof entries)[number]) => ({
    id: n.id,
    source: p.sourceName(n.source),
    title: n.title,
    urgency: n.urgency,
    created: n.created,
    seen: Boolean(n.seenAt),
    ...(n.seenAt ? { seenAt: n.seenAt } : {}),
  })
  if (id !== undefined) {
    const entry = entries.find((n) => n.id === id)
    if (!entry) throw new MeshError(-32602, '找不到该收件箱条目')
    return {
      item: {
        ...summary(entry),
        text: entry.text,
        format: entry.format,
        ...(entry.seenIn ? { seenIn: entry.seenIn } : {}),
      },
    }
  }
  const sorted = [...entries].sort((a, b) => Number(Boolean(a.seenAt)) - Number(Boolean(b.seenAt)) || Date.parse(b.created) - Date.parse(a.created))
  return { ...paginate(sorted.map(summary), page), unread: entries.filter((n) => !n.seenAt).length }
}
export function todosPanel({ memo }: Assistant, page: number) {
  const { todos } = memo.read()
  const toItem = (t: Todo, closed: boolean) => ({
    id: t.id,
    title: t.title,
    urgency: t.urgency,
    ...(t.detail ? { detail: t.detail } : {}),
    ...(t.dueAt ? { dueAt: t.dueAt } : {}),
    remindAt: t.remindAt,
    remindCount: t.remindCount,
    ...(t.lastRemindedAt ? { lastRemindedAt: t.lastRemindedAt } : {}),
    ...(t.workId ? { workId: t.workId } : {}),
    createdAt: t.createdAt,
    ...(closed
      ? {
          status: t.status,
          ...(t.closedAt ? { closedAt: t.closedAt } : {}),
          ...(t.closeNote ? { closeNote: t.closeNote } : {}),
        }
      : {}),
  })
  const open = todos
    .filter((t) => t.status === 'open')
    .sort((a, b) => Date.parse(a.remindAt) - Date.parse(b.remindAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((t) => toItem(t, false))
  const closed = todos
    .filter((t) => t.status !== 'open')
    .sort((a, b) => Date.parse(b.closedAt ?? b.updatedAt) - Date.parse(a.closedAt ?? a.updatedAt))
    .map((t) => toItem(t, true))
  return { open, closed: paginate(closed, page) }
}
export function notesPanel({ memo, p }: Assistant, page: number) {
  const now = p.now()
  const { notes } = memo.read()
  const toItem = (n: Note) => ({
    id: n.id,
    title: n.title,
    ...(n.detail ? { detail: n.detail } : {}),
    ...(n.expiresAt ? { expiresAt: n.expiresAt } : {}),
    ...(n.status ? { status: n.status } : {}),
    ...(n.removedAt ? { removedAt: n.removedAt } : {}),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
  })
  const active: Note[] = []
  const ended: { note: Note; closedAt: number }[] = []
  for (const n of notes) {
    const closedAt = noteClosedAt(n, now)
    if (closedAt === null) active.push(n)
    else ended.push({ note: n, closedAt })
  }
  active.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  ended.sort((a, b) => b.closedAt - a.closedAt)
  return {
    active: active.map(toItem),
    ended: paginate(
      ended.map((e) => toItem(e.note)),
      page,
    ),
  }
}
export function patrolPanel({ p, patrol }: Assistant) {
  const now = p.now()
  const { enabled, times, quietHours, timeZone } = p.config.patrol
  const next = enabled ? formatLocal(nextSlotAfter(now, times, timeZone), timeZone).slice(11) : null
  const runs = patrol.state()?.runs ?? []
  const lastRun = [...runs].reverse().find((r) => r.items > 0 && (r.quiet || typeof r.said === 'string'))
  const last = lastRun
    ? lastRun.quiet
      ? { at: lastRun.at, quiet: true as const, reason: lastRun.reason ?? '' }
      : { at: lastRun.at, said: lastRun.said ?? '' }
    : null
  const cutoff = now - 24 * 3600000
  const recent = runs
    .filter((r) => Date.parse(r.at) >= cutoff)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((r) => ({
      at: r.at,
      trigger: r.trigger,
      items: r.items,
      text:
        r.items === 0
          ? '无事'
          : r.ended === 'dropped'
            ? '已由系统直接通知'
            : r.quiet
              ? `静默：${r.reason ?? ''}`
              : typeof r.said === 'string' && !r.ended
                ? r.said
                : '未完成',
    }))
  return { enabled, times: [...times], quietHours, timeZone, next, last, recent }
}
export async function settingsPanel(assistant: Assistant) {
  const { p, ledger } = assistant
  const declaration = (kind: string) => p.declarations?.find((d) => d.id === kind)
  const [personaSetting, rulesSetting] = await Promise.all([assistant.settings('persona'), assistant.settings('rules')])
  const toolMap = new Map<string, { group: string; name: string; description: string; origins: Origin[] }>()
  for (const origin of TOOL_ORIGINS) {
    for (const [name, tool] of ledger.tools(origin === 'user', () => {}, origin, undefined, undefined, { input: '', ids: [] })) {
      const existing = toolMap.get(name)
      if (existing) existing.origins.push(origin)
      else toolMap.set(name, { group: toolGroup(name), name, description: tool.schema.function.description, origins: [origin] })
    }
  }
  // 只在特定场合挂上的工具：有待决策卡、来自该渠道的对话。
  const extra = (group: string, name: string, description: string) => toolMap.set(name, { group, name, description, origins: ['user'] })
  extra('等你决定', 'decision_show', DECISION_SHOW)
  for (const { id, name, fileTool } of p.declarations ?? []) {
    if (!fileTool || !p.channels?.get(id)) continue
    extra(name, fileTool.name, fileTool.description)
    if (id === p.direct?.kind) toolMap.get(fileTool.name)!.origins = [...TOOL_ORIGINS]
  }
  const { patrol, memory, executor, maxRunning, stallMinutes } = p.config
  const rawBrain = p.brain.status()
  const history = assistant.history()
  const compactedAt = rawBrain.compactedAt ?? history.compactedAt
  const brain: BrainStatus = {
    engine: rawBrain.engine,
    ...(rawBrain.reportedTokens !== undefined ? { reportedTokens: rawBrain.reportedTokens } : {}),
    ...(rawBrain.rotations ? { rotations: rawBrain.rotations, rotatedAt: rawBrain.rotatedAt } : {}),
    ...(rawBrain.compactError ? { compactError: rawBrain.compactError } : {}),
    ...(history.lastSuccessAt ? { lastSuccessAt: history.lastSuccessAt } : {}),
    ...(history.lastFailureAt ? { lastFailureAt: history.lastFailureAt } : {}),
    ...(history.failures !== undefined ? { failures: history.failures } : {}),
    state: rawBrain.state,
    ...(rawBrain.version !== undefined ? { version: rawBrain.version } : {}),
    ...(rawBrain.model !== undefined ? { model: rawBrain.model } : {}),
    ...(rawBrain.reason !== undefined ? { reason: rawBrain.reason } : {}),
    ...(rawBrain.contextTokens !== undefined ? { contextTokens: rawBrain.contextTokens } : {}),
    ...(compactedAt !== undefined ? { compactedAt } : {}),
  }
  return {
    persona: personaSetting.text,
    personaCustom: personaSetting.custom,
    rules: rulesSetting.text,
    rulesCustom: rulesSetting.custom,
    executionRules: ledger.dispatcher.instructions(),
    brain,
    tools: [...toolMap.values()],
    patrol: { enabled: patrol.enabled, times: [...patrol.times], quietHours: patrol.quietHours, timeZone: patrol.timeZone },
    memory: { enabled: memory.enabled, recallBudget: memory.recallBudget, mcp: memory.mcp },
    executor,
    maxRunning,
    stallMinutes,
    channels: (p.channels?.statuses() ?? []).map(({ kind, enabled, state, lastInboundAt, lastError }) => ({
      kind,
      ...(declaration(kind) ? { name: declaration(kind)!.name } : {}),
      enabled,
      state,
      ...(lastInboundAt === undefined ? {} : { lastInboundAt }),
      ...(lastError === undefined ? {} : { lastError }),
    })),
  }
}
