// 页面与面板按需加载：每个路由页、每个助理面板各打一个 chunk，首屏只下载外壳和当前页，其余等空闲时提前下载。
// 部署会换掉 web/dist 里带哈希的旧 chunk，已打开的旧页面再切到没加载过的页会拿不到旧文件；
// 这时整页刷新一次换上新版本。刷新后 10 秒内再失败就不再刷新，把错误交给调用方，避免反复重载。
// 刷新标记优先记在 sessionStorage；存储不可用（禁用、隐私模式、读写抛错）时改记在地址的查询参数里，
// 地址已带标记就不再刷新，保证最多刷新一次。
import { createElement, useEffect, useState } from 'react'

export const CHUNK_RELOAD_KEY = 'console-chunk-reload-at'
export const CHUNK_RELOAD_PARAM = 'chunk-reload'
const RELOAD_WINDOW_MS = 10_000

// 读写存储里的刷新时间；存储缺失或抛错时返回 null，表示标记存不住。
function readMark(storage) {
  if (!storage) return null
  try {
    return Number(storage.getItem(CHUNK_RELOAD_KEY)) || 0
  } catch {
    return null
  }
}

function writeMark(storage, now) {
  try {
    storage.setItem(CHUNK_RELOAD_KEY, String(now))
    return Number(storage.getItem(CHUNK_RELOAD_KEY)) === now
  } catch {
    return false
  }
}

// 加载失败时决定是否刷新。返回是否已触发刷新。
// storage 可用：距上次因此刷新超过窗口才刷新，并记下这次的时间。
// storage 不可用：地址没带标记时带上标记换到新地址（hash 保留），带了标记就不刷新。
export function reloadForStaleChunk({ storage, reload, href, navigate, now = Date.now() }) {
  const last = readMark(storage)
  if (last !== null) {
    if (now - last < RELOAD_WINDOW_MS) return false
    if (writeMark(storage, now)) {
      reload()
      return true
    }
  }
  if (!href || !navigate) return false
  let url
  try {
    url = new URL(href)
  } catch {
    return false
  }
  if (url.searchParams.has(CHUNK_RELOAD_PARAM)) return false
  url.searchParams.set(CHUNK_RELOAD_PARAM, String(now))
  navigate(url.href)
  return true
}

// 包装动态 import：失败时刷新一次；刷新期间返回一个不结束的 Promise，页面保持加载态。
export function loadChunk(loader, env = browserEnv()) {
  return loader().catch((error) => {
    if (reloadForStaleChunk(env)) return new Promise(() => {})
    throw error
  })
}

function browserEnv() {
  if (typeof window === 'undefined') return { storage: null, reload: () => {} }
  let storage = null
  try {
    storage = window.sessionStorage
  } catch {
    storage = null
  }
  return {
    storage,
    reload: () => window.location.reload(),
    href: window.location.href,
    navigate: (next) => window.location.replace(next),
  }
}

// 记住每个 loader 的 Promise：提前下载和打开页面共用同一次下载。下载好的模块放在 load.module。
export function chunkLoader(loader) {
  let pending = null
  const keep = (mod) => {
    load.module = mod
    return mod
  }
  const load = () => {
    pending ??= loadChunk(loader).then(keep, (error) => {
      pending = null
      throw error
    })
    return pending
  }
  /** 提前下载。失败时不刷新页面，等真正打开时再处理。 */
  load.ahead = () => loader().then(keep, () => null)
  return load
}

// 取模块里的某个导出作为按需加载的组件（默认导出不传 name）。下载好的直接显示，没下载好先显示 fallback，到了马上换上。
// 不用 React.lazy 和 Suspense：占位出现后它们要等满 300 毫秒才换内容，代码几十毫秒就到时灰块会白闪一下。
export function lazyFrom(load, name = 'default') {
  // biome-ignore lint/correctness/noComponentHookFactories: 只在模块顶层调用，每个页面只生成一次
  return function LazyView({ fallback = null, ...props }) {
    const [{ mod, error }, setState] = useState({ mod: load.module })
    useEffect(() => {
      if (mod) return undefined
      let alive = true
      load().then(
        (loaded) => alive && setState({ mod: loaded }),
        (failed) => alive && setState({ error: failed }),
      )
      return () => {
        alive = false
      }
    }, [mod])
    // 交给外层的 LazyErrorBoundary
    if (error) throw error
    return mod ? createElement(mod[name], props) : fallback
  }
}

/** 空闲时逐个提前下载，不和首屏抢网络和处理器。 */
export async function loadAhead(loads, idle = whenIdle) {
  for (const load of loads) {
    await idle()
    if (!load.module) await load.ahead()
  }
}
const whenIdle = () =>
  new Promise((resolve) => (window.requestIdleCallback ? window.requestIdleCallback(resolve, { timeout: 5000 }) : setTimeout(resolve, 1000)))
