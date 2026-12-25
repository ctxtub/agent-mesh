/**
 * 控制台看的远程执行记录：审计日志最近的一段，加上在线会话，放在任务库里随变更同步给主节点。
 * 审计日志有守护和登录入口两个写者，统一从文件里接着上次的位置读。完整记录仍以审计日志为准。
 */
import type { Store } from '@agent-mesh/store'
import type { AuditPosition, ShellAuditLog } from './io/files.ts'

type Loose = Record<string, any>
/** 记到第几条，和它在审计日志里的位置。 */
type Cursor = AuditPosition & { n: number }

/** 保留最近这么多条。编号对它取余作键，写满后覆盖最旧的，不产生删除记录。 */
export const RECORDS_KEEP = 1000

/** 最近 limit 条审计（旧到新）和在线会话，数据可以来自本机，也可以来自另一个节点的副本。 */
export function readRecords(store: Store, limit: number): { sessions: Loose[]; audit: Loose[] } {
  const { items } = store.kvPage('shell-records', 'n', { limit, offset: 0 })
  return {
    sessions: (store.get('shell-live', 'current') as { sessions: Loose[] } | undefined)?.sessions ?? [],
    audit: (items as Loose[]).map(({ event }) => event).reverse(),
  }
}

export class ShellRecords {
  readonly #store: Store
  readonly #log: Pick<ShellAuditLog, 'since'>
  readonly #sessions: () => Loose[]
  #last: Cursor | undefined

  constructor(store: Store, log: Pick<ShellAuditLog, 'since'>, sessions: () => Loose[]) {
    this.#store = store
    this.#log = log
    this.#sessions = sessions
    this.#last = store.kvPage('shell-records', 'n', { limit: 1, offset: 0 }).items[0] as Cursor | undefined
  }

  /** 把新写入的审计和当前的在线会话记进任务库，没有变化就不写。 */
  sync(): void {
    const added = this.#log.since(this.#last, RECORDS_KEEP)
    const sessions = this.#sessions()
    const live = this.#store.get('shell-live', 'current') as { sessions: Loose[] } | undefined
    const moved = JSON.stringify(live?.sessions ?? []) !== JSON.stringify(sessions)
    if (!added.length && !moved) return
    let last = this.#last
    this.#store.maintain(() => {
      for (const { day, end, event } of added) {
        last = { n: (last?.n ?? 0) + 1, day, end }
        this.#store.put('shell-records', String(last.n % RECORDS_KEEP), { ...last, event })
      }
      if (moved) this.#store.put('shell-live', 'current', { sessions })
    })
    this.#last = last
  }
}
