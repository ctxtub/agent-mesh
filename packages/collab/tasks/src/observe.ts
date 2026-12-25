/** 观察段 transcript：按游标向后读一个任务的转录。 */
import { budgetMark, pageByBytes } from '@agent-mesh/host/paging'
import { ensure, integer, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { Engine } from './engine.ts'

type Loose = Record<string, any>

export function observeTranscript(engine: Engine, store: Store, nodeId: string, p: Loose): Loose {
  const id = str(p.taskId, 'taskId', 256)
  // 任务存在但还没有转录时返回空页，不算找不到。
  ensure(store.task(id), 'Task not found', -32001)
  const page = engine.transcriptForward(id, integer(p.after, 0, 0, Number.MAX_SAFE_INTEGER), integer(p.limit, 500, 1, 500))
  const { items: events, truncated } = pageByBytes(page.events)
  return { nodeId, events, scannedTo: truncated ? events.at(-1)!.seq : page.scannedTo, ...(truncated ? { truncated: budgetMark(events.length) } : {}) }
}
