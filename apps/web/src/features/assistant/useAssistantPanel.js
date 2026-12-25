// 助理面板的数据 Hook：
// 打开时先显示上次的内容，再取一次；页面可见时每 30 秒刷新一次，离开页面停止；保存之后用 refresh 立即更新。
// 面板外壳用同一 Hook 按 30 秒节拍刷新收件箱第 1 页，供角标与概览使用（active=false 时不请求）。
// current 为假表示显示的还是上次的内容，这时不能写“找不到某一条”，它可能刚建好。
import { useCallback, useEffect, useRef, useState } from 'react'
import { keepResult, savedResult } from '../../lib/local-results.js'
import { fetchAssistantPanel, isAssistantUnavailable } from './assistant-api.js'
import { PANEL_POLL_MS } from './assistant-panels-model.js'

const EMPTY = { raw: null, data: null, loading: true, current: false, error: '', unavailable: false }
const ready = (current) => ({ loading: false, current, error: '', unavailable: false })
const asIs = (raw) => raw

export function useAssistantPanel(panel, { page = 1, level = '', normalize = asIs, active = true } = {}) {
  const key = `assistant.panel:${panel}:${page}:${level}`
  const latest = useRef(null)
  latest.current = { key, normalize }
  const flights = useRef(new Map())
  // raw 是接口给的原样内容；没变时沿用整理好的 data，页面不必重算
  const show = useCallback((raw, current) => setState((s) => ({ raw, data: s.raw === raw ? s.data : latest.current.normalize(raw), ...ready(current) })), [])
  const [state, setState] = useState(() => {
    const raw = savedResult(key)
    return raw ? { raw, data: normalize(raw), ...ready(false) } : EMPTY
  })

  const load = useCallback(() => {
    const running = flights.current.get(key)
    if (running) return running
    const request = async () => {
      try {
        const raw = await fetchAssistantPanel(panel, { ...(page > 1 ? { page } : {}), ...(level ? { level } : {}) })
        if (savedResult(key) !== raw) keepResult(key, raw)
        if (latest.current.key === key) show(raw, true)
      } catch (err) {
        if (latest.current.key !== key) return
        if (isAssistantUnavailable(err)) setState({ ...EMPTY, loading: false, unavailable: true })
        else setState((s) => ({ ...s, loading: false, current: true, error: err?.message ?? String(err) }))
      } finally {
        flights.current.delete(key)
      }
    }
    const flight = request()
    flights.current.set(key, flight)
    return flight
  }, [key, panel, page, level, show])

  useEffect(() => {
    if (!active) return undefined
    let alive = true
    let timer = null
    // 换到看过的页：先显示上次的内容
    const last = savedResult(key)
    if (last) show(last, false)
    void load()
    const schedule = () => {
      timer = setTimeout(async () => {
        if (!alive) return
        if (document.visibilityState === 'visible') await load()
        if (alive) schedule()
      }, PANEL_POLL_MS)
    }
    schedule()
    const onVisible = () => {
      if (!alive || document.visibilityState !== 'visible') return
      setState((s) => ({ ...s, current: false }))
      void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [key, load, show, active])

  // 写操作之后取一次最新数据：正在取的那次可能早于写入，等它结束再取。
  const refresh = useCallback(async () => {
    await flights.current.get(key)
    await load()
  }, [key, load])

  return { ...state, refresh }
}
