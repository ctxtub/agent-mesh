import { useSyncExternalStore } from 'react'

const listeners = new Set()
let pending = 0
const emit = () => {
  for (const listener of listeners) listener()
}
export function begin() {
  pending++
  emit()
  let ended = false
  return () => {
    if (ended) return
    ended = true
    pending--
    emit()
  }
}
export const isLoading = () => pending > 0
// 前台查询计数跟踪：同 key 的重复运行（refreshTick 触发）沿用已有计数，不因旧运行 cleanup 提前结束；
// key 变化时结束旧计数并重新开始；done 只在自己仍是当前计数持有者时结束。
// quiet：已有上次的内容可看，更新时不显示进度条。
export function foregroundTracker() {
  let key = null,
    end = null
  return {
    enter(next, { quiet = false } = {}) {
      const fresh = key !== next
      key = next
      if (fresh) {
        end?.()
        end = quiet ? null : begin()
      }
      const mine = end
      return {
        fresh,
        done: () => {
          if (mine && end === mine) {
            mine()
            end = null
          }
        },
      }
    },
    dispose() {
      end?.()
      end = null
      key = null
    },
  }
}
export const subscribe = (listener) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const usePageLoading = () => useSyncExternalStore(subscribe, isLoading, () => false)
