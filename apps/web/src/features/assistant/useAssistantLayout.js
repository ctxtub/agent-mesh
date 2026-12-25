import { useCallback, useEffect, useState } from 'react'
import { ASSISTANT_PANEL_PREFS_KEY, lastAssistantPanel, parseAssistantPanelPrefs, resolveAssistantPanel } from './assistant-model.js'

// 顶栏入口与面板共用一份路由和偏好，手机只按路由打开。
const readPrefs = () => parseAssistantPanelPrefs(localStorage.getItem(ASSISTANT_PANEL_PREFS_KEY))
const writePrefs = (prefs) => localStorage.setItem(ASSISTANT_PANEL_PREFS_KEY, JSON.stringify(prefs))

export function useAssistantLayout(panelKey, mobile) {
  const [prefs, setPrefs] = useState(readPrefs)
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === ASSISTANT_PANEL_PREFS_KEY || event.key === null) setPrefs(readPrefs())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  const update = useCallback((patch) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      writePrefs(next)
      return next
    })
  }, [])
  useEffect(() => {
    if (panelKey) update({ key: panelKey, open: true })
  }, [panelKey, update])

  const close = useCallback(() => {
    update({ open: false })
    if (window.location.hash !== '#/assistant') window.location.hash = '#/assistant'
  }, [update])

  return {
    panel: mobile ? panelKey : resolveAssistantPanel(panelKey, prefs),
    open: () => {
      window.location.hash = `#/assistant/${lastAssistantPanel(prefs)}`
    },
    close,
  }
}
