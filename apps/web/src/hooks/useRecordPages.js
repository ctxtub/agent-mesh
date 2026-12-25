// 记录页的分页：页码和每页条数写在 hash 里；数据分批从各节点取，翻到已取数据的最后一页时接着取。
import { useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { clampPage, pageCount, readPager, slicePage, writePager } from '../lib/pager-model.js'

/** 切出当前页并给出 Pager 的属性；翻到已有数据的末页时调用 onEnd。topRef 放在列表上方，翻页后滚回那里。 */
export function useRecordPages(rows, [params, updateQuery], onEnd) {
  const topRef = useRef(null)
  const { page: wanted, size } = readPager(params)
  const page = clampPage(wanted, pageCount(rows.length, size))
  const go = (next, nextSize) => {
    updateQuery(writePager(params, { page: next, size: nextSize }))
    topRef.current?.scrollIntoView({ block: 'start' })
    if (next > 1 && next >= pageCount(rows.length, nextSize)) onEnd?.()
  }
  return {
    topRef,
    shown: slicePage(rows, page, size),
    pager: { total: rows.length, page, size, onPage: (next) => go(next, size), onSize: (nextSize) => go(1, nextSize) },
  }
}

/** 各节点首页之后接着取的页，键是节点。 */
export function useMorePages(section) {
  const [extra, setExtra] = useState({})
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  /** requests：还有数据的节点，和它取下一页的参数。 */
  const loadMore = async (requests) => {
    if (busy || !requests.length) return
    setBusy(true)
    setFailed(false)
    const results = await Promise.all(
      requests.map(async ({ node, params }) => {
        const answers = await api(section, params, node).catch(() => [])
        return { node, page: answers?.find((answer) => answer.ok)?.result }
      }),
    )
    setExtra((old) => {
      const next = { ...old }
      for (const { node, page } of results) if (page) next[node] = [...(next[node] ?? []), page]
      return next
    })
    setFailed(results.some(({ page }) => !page))
    setBusy(false)
  }
  return { extra, failed, loadMore }
}
