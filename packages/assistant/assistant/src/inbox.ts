import type { Notice } from '@agent-mesh/notify'
import { Type } from '@sinclair/typebox'
import { formatLocalShort } from './clock.ts'
import type { Ports } from './ports.ts'
import { toolTable } from './tool-table.ts'

export type Failure = { tool: string; reason: string }
type Mark = { seenAt?: string; seenIn?: string; retry?: { count: number; failures: Failure[] } }
type Entry = Notice & Mark
export class AssistantInbox {
  constructor(private p: Ports) {}
  /** 巡查启用之后收到的条目，新到旧。 */
  entries(): Entry[] {
    const since = (this.p.store.get('assistant-patrol', 'state') as { inboxSince: string } | undefined)?.inboxSince
    return since ? this.#all().filter((n) => Date.parse(n.created) >= Date.parse(since)) : []
  }
  #all(): Entry[] {
    return this.p.notices
      .records()
      .filter((n) => n.channels.inbox && n.channels.inbox !== 'not_requested')
      .map((n) => this.marked(n))
      .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))
  }
  marked(notice: Notice): Entry {
    return { ...notice, ...(this.p.store.get('assistant-inbox', notice.id) as Mark | undefined) }
  }
  finish(ids: string[], at: string, runId: string, failures: Failure[]) {
    for (const id of new Set(ids)) {
      const mark = this.p.store.get('assistant-inbox', id) as Mark | undefined
      if (mark?.seenAt || !this.p.notices.get(id)) continue
      const count = mark?.retry?.count ?? 0
      this.p.store.put('assistant-inbox', id, failures.length && count < 2 ? { retry: { count: count + 1, failures } } : { seenAt: at, seenIn: runId })
    }
  }
  prune() {
    for (const { key } of this.p.store.all('assistant-inbox') as { key: string }[]) if (!this.p.notices.get(key)) this.p.store.del('assistant-inbox', key)
  }
  tools() {
    const { tools, add } = toolTable()
    const describe = (i: Notice) =>
      `${this.p.sourceName(i.source)} · ${i.urgency === 'urgent' ? '紧急 · ' : ''}${i.title} · ${formatLocalShort(Date.parse(i.created), this.p.config.patrol.timeZone)} · ${i.id.slice(0, 12)}`
    add(
      'inbox_list',
      '查看收件箱，默认列未过目的条目；all 为 true 时列最近七天全部条目。',
      { all: Type.Optional(Type.Boolean({ description: '是否查看最近七天全部条目。' })) },
      ({ all }) => {
        const items = this.entries().filter((i) => (all ? Date.parse(i.created) >= this.p.now() - 7 * 86400000 : !i.seenAt))
        return items.length ? items.map(describe).join('\n') : '收件箱是空的'
      },
    )
    add(
      'inbox_read',
      '按编号查看收件箱条目的完整正文与元信息，不改变过目状态。',
      { id: Type.String({ minLength: 1, description: '收件箱编号（可用唯一前缀）。' }) },
      ({ id }) => {
        const matches = this.#all().filter((i) => i.id.startsWith(id))
        if (matches.length > 1) return '编号前缀不唯一，请提供更长的编号'
        const item = matches[0]
        if (!item) return '找不到该收件箱条目'
        return `${describe(item)}\n收到时间：${item.created}\n状态：${item.seenAt ? 'seen' : 'new'}${item.seenAt ? `\n过目时间：${item.seenAt}` : ''}${item.seenIn ? `\n过目轮次：${item.seenIn}` : ''}\n\n${item.text}${item.files ? `\n\n文件：\n${item.files.join('\n')}` : ''}`
      },
    )
    return tools
  }
}
