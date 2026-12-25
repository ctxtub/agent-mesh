// 公共数据 Hook。
// useMeshes —— 列表页数据请求（挂载与依赖变化时请求），返回值见 lib/mesh-query.js
// useAutoRefresh —— 订阅共享 30s 节拍（始终开启，列表页用它重取数据；详情页不调用即不刷）
// useMeshList —— mesh 下拉数据（共用每 30s 刷新节拍）
import { useEffect, useRef, useState } from 'react'
import { foregroundTracker } from '../lib/loading-bus.js'
import { openQuery, runQuery } from '../lib/mesh-query.js'
import { requestCache, requestKey } from '../lib/request-cache.js'

// options.progressive=false：缓存完整数据保持到新的完整结果返回（合并视图防闪）
export function useMeshes(section, params = {}, mesh = 'all', refreshTick = 0, { progressive = true } = {}) {
  const [state, setState] = useState(() => openQuery(section, params, mesh))
  const paramsKey = JSON.stringify(params ?? {})
  const tracker = useRef(null)
  tracker.current ??= foregroundTracker()
  useEffect(() => () => tracker.current.dispose(), [])
  // key 变化为前台查询；refreshTick（节拍与回前台）只静默刷新。
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshTick 显式触发后台刷新
  useEffect(() => {
    const query = JSON.parse(paramsKey)
    const opening = openQuery(section, query, mesh)
    const { fresh, done } = tracker.current.enter(requestKey(section, query, mesh), { quiet: opening.settled })
    // 换了查询就从头开始，不把上一个视图范围的数据挂在新范围下
    if (fresh) setState(opening)
    const run = runQuery(section, query, mesh, { progressive, update: setState })
    void run.done.then(done)
    return run.stop
  }, [section, paramsKey, mesh, refreshTick])
  return state
}

// 单一节拍：外壳与页面同时刷新（始终开启，无暂停开关）；回前台立即重查。
export const REFRESH_MS = 30000
const refreshListeners = new Set()
let refreshTimer
let resumedAt = 0
const tick = () => {
  for (const l of refreshListeners) l.run()
}
const startTimer = () => {
  clearInterval(refreshTimer)
  refreshTimer = setInterval(tick, REFRESH_MS)
}
const resume = () => {
  if (document.visibilityState !== 'visible') return
  resumedAt = Date.now()
  requestCache.invalidate()
  startTimer()
  for (const listener of refreshListeners) listener.resume()
}
export function useAutoRefresh(cb) {
  const cbRef = useRef(cb)
  cbRef.current = cb
  useEffect(() => {
    const listener = { run: () => cbRef.current(), resume: () => cbRef.current() }
    refreshListeners.add(listener)
    if (refreshListeners.size === 1) {
      document.addEventListener('visibilitychange', resume)
      startTimer()
    }
    return () => {
      refreshListeners.delete(listener)
      if (!refreshListeners.size) {
        clearInterval(refreshTimer)
        document.removeEventListener('visibilitychange', resume)
      }
    }
  }, [])
}

export function useMeshList(refreshTick = 0) {
  const [tick, setTick] = useState(0)
  // 发现轮询复用统一的 30 秒节拍。
  useAutoRefresh(() => setTick((t) => t + 1))
  const state = useMeshes('info', {}, 'all', `${tick}/${refreshTick}`)
  const status = requestCache.status(requestKey('info', {}, 'all'))
  return { list: state.meshes, ready: state.meshes.length > 0, failures: status?.failures ?? 0, nodeFailures: status?.nodeFailures ?? {}, resumedAt }
}
