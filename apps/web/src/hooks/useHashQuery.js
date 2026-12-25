// hash 查询参数订阅：App 的 route 只认 path（query 变化不换 route 对象、不回滚滚动），
// 页面读参数走这里。订阅 hashchange / popstate 与自定义事件——history.replaceState
// 不触发 hashchange，update 的 replace 分支手动派发 HASH_QUERY_EVENT 通知所有订阅者。
import { useCallback, useEffect, useState } from 'react'

export const HASH_QUERY_EVENT = 'console-hash-query'
const read = () => new URLSearchParams(location.hash.split('?')[1] ?? '')

export function useHashQuery() {
  const [params, setParams] = useState(read)
  useEffect(() => {
    const sync = () => setParams(read())
    window.addEventListener('hashchange', sync)
    window.addEventListener('popstate', sync)
    window.addEventListener(HASH_QUERY_EVENT, sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('popstate', sync)
      window.removeEventListener(HASH_QUERY_EVENT, sync)
    }
  }, [])
  // next 为 URLSearchParams（在现有 params 上改后传入）；push 用 location.hash（产生历史条目），
  // 否则 replaceState + 手动派发事件
  const update = useCallback((next, { push = false } = {}) => {
    const path = location.hash.split('?')[0] || '#/'
    const hash = `${path}${next?.size ? `?${next}` : ''}`
    if (push) location.hash = hash
    else {
      history.replaceState(null, '', hash)
      window.dispatchEvent(new Event(HASH_QUERY_EVENT))
    }
  }, [])
  return [params, update]
}
