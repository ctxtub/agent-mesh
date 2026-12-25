// 内存快照与在途请求共用；短窗口吸收同一刷新节拍的迟到订阅者。
export const requestKey = (section, params = {}, mesh = 'all') =>
  JSON.stringify([section, mesh, Object.entries(params ?? {}).sort(([a], [b]) => a.localeCompare(b))])
export function createRequestCache({ now = Date.now, coalesceMs = 1000, max = 200 } = {}) {
  const entries = new Map()
  const entry = (key) => {
    const e = entries.get(key) ?? { data: undefined, pending: null, partial: undefined, listeners: new Set(), at: -Infinity, failures: 0, nodeFailures: {} }
    // 用过的挪到最后；超出上限时先丢最久没用、也没有人在等的
    entries.delete(key)
    entries.set(key, e)
    for (const [old, { pending, listeners }] of entries) {
      if (entries.size <= max) break
      if (old !== key && !pending && !listeners.size) entries.delete(old)
    }
    return e
  }
  const put = (key, data) => {
    const e = entry(key)
    e.data = data
    e.at = now()
    e.failures = 0
    for (const m of data) {
      const id = m.nodeId ?? m.alias
      e.nodeFailures[id] = m.ok ? 0 : (e.nodeFailures[id] ?? 0) + 1
    }
    return data
  }
  return {
    put,
    /** 放一份旧结果供页面先显示，不算取过，下一次请求照常发出。 */
    seed(key, data) {
      const e = entry(key)
      if (e.data === undefined || e.at === -Infinity) e.data = data
    },
    progress(key, partial) {
      const e = entry(key)
      e.partial = partial
      for (const listener of e.listeners) listener(partial)
    },
    subscribe(key, listener) {
      const e = entry(key)
      e.listeners.add(listener)
      if (e.pending && e.partial !== undefined) listener(e.partial)
      return () => e.listeners.delete(listener)
    },
    peek: (key) => entries.get(key)?.data,
    status: (key) => entries.get(key),
    invalidate: () => {
      for (const e of entries.values()) e.at = -Infinity
    },
    request(key, fetcher) {
      const e = entry(key)
      if (e.pending) return e.pending
      if (e.data !== undefined && now() - e.at < coalesceMs) return Promise.resolve(e.data)
      e.partial = undefined
      e.pending = Promise.resolve()
        .then(fetcher)
        .then(
          (data) => {
            return put(key, data)
          },
          (error) => {
            e.failures++
            throw error
          },
        )
        .finally(() => {
          e.pending = null
          e.partial = undefined
        })
      return e.pending
    },
  }
}
export const requestCache = createRequestCache()
