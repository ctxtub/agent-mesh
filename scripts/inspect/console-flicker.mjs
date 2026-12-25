#!/usr/bin/env node
// 逐帧看控制台打开时的样子：有没有误报一闪而过，内容有没有跳动。
// 每页用全新的浏览器打开一次，关掉再打开一次，电脑和手机宽度各看一遍，网速按手机放慢。只看不写。
//
// 用法：node scripts/inspect/console-flicker.mjs <控制台地址> [页面,…]
//       页面写地址里 #/ 后面的部分，不写就看登记过的全部页面和助理面板。
//       要求本机装有 Chrome，装在别处时用 CHROME_PATH 指定。
import { setTimeout as sleep } from 'node:timers/promises'
import { PAGES } from '../../apps/web/src/app/page-registry.js'
import { PANELS } from '../../apps/web/src/features/assistant/assistant-panels.js'
import { openChrome } from './chrome.mjs'

const WIDTHS = [1440, 390]
const NETWORK = { offline: false, latency: 150, downloadThroughput: 600_000, uploadThroughput: 200_000 }
/** 同时看几页。 */
const WORKERS = 6
/** 一页最多看这么久。 */
const MAX_MS = 9000
/** 晃动得分超过它就算跳动。 */
const MAX_SHIFT = 0.01
/** 内容还没到齐时不该写出来的话。 */
const MISLEADING = /暂无|没有找到|找不到|离线|未启用|^0 个|^—$/

const [base, only] = process.argv.slice(2)
if (!base) {
  console.error('用法：node scripts/inspect/console-flicker.mjs <控制台地址> [页面,…]')
  process.exit(2)
}
const routes = only?.split(',') ?? [...PAGES.map(({ key }) => key), ...PANELS.map(({ key }) => `assistant/${key}`)]

/** 在页面里跑：记下每行字第一次和最后一次出现的时间，以及内容的每次跳动。 */
function record() {
  const seen = new Map()
  const shifts = []
  let shown = ''
  let changedAt = 0
  new PerformanceObserver((list) => {
    for (const { startTime, value, hadRecentInput } of list.getEntries()) if (!hadRecentInput) shifts.push({ at: Math.round(startTime), value })
  }).observe({ type: 'layout-shift', buffered: true })
  const look = () => {
    const now = performance.now()
    const text = document.body?.innerText ?? ''
    // 走动的时间不算变化
    const steady = text.replace(/\d+/g, '')
    if (steady !== shown) {
      shown = steady
      changedAt = now
    }
    for (const line of text.split('\n').map((s) => s.trim())) if (line) seen.set(line, [seen.get(line)?.[0] ?? now, now])
  }
  const frame = () => {
    look()
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  window.flicker = () => {
    // 机器忙时逐帧回调会停，先补看一眼，免得把还在的字当成没了
    look()
    const now = performance.now()
    const loading = document.querySelector('[aria-busy=true], [data-slot=skeleton]')
    const gone = [...seen]
      .filter(([, [, last]]) => now - last > 300)
      .map(([line, [first, last]]) => ({ line: line.slice(0, 60), at: Math.round(first), ms: Math.round(last - first) }))
    return JSON.stringify({ now, done: !loading && now - changedAt > 1000, gone, shifts })
  }
}

const chrome = await openChrome()

async function open(browserContextId, width, route) {
  const { page, evaluate, close } = await chrome.open(browserContextId, { width, height: 900, source: `(${record})()` })
  await page('Network.enable')
  await page('Network.emulateNetworkConditions', NETWORK)
  await page('Page.navigate', { url: new URL(`/#/${route}`, base).href })
  let state
  do {
    await sleep(200)
    state = JSON.parse((await evaluate('window.flicker?.()')) ?? '{"now":0}')
  } while (!state.done && state.now < MAX_MS)
  await close()
  return state
}

const problems = []
const queue = routes.flatMap((route) => WIDTHS.map((width) => ({ route, width })))
const total = queue.length
try {
  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { route, width } = next
        const { browserContextId } = await chrome.send('Target.createBrowserContext')
        for (const pass of ['第一次打开', '关掉再打开']) {
          const { gone, shifts, done } = await open(browserContextId, width, route)
          const where = `#/${route} 宽 ${width} ${pass}`
          for (const { line, at, ms } of gone.filter(({ line }) => MISLEADING.test(line)))
            problems.push(`${where}：${at} 毫秒时写着“${line}”，${ms} 毫秒后没了`)
          const moved = shifts.reduce((sum, { value }) => sum + value, 0)
          if (moved > MAX_SHIFT) problems.push(`${where}：内容跳动，得分 ${moved.toFixed(3)}，在 ${shifts.map(({ at }) => at).join('、')} 毫秒`)
          if (!done) problems.push(`${where}：${MAX_MS / 1000} 秒了还没加载完`)
        }
        await chrome.send('Target.disposeBrowserContext', { browserContextId })
      }
    }),
  )
} finally {
  await chrome.close()
}
for (const problem of problems) console.log(problem)
console.log(problems.length ? `看了 ${total} 个画面，${problems.length} 处不对` : `看了 ${total} 个画面，没有误报，也没有跳动`)
process.exit(problems.length ? 1 : 0)
