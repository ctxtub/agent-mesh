// PWA：注册控制台 Service Worker（静态资源缓存，见 sw.js），打开页面和重新可见时检查新版本，新版本就绪后换上新页面。
// 只在构建产物里注册；vite 开发服务没有 sw.js，接口直连本机守护。
import { pageBusy } from '../lib/page-busy.js'

const UPDATE_INTERVAL_MS = 60 * 60 * 1000
/** 这么久没有操作就算没在用。 */
const IDLE_MS = 60_000
const CHECK_MS = 5000
let lastUpdateCheck = 0
let touchedAt = 0

/** 现在能不能刷新页面：在后台、打开后还没动过或很久没动，并且没有打断不得的事。 */
export const canReload = ({ hidden, touchedAt: at, now, busy }) => (hidden || now - at > IDLE_MS) && !busy

function reloadWhenQuiet() {
  const attempt = () => {
    if (canReload({ hidden: document.visibilityState === 'hidden', touchedAt, now: Date.now(), busy: pageBusy() })) location.reload()
  }
  setInterval(attempt, CHECK_MS)
  document.addEventListener('visibilitychange', attempt)
  attempt()
}

export function registerConsoleWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return null
  const touch = () => {
    touchedAt = Date.now()
  }
  for (const type of ['pointerdown', 'keydown', 'wheel']) window.addEventListener(type, touch, { capture: true, passive: true })
  // 第一次安装时页面本来就是最新的；换了 Worker 才说明有新版本
  let controlled = Boolean(navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (controlled) reloadWhenQuiet()
    controlled = true
  })
  return navigator.serviceWorker
    .register('/sw.js', { scope: '/' })
    .then((registration) => {
      const check = () => {
        if (Date.now() - lastUpdateCheck < UPDATE_INTERVAL_MS) return
        lastUpdateCheck = Date.now()
        void registration.update().catch(() => {})
      }
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check()
      })
      check()
      return registration
    })
    .catch(() => null)
}
