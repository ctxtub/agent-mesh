// 公网入口的登录由 Cloudflare Access 管，过期后接口回 401。页面本身来自 Service Worker，打开时不经过登录检查，
// 所以要带上标记重新打开：带标记的地址不走 Service Worker，由 Access 转到登录页，登录后回到同一地址。
import { useSyncExternalStore } from 'react'
import { forgetResults } from './local-results.js'
import { pageBusy } from './page-busy.js'

/** 与 sw.js 里的同名标记一致。 */
export const SIGN_IN_PARAM = 'sign-in'
export const RETURN_KEY = 'console-sign-in-return'
/** 刚登录过仍然 401 时不再自动跳转，免得来回跳。 */
const RETRY_MS = 60_000

const listeners = new Set()
let expired = false
let attemptedAt = 0
const setExpired = (value) => {
  if (expired === value) return
  expired = value
  for (const listener of listeners) listener()
}
const browser = () => ({ location: window.location, history: window.history, storage: window.sessionStorage, now: Date.now() })

/** 去登录。地址里的 # 部分不会经过登录页带回来，先记下。 */
export function startSignIn({ location, storage, now } = browser()) {
  try {
    storage.setItem(RETURN_KEY, location.hash)
  } catch {}
  const url = new URL(location.href)
  url.searchParams.set(SIGN_IN_PARAM, String(now))
  location.replace(url.href)
}

/** 登录回来：去掉标记，回到原来的页面。 */
export function finishSignIn({ location, history, storage } = browser()) {
  const url = new URL(location.href)
  const at = url.searchParams.get(SIGN_IN_PARAM)
  if (at === null) return
  attemptedAt = Number(at) || 0
  url.searchParams.delete(SIGN_IN_PARAM)
  try {
    if (!url.hash) url.hash = storage.getItem(RETURN_KEY) ?? ''
    storage.removeItem(RETURN_KEY)
  } catch {}
  history.replaceState(null, '', url.href)
}

/** 接口回了 401：删掉存在这台浏览器里的内容；没有打断不得的事就直接去登录，否则由页面提示。 */
export function signInExpired({ busy = pageBusy, ...env } = browser()) {
  if (expired) return
  setExpired(true)
  void forgetResults()
  if (env.now - attemptedAt > RETRY_MS && !busy()) startSignIn(env)
}
/** 接口又通了，例如在另一个标签页里登录过。 */
export const signedIn = () => setExpired(false)

export const useSignInExpired = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => expired,
    () => false,
  )
