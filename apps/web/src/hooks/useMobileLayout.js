import { useEffect, useSyncExternalStore } from 'react'
import { MOBILE_QUERY, masterDetailListHash, masterDetailPane } from '../lib/mobile-layout.js'

const matches = () => matchMedia(MOBILE_QUERY).matches
function subscribe(onChange) {
  const media = matchMedia(MOBILE_QUERY)
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

export function useMobileLayout() {
  return useSyncExternalStore(subscribe, matches)
}

// 任意媒体查询的当前结果，随视口变化更新
export function useMediaQuery(query) {
  return useSyncExternalStore(
    (onChange) => {
      const media = matchMedia(query)
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    },
    () => matchMedia(query).matches,
  )
}

export function useMobileMasterDetail(selection) {
  const mobile = useMobileLayout()
  const pane = masterDetailPane(mobile, selection)
  useEffect(() => {
    if (!selection || pane !== 'detail') return
    const detail = location.hash
    const list = masterDetailListHash(detail)
    if (list === detail || history.state?.consoleList) return
    history.replaceState(null, '', list)
    history.pushState({ consoleList: list }, '', detail)
  }, [pane, selection])

  function backToList() {
    if (history.state?.consoleList) history.back()
    else location.hash = masterDetailListHash(location.hash)
  }
  return { mobile, pane, backToList }
}

export function openMobileDetail(hash) {
  if (hash === location.hash) return
  const list = masterDetailListHash(location.hash)
  const currentList = history.state?.consoleList
  if (currentList) history.replaceState({ consoleList: currentList }, '', hash)
  else history.pushState({ consoleList: list }, '', hash)
  window.dispatchEvent(new Event('hashchange'))
}
