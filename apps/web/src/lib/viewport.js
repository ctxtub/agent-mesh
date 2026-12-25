// iOS 主屏模式的 fixed 视口可能偏短，竖屏用物理屏幕的 CSS 像素高度兜底，横屏避开未旋转的 screen.height。
export function appHeight(width, height, screenHeight) {
  return width < height ? Math.max(height, screenHeight) : height
}

export function isIOS({ userAgent, platform, maxTouchPoints }) {
  if (/Android/i.test(userAgent)) return false
  return /iPhone|iPod|iPad/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)
}

export function setupViewport() {
  const standalone = matchMedia('(display-mode: standalone)')
  if (!standalone.matches) return

  const ios = isIOS(navigator)
  const root = document.documentElement
  const update = () => {
    if (ios && standalone.matches) {
      root.style.setProperty('--app-height', `${appHeight(innerWidth, innerHeight, screen.height)}px`)
    } else {
      root.style.removeProperty('--app-height')
    }
  }
  update()
  standalone.addEventListener('change', update)
  window.addEventListener('resize', update)
  window.addEventListener('pageshow', update)
  window.visualViewport?.addEventListener('resize', update)
}
