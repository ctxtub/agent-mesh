// 助理共享状态 Hook：探测助理入口是否启用，维护导航待决策角标，
// 并在助理页面活跃时轮询 assistant.view：自己的话在处理时 0.8 秒，只有后台轮次时 2 秒，空闲 10 秒。
// 开启任一提醒方式时页面不可见也继续轮询，并将每次新 view 交给提醒层比对。
// 打开时先显示这台浏览器上次存下的视图，再取新的；存下的视图不交给提醒层，免得为旧消息再提醒一次。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { keepResult, savedResult } from '../../lib/local-results.js'
import { fetchAssistantView, isAssistantUnavailable } from './assistant-api.js'
import { assistantSummaryCounts, normalizeAssistantView, pollIntervalMs } from './assistant-model.js'
import { getNotifySnapshot, observeAssistantView, startAssistantNotify, subscribeNotify } from './assistant-notify.js'
import { hasAnyNotifyChannel } from './assistant-notify-model.js'

const VIEW_KEY = 'assistant.view'

export function useAssistant({ activePage = false, onChatPage = false, sending = false } = {}) {
  // available：null = 尚未探测，true = 可用，false = 404/-32004 隐藏
  // current 为假：显示的还是上次或转到后台之前的内容，这时不能写“找不到某一件”，它可能刚建好
  const [state, setState] = useState(() => {
    const raw = savedResult(VIEW_KEY)
    return raw
      ? { available: true, view: normalizeAssistantView(raw), loading: false, current: false, error: '' }
      : { available: null, view: null, loading: true, current: false, error: '' }
  })
  // 路由切换时保留，刷新整页开始新会话。
  const [collapsedActions, setCollapsedActions] = useState(() => new Set())
  const notify = useSyncExternalStore(subscribeNotify, getNotifySnapshot)
  const keepPollingHidden = hasAnyNotifyChannel(notify.prefs)
  const timerRef = useRef(null)
  const inFlightRef = useRef(null)
  const againRef = useRef(false)
  const probedRef = useRef(false)
  const latestRef = useRef({})
  const availableRef = useRef(null)
  const onChatPageRef = useRef(onChatPage)
  availableRef.current = state.available
  onChatPageRef.current = onChatPage

  useEffect(() => startAssistantNotify(), [])

  const refresh = useCallback(({ silent = false } = {}) => {
    // 上一次还没返回时不并发，等它结束再补一次，保证拿到调用之后的状态
    if (inFlightRef.current) {
      againRef.current = true
      return inFlightRef.current
    }
    if (!silent) setState((s) => ({ ...s, loading: !s.view, error: '' }))
    const load = async () => {
      try {
        const raw = await fetchAssistantView()
        // 内容没变时沿用整理好的那份，页面不必重算
        if (latestRef.current.raw !== raw) {
          latestRef.current = { raw, view: normalizeAssistantView(raw) }
          keepResult(VIEW_KEY, raw)
        }
        const { view } = latestRef.current
        probedRef.current = true
        setState({ available: true, view, loading: false, current: true, error: '' })
        observeAssistantView(view, { onAssistantChat: onChatPageRef.current })
        return view
      } catch (err) {
        if (isAssistantUnavailable(err)) {
          probedRef.current = true
          keepResult(VIEW_KEY, null)
          setState({ available: false, view: null, loading: false, current: true, error: '' })
          return null
        }
        setState((s) => ({
          available: s.available === true ? true : null,
          view: s.view,
          loading: false,
          current: true,
          error: err?.message ?? String(err),
        }))
        return null
      }
    }
    const run = async () => {
      let view
      do {
        againRef.current = false
        view = await load()
      } while (againRef.current)
      return view
    }
    inFlightRef.current = run().finally(() => {
      inFlightRef.current = null
    })
    return inFlightRef.current
  }, [])

  // 首次挂载探测，切到助理页时立即刷新一次。
  useEffect(() => {
    if (!activePage && probedRef.current) return
    void refresh({ silent: availableRef.current === true })
  }, [activePage, refresh])

  // 动态轮询：在助理页按 pollIntervalMs 取周期，不在助理页时 30 秒刷新角标。
  // 开启任一提醒方式时页面不可见也继续轮询；全部关闭时保持不可见不轮询。
  const delay = activePage ? pollIntervalMs(state.view, sending) : 30000
  useEffect(() => {
    clearTimeout(timerRef.current)
    if (state.available === false) return undefined
    let alive = true
    const schedule = () => {
      timerRef.current = setTimeout(async () => {
        if (!alive) return
        if (keepPollingHidden || typeof document === 'undefined' || document.visibilityState === 'visible') {
          await refresh({ silent: true })
        }
        if (alive && availableRef.current !== false) schedule()
      }, delay)
    }
    schedule()
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || availableRef.current === false) return
      setState((s) => ({ ...s, current: false }))
      void refresh({ silent: true })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      clearTimeout(timerRef.current)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [delay, state.available, keepPollingHidden, refresh])

  const counts = state.view ? assistantSummaryCounts(state.view) : { deciding: 0, running: 0, hasAny: false }
  return {
    collapsedActions,
    setCollapsedActions,
    available: state.available === true,
    checked: state.available !== null,
    view: state.view,
    loading: state.loading,
    current: state.current,
    error: state.error,
    counts,
    refresh,
  }
}
