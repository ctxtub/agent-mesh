// 深浅色：auto 跟随系统，light 和 dark 固定。颜色都按 <html data-theme> 取值。
// 打开页面的第一帧由 index.html 里的脚本按同样的规则定好，之后的切换都走这里。
const KEY = 'console-theme'

export const savedTheme = () => localStorage.getItem(KEY) || 'auto'
export const saveTheme = (pref) => localStorage.setItem(KEY, pref)

/** 整页在同一帧里换完。各处的过渡动画快慢不一，照常播会有一段半黑半白，所以换的这一下先停掉。 */
function paint(theme) {
  const root = document.documentElement
  if (root.dataset.theme === theme) return
  root.dataset.switching = ''
  root.dataset.theme = theme
  // 量一次尺寸，新颜色就在没有过渡的情况下生效了，再放开也不会补播
  root.getBoundingClientRect()
  delete root.dataset.switching
}

/** 按偏好显示，跟随系统时跟着系统换。返回停止跟随的函数。 */
export function applyTheme(pref) {
  const system = matchMedia('(prefers-color-scheme: dark)')
  const show = () => paint(pref === 'dark' || (pref === 'auto' && system.matches) ? 'dark' : 'light')
  // 在后台时不跟：手机退到后台会来回切几次深浅色拍快照，跟着换，回来时就会闪。回到前台再对一次
  const follow = () => {
    if (document.visibilityState === 'visible') show()
  }
  show()
  system.addEventListener('change', follow)
  document.addEventListener('visibilitychange', follow)
  return () => {
    system.removeEventListener('change', follow)
    document.removeEventListener('visibilitychange', follow)
  }
}
