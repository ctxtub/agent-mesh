import { useSyncExternalStore } from 'react'

// 页面向顶栏标题行提供一个操作（如任务调度页的「策略」），页面卸载时清空。
// 只在内容变化时通知，页面重渲染传入相同内容不会触发外壳刷新。
let current = null
let currentKey = ''
const listeners = new Set()
export function setHeaderAction(action) {
  const key = action ? `${action.label}\n${action.href}` : ''
  if (key === currentKey) return
  currentKey = key
  current = action
  for (const listener of listeners) listener()
}
export const getHeaderAction = () => current
export const subscribeHeaderAction = (listener) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const useHeaderAction = () => useSyncExternalStore(subscribeHeaderAction, getHeaderAction, () => null)
