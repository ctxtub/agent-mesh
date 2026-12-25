/** 任务失败后过一会儿再取一次：对端的失败判定是终态之后才写上的，只补这一项元数据。 */
import { S } from '@agent-mesh/kernel/a2a'

type Loose = Record<string, any>
const REFRESH_MS = 15_000

interface JudgementPorts {
  read(id: string): Loose | undefined
  save(id: string, record: Loose): void
  /** 向执行方取任务。 */
  task(record: Loose): Promise<Loose | null>
  /** 与同一条委派的其他观察串行。 */
  queue(id: string, work: () => Promise<unknown>): Promise<unknown>
  diagnose(error: unknown): void
}

export class JudgementRefresh {
  #p: JudgementPorts
  #timers = new Map<string, ReturnType<typeof setTimeout>>()
  #closed = false
  constructor(ports: JudgementPorts) {
    this.#p = ports
  }

  schedule(record: Loose) {
    const { id, remoteTaskId, remoteContextId, messageId } = record
    const timestamp = record.task?.status?.timestamp
    const needsJudgement = (r: Loose | undefined) =>
      r?.phase === 'settled' &&
      r.remoteTaskId === remoteTaskId &&
      r.messageId === messageId &&
      r.task?.status?.state === S.FAILED &&
      r.task.status.timestamp === timestamp &&
      !r.task.metadata?.failureJudgement
    if (this.#closed || !remoteTaskId || !needsJudgement(record) || this.#timers.has(id)) return
    const timer = setTimeout(() => {
      this.#timers.delete(id)
      void this.#p
        .queue(id, async () => {
          if (this.#closed) return
          const current = this.#p.read(id)
          if (!current || !needsJudgement(current)) return
          const task = await this.#p.task(current)
          if (
            this.#closed ||
            !task?.metadata?.failureJudgement ||
            task.status?.state !== S.FAILED ||
            task.status.timestamp !== timestamp ||
            task.id !== remoteTaskId ||
            (remoteContextId && task.contextId && task.contextId !== remoteContextId)
          )
            return
          const fresh = this.#p.read(id)
          if (!fresh || !needsJudgement(fresh)) return
          // 只补判定元数据，不产生新的终态回执、活动或事件。
          fresh.task.metadata = { ...fresh.task.metadata, failureJudgement: task.metadata.failureJudgement }
          this.#p.save(id, fresh)
        })
        .catch((e) => {
          if (!this.#closed) this.#p.diagnose(e)
        })
    }, REFRESH_MS)
    timer.unref?.()
    this.#timers.set(id, timer)
  }

  close() {
    this.#closed = true
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
  }
}
