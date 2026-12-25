// 已结束任务的独立查询：按结果在服务端筛选并分页，不影响对话页那份视图。
// version 变化（主视图里的已结束数量变了）时立即重取，其余时间每 30 秒刷新。
// recent 为真时不分页，取回近 24 小时失败的全部。
// current 为真表示这次打开后取过一遍。
import { useEffect, useState } from 'react'
import { keepResult, savedResult } from '../../lib/local-results.js'
import { fetchAssistantView } from './assistant-api.js'
import { allRecentFailures, normalizeAssistantView } from './assistant-model.js'
import { PANEL_POLL_MS } from './assistant-panels-model.js'

export function useAssistantDone({ outcome, page = 1, recent = false, version = '', active = true }) {
  const key = recent ? 'assistant.done:failed:recent' : `assistant.done:${outcome}:${page}`
  const [state, setState] = useState(() => ({ data: savedResult(key) ?? null, key: savedResult(key) ? key : '', current: false, error: '' }))
  // biome-ignore lint/correctness/useExhaustiveDependencies: version 只用来触发重取
  useEffect(() => {
    if (!active) return undefined
    let alive = true
    let timer
    const last = savedResult(key)
    if (last) setState((prev) => ({ ...prev, data: last, key, error: '' }))
    const load = async (first = false) => {
      if (first || document.visibilityState === 'visible') {
        try {
          const fetchPage = async (n) =>
            normalizeAssistantView(await fetchAssistantView({ outcome: recent ? 'failed' : outcome, ...(n > 1 ? { page: n } : {}) })).board.done
          const data = recent ? await allRecentFailures(fetchPage) : await fetchPage(page)
          keepResult(key, data)
          if (alive) setState({ data, key, current: true, error: '' })
        } catch (err) {
          if (alive) setState((prev) => ({ ...prev, current: true, error: err?.message ?? String(err) }))
        }
      }
      if (alive) timer = setTimeout(() => void load(), PANEL_POLL_MS)
    }
    void load(true)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [active, outcome, page, recent, key, version])
  // 换到没看过的分类或页时，新结果到达前沿用旧数据，由页面按 pending 变淡
  return { data: state.data, pending: state.key !== key, current: state.current, error: state.error }
}
