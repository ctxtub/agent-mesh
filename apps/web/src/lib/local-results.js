// 最近一次的查询结果：再次打开时先显示它，再取新的。
// 列表类的存在这台浏览器里（IndexedDB），关掉页面后仍在；只认同一个产品版本存下的，超过一周的不用，登录过期时全部删掉。
// 存储不可用时照常取数，只是重新打开页面后没有上次的内容。
const VERSION = typeof __MESH_PRODUCT_VERSION__ === 'string' ? __MESH_PRODUCT_VERSION__ : ''
const MAX_AGE_MS = 7 * 24 * 3600_000
/** 写入合并的间隔；页面转到后台时立即写。 */
const FLUSH_MS = 120_000
/** 内存里最多留这么多份。 */
const MAX_RESULTS = 200
const TABLE = 'results'

/** IndexedDB 里的一张键值表。 */
function browserTable() {
  if (typeof indexedDB === 'undefined') return null
  const opened = new Promise((resolve, reject) => {
    const request = indexedDB.open('agent-mesh-console', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(TABLE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const run = async (mode, work) => {
    const db = await opened
    return new Promise((resolve, reject) => {
      const tx = db.transaction(TABLE, mode)
      const value = work(tx.objectStore(TABLE))
      // 写入直接提交，不等每一条回话：页面正要关掉时也写得进去
      if (mode === 'readwrite') tx.commit()
      tx.oncomplete = () => resolve(value)
      tx.onabort = () => reject(tx.error)
    })
  }
  return {
    async read() {
      const { keys, values } = await run('readonly', (table) => ({ keys: table.getAllKeys(), values: table.getAll() }))
      return keys.result.map((key, i) => [key, values.result[i]])
    },
    write: (rows) =>
      run('readwrite', (table) => {
        for (const [key, value] of rows) table.put(value, key)
      }),
    clear: () => run('readwrite', (table) => void table.clear()),
  }
}

export function createLocalResults({ table = browserTable(), now = Date.now, version = VERSION } = {}) {
  const results = new Map()
  const unsaved = new Map()
  let timer = null
  const flush = async () => {
    clearTimeout(timer)
    timer = null
    if (!table || !unsaved.size) return
    const rows = [...unsaved]
    unsaved.clear()
    await table.write(rows).catch(() => {})
  }
  return {
    /** 读出上次存下的结果；版本或时间不合格的整批丢掉。 */
    async load() {
      const rows = (await table?.read().catch(() => [])) ?? []
      const usable = rows.filter(([, row]) => row?.version === version && now() - row.at < MAX_AGE_MS)
      if (usable.length < rows.length) await table.clear().catch(() => {})
      for (const [key, { value }] of usable) if (!results.has(key)) results.set(key, value)
      return results
    },
    get: (key) => results.get(key),
    /** lasting 为假的只留到页面关闭，例如单条正文。 */
    keep(key, value, { lasting = true } = {}) {
      results.delete(key)
      results.set(key, value)
      if (results.size > MAX_RESULTS) results.delete(results.keys().next().value)
      if (!lasting) return
      unsaved.set(key, { version, at: now(), value })
      timer ??= table && setTimeout(flush, FLUSH_MS)
    },
    flush,
    async forget() {
      results.clear()
      unsaved.clear()
      await table?.clear().catch(() => {})
    },
  }
}

const local = createLocalResults()
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void local.flush()
  })
export const { load: loadResults, get: savedResult, keep: keepResult, forget: forgetResults } = local
