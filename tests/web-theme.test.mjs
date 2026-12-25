/** 深浅色：打开页面的第一帧就是对的颜色，之后切换整页一起换，不闪。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { applyTheme, savedTheme, saveTheme } from '../apps/web/src/lib/theme.js'

const WEB = fileURLToPath(new URL('../apps/web', import.meta.url))
const read = (path) => readFileSync(join(WEB, path), 'utf8')
const built = read('dist/index.html')
const [head, body] = built.split('<body>')

/** 假浏览器：能换系统的深浅、切到后台，并按顺序记下页面根节点上发生的事。 */
function browser({ saved, dark = false, hidden = false, theme } = {}) {
  const store = new Map(saved ? [['console-theme', saved]] : [])
  const steps = []
  const system = Object.assign(new EventTarget(), { matches: dark })
  const dataset = new Proxy(theme ? { theme } : {}, {
    set(target, key, value) {
      steps.push(`${key}=${value}`)
      target[key] = value
      return true
    },
    deleteProperty(target, key) {
      steps.push(`-${key}`)
      return delete target[key]
    },
  })
  const document = Object.assign(new EventTarget(), {
    visibilityState: hidden ? 'hidden' : 'visible',
    documentElement: { dataset, getBoundingClientRect: () => steps.push('生效') },
  })
  return {
    steps,
    shown: () => dataset.theme,
    globals: {
      document,
      matchMedia: (query) => {
        assert.equal(query, '(prefers-color-scheme: dark)')
        return system
      },
      localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    },
    setSystem(value) {
      system.matches = value
      system.dispatchEvent(new Event('change'))
    },
    setHidden(value) {
      document.visibilityState = value ? 'hidden' : 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    },
  }
}
const install = (t, page) => {
  for (const [name, value] of Object.entries(page.globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]))
  }
}

test('第一帧：入口页的脚本和页面定的深浅一致', (t) => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(head)[1]
  for (const saved of [undefined, 'auto', 'light', 'dark'])
    for (const dark of [false, true]) {
      const first = browser({ saved, dark })
      runInNewContext(script, first.globals)
      const page = browser({ saved, dark })
      install(t, page)
      applyTheme(savedTheme())()
      assert.equal(first.shown(), page.shown(), `${saved} ${dark}`)
      assert.equal(first.shown(), (saved ?? 'auto') === 'auto' ? (dark ? 'dark' : 'light') : saved)
    }
})

test('第一帧：底色写在入口页里，和设计变量相同；启动画面用深色', () => {
  const [light, dark] = [...read('src/tokens.css').matchAll(/--palette-bg: (#[0-9a-f]{6});/g)].map((match) => match[1])
  const rule = (selector) => head.split(`${selector}{`)[1].split('}')[0].split(';')
  assert.deepEqual(
    [rule('html'), rule('html[data-theme=dark]')].map((lines) => lines.filter((line) => /^(background|color-scheme):/.test(line)).sort()),
    [
      [`background:${light}`, 'color-scheme:light'],
      [`background:${dark}`, 'color-scheme:dark'],
    ],
  )
  assert.equal(JSON.parse(read('dist/manifest.webmanifest')).background_color, dark)
})

test('第一帧：不等样式表，它排在 <body> 开头，页面内容和脚本仍然等它', () => {
  assert.ok(!head.includes('rel="stylesheet"'))
  assert.match(body, /^\s*<link rel="stylesheet"[^>]*>\s*<div id="root">/)
  assert.match(head, /<script type="module"/)
})

test('切换：换颜色时停掉过渡，生效以后才放开；颜色没变就什么都不动', (t) => {
  const page = browser({ saved: 'light', theme: 'light' })
  install(t, page)
  applyTheme('light')()
  assert.deepEqual(page.steps, [])
  applyTheme('dark')()
  assert.deepEqual(page.steps, ['switching=', 'theme=dark', '生效', '-switching'])
  assert.match(read('src/styles.css'), /html\[data-switching\] \*,[^{}]*\{transition:none!important\}/)
})

test('跟随系统：系统换就换，固定深浅时不跟；停止跟随以后不再动', (t) => {
  const page = browser({ theme: 'light' })
  install(t, page)
  const stop = applyTheme('auto')
  page.setSystem(true)
  assert.equal(page.shown(), 'dark')
  stop()
  page.setSystem(false)
  assert.equal(page.shown(), 'dark')
  const stopFixed = applyTheme('light')
  page.setSystem(true)
  assert.equal(page.shown(), 'light')
  stopFixed()
})

test('页面在后台打开时，也按偏好显示', (t) => {
  const page = browser({ hidden: true, theme: 'dark' })
  install(t, page)
  applyTheme('light')()
  assert.equal(page.shown(), 'light')
})

test('跟随系统：页面在后台时不换，回到前台再对一次', (t) => {
  const page = browser({ theme: 'light' })
  install(t, page)
  const stop = applyTheme('auto')
  page.setHidden(true)
  page.setSystem(true)
  page.setSystem(false)
  page.setSystem(true)
  assert.deepEqual(page.steps, [])
  page.setHidden(false)
  assert.equal(page.shown(), 'dark')
  stop()
})

test('偏好记在这台浏览器里，没选过时跟随系统', (t) => {
  install(t, browser())
  assert.equal(savedTheme(), 'auto')
  saveTheme('dark')
  assert.equal(savedTheme(), 'dark')
})
