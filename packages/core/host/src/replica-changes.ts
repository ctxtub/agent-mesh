/** mesh.replica.changes：从节点把 changes 表里的变更按序交给主节点，可长轮询等待。 */

import { integer, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { pageByBytes } from './paging.ts'

type Loose = Record<string, any>

export async function replicaChanges(store: Store, params: Loose, signal: AbortSignal): Promise<Loose> {
  const after = integer(params.after, 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = integer(params.limit, 500, 1, 500)
  const waitMs = integer(params.waitMs, 0, 0, 25000)
  const requested = params.epoch === undefined ? undefined : str(params.epoch, 'epoch', 256)
  const epoch = store.get('system', 'replica-epoch') as string
  // 批次标识变了（例如从备份恢复）：对方清空副本重新同步。
  if (requested !== undefined && requested !== epoch) return { epoch, reset: true, seq: 0, changes: [], more: true }
  if (waitMs > 0 && store.changeSeq() <= after) await waitForChange(store, after, waitMs, signal)
  const page = pageByBytes(store.changesAfter(after, limit))
  const seq = store.changeSeq()
  return { epoch, seq, changes: page.items, more: page.truncated || (page.items.at(-1)?.seq ?? after) < seq }
}

function waitForChange(store: Store, after: number, waitMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => signal.reason ?? new Error('This operation was aborted')
    if (signal.aborted) return reject(aborted())
    const check = () => {
      if (store.changeSeq() > after) finish()
    }
    const onAbort = () => finish(aborted())
    const unsubscribe = store.onChange(check)
    const deadline = setTimeout(() => finish(), waitMs)
    const fallback = setInterval(check, 1000)
    function finish(error?: unknown) {
      clearTimeout(deadline)
      clearInterval(fallback)
      unsubscribe()
      signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
