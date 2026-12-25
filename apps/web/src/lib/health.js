// 控制台能不能从守护取到数据。全站共用一份，手机上打开菜单时直接看到当前状态。
import { useSyncExternalStore } from 'react'
import { request } from './request.js'

const EVERY_MS = 5000
const RETRY_MS = 1000

/** 取值：true 连得上，false 连不上，null 还没问到。有人看才问。网络抖一下不算，连着两次问不到才是连不上。 */
export function createHealth(ask) {
  const listeners = new Set()
  let up = null
  let missed = 0
  let asking = false
  let timer
  async function check() {
    asking = true
    const answer = await ask().catch(() => null)
    asking = false
    missed = answer === null ? missed + 1 : 0
    const next = missed === 1 ? up : answer === true
    if (next !== up) {
      up = next
      for (const listener of listeners) listener()
    }
    if (listeners.size) timer = setTimeout(check, missed === 1 ? RETRY_MS : EVERY_MS)
  }
  return {
    get: () => up,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1 && !asking) void check()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) clearTimeout(timer)
      }
    },
  }
}

const health = createHealth(() => request('healthz').then((d) => d.daemon === true))
export const useHealth = () => useSyncExternalStore(health.subscribe, health.get)
