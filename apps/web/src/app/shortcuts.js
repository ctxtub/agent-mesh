import { PAGE_SHORTCUTS, pageOf } from './page-registry.js'

// 返回下一解析状态与动作；输入、组合键、IME、长按均不触发。
export function parseShortcut(event, { prefixAt = 0, page = '', now = Date.now() } = {}) {
  const { key, editing, ctrlKey, metaKey, altKey, isComposing, repeat } = event
  if (editing || ctrlKey || metaKey || altKey || isComposing || repeat) return { prefixAt: 0, action: null }
  if (key === 'Escape') return { prefixAt: 0, action: 'escape' }
  if (key === '?') return { prefixAt: 0, action: 'help' }
  if (prefixAt && now - prefixAt < 1000 && PAGE_SHORTCUTS[key]) return { prefixAt: 0, action: `route:${PAGE_SHORTCUTS[key]}` }
  if (key === 'g') return { prefixAt: now, action: null }
  return { prefixAt: 0, action: pageOf(page).keys?.[key] ?? null }
}
export const isEditing = (target) => Boolean(target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]'))
