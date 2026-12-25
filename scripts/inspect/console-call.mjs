#!/usr/bin/env node
// 模拟一通网页语音通话，每一帧都看：静音和挂断在不在原处、点不点得到，最新一句字幕露没露出来。
// 电脑和手机的几种窗口高度，有没有待决定的卡，各打一通。最后上下翻字幕，再真的点一次挂断。
// 通话是页面里假的，不连语音服务，不占每天的通话次数，也不留通话记录。
//
// 用法：node scripts/inspect/console-call.mjs <控制台地址> [截图目录]
//       控制台要开着语音通话。要求本机装有 Chrome，装在别处时用 CHROME_PATH 指定。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openChrome } from './chrome.mjs'

const [base, shots] = process.argv.slice(2)
if (!base) {
  console.error('用法：node scripts/inspect/console-call.mjs <控制台地址> [截图目录]')
  process.exit(2)
}
const SIZES = [
  { name: '手机', width: 390, height: 844 },
  { name: '手机浏览器', width: 390, height: 664 },
  { name: '小屏手机', width: 375, height: 553 },
  { name: '电脑', width: 1440, height: 900 },
  { name: '电脑矮窗口', width: 1280, height: 560 },
]
/** 同时打几通。 */
const WORKERS = 3
const LINES = [
  ['out', '早上好。昨天的构建已经通过，发布说明还差一段，要不要现在补上？'],
  ['in', '先放着，帮我查一下明天上海的天气。'],
  ['tool', '派出：查明天上海天气'],
  ['out', '好，马上查，有结果就告诉你。'],
  ['in', '顺便看看还有哪些待办没做完。'],
  ['out', '还有三件：周三前整理发布说明，给打印机换墨盒，把上周的照片备份到硬盘。前两件这周到期。'],
  ['in', '换墨盒那件改到下周。'],
  ['tool', '改待办：给打印机换墨盒'],
  ['out', '改好了，换墨盒挪到下周一。'],
  ['out', '天气查到了。明天上海多云转小雨，气温六到十一度，下午开始下，傍晚雨最大，出门带伞。后天转晴，气温会再降三四度，早晚注意保暖。'],
  ['in', '知道了，谢谢。'],
  ['out', '不客气，有事随时叫我。'],
]

/** 在页面里跑：语音服务换成假的，按剧本来字幕；通话中每一帧看一遍界面。 */
function rig(lines) {
  const Real = window.WebSocket
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  class FakeVoice {
    readyState = 0
    constructor() {
      setTimeout(() => {
        this.readyState = 1
        this.onopen?.()
      }, 50)
    }
    say(frame) {
      if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) })
    }
    async send(text) {
      const { type } = JSON.parse(text)
      if (type === 'ping') this.say({ type: 'pong' })
      if (type !== 'start') return
      this.say({ type: 'ready', bargeIn: 'auto' })
      for (const [role, words] of lines) {
        if (role === 'tool') this.say({ type: 'tool', summary: words })
        else
          for (let i = 0; i < words.length; i += 12) {
            this.say({ type: `${role}_text`, text: words.slice(i, i + 12) })
            await wait(40)
          }
        if (role === 'out') this.say({ type: 'turn_complete' })
        await wait(220)
      }
      window.call.said = true
    }
    close() {
      this.readyState = 3
    }
  }
  window.WebSocket = new Proxy(Real, { construct: (target, args) => (/\/ws\/voice$/.test(args[0]) ? new FakeVoice() : new target(...args)) })

  const reachable = (el) => {
    const { left, top, width, height } = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  }
  const spots = { 静音: [], 挂断: [] }
  const faults = {}
  let before = performance.now()
  let shown = ''
  let shownAt = 0
  const look = () => {
    const now = performance.now()
    const fault = (text) => {
      faults[text] = (faults[text] ?? 0) + now - before
    }
    const dock = document.querySelector('[data-voice-dock]:not([data-voice-dock=ended])')
    if (dock) {
      for (const [name, key] of [
        ['静音', 'mute'],
        ['挂断', 'hangup'],
      ]) {
        const button = dock.querySelector(`[data-voice-${key}]`)
        const { left, top } = button.getBoundingClientRect()
        // 差不到 1 像素看不出来，不算换了位置
        if (!spots[name].some(([x, y]) => Math.abs(x - left) < 1 && Math.abs(y - top) < 1)) spots[name].push([left, top])
        if (!reachable(button)) fault(`“${name}”点不到`)
      }
      const line = [...dock.querySelectorAll('[data-voice-line]')].at(-1)
      if (line && line.textContent !== shown) {
        shown = line.textContent
        shownAt = now
      }
      const { left, bottom } = line?.getBoundingClientRect() ?? {}
      if (line && !window.call.scrolling && now - shownAt > 100 && !line.contains(document.elementFromPoint(left + 12, bottom - 5))) fault('最新一句字幕看不到')
    }
    before = now
    requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
  const card = () => document.querySelector('[data-assistant-action]')
  window.call = {
    said: false,
    scrolling: false,
    hasCard: () => Boolean(card()?.offsetParent),
    /** 卡片能不能收起，每个选项翻一翻能不能点到。 */
    lookCard() {
      if (!card()?.offsetParent) return
      const options = [...card().querySelectorAll('.assistant-option')]
      for (const option of options) {
        option.scrollIntoView({ block: 'nearest' })
        if (!reachable(option)) faults[`选项“${option.innerText.trim()}”点不到`] = 0
      }
      if (!reachable(card().querySelector('[aria-label=收起]'))) faults['决定卡的“收起”点不到'] = 0
    },
    report: () => ({ faults, spots }),
  }
}

const chrome = await openChrome('--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required')
const problems = []

async function dial({ name, width, height }, withCard) {
  const { browserContextId } = await chrome.send('Target.createBrowserContext')
  const { page, evaluate } = await chrome.open(browserContextId, { width, height, source: `(${rig})(${JSON.stringify(LINES)})` })
  const until = async (what, expression) => {
    for (let i = 0; i < 300; i++) {
      if (await evaluate(expression)) return
      await sleep(100)
    }
    throw new Error(`${name}：等了 30 秒，${what}`)
  }
  const center = (selector) =>
    evaluate(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`,
    )
  const click = async (point) => {
    for (const type of ['mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
  const shoot = async (moment) => {
    if (!shots) return
    const { data } = await page('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(shots, `${name}-${withCard ? '有卡' : '没卡'}-${moment}.png`), Buffer.from(data, 'base64'))
  }

  await page('Page.navigate', { url: new URL('/#/assistant', base).href })
  await until('没有电话图标，这个控制台没开语音通话', `Boolean(document.querySelector('[aria-label=语音通话]'))`)
  const hasCard = await evaluate('window.call.hasCard()')
  if (withCard && !hasCard) return
  if (!withCard && hasCard) await click(await center('[data-assistant-action] [aria-label=收起]'))

  await click(await center('[aria-label=语音通话]'))
  await until('没有接通', `Boolean(document.querySelector('[data-voice-dock] [data-voice-hangup]'))`)
  const hangup = await center('[data-voice-hangup]')
  await shoot('刚接通')
  await until('字幕没有播完', 'window.call.said')
  await shoot('说完')
  const captions = await center('[data-voice-transcript]')
  await evaluate('window.call.scrolling = true')
  for (const yDistance of [500, -900])
    await page('Input.synthesizeScrollGesture', { ...captions, yDistance, speed: 4000, gestureSourceType: width < 768 ? 'touch' : 'mouse' })
  await shoot('翻过字幕')
  await evaluate('window.call.lookCard()')
  const { faults, spots } = await evaluate('window.call.report()')
  const where = `${name}（${width}×${height}）${withCard ? '有待决定的卡' : ''}`
  for (const [text, ms] of Object.entries(faults)) problems.push(`${where}：${text}${ms ? `，共 ${Math.round(ms)} 毫秒` : ''}`)
  for (const [button, places] of Object.entries(spots))
    if (places.length > 1)
      problems.push(`${where}：“${button}”换了 ${places.length} 个位置：${places.map((place) => place.map(Math.round).join(',')).join('、')}`)
  await click(hangup)
  await sleep(300)
  if (await evaluate(`Boolean(document.querySelector('[data-voice-dock]:not([data-voice-dock=ended])'))`))
    problems.push(`${where}：在接通时的位置点挂断，没有挂掉`)
  await shoot('挂断后')
  await chrome.send('Target.disposeBrowserContext', { browserContextId })
}

const queue = SIZES.flatMap((size) => [true, false].map((withCard) => [size, withCard]))
const total = queue.length
try {
  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await dial(...next)
    }),
  )
} finally {
  await chrome.close()
}
for (const problem of problems) console.log(problem)
console.log(problems.length ? `打了 ${total} 通，${problems.length} 处不对` : `打了 ${total} 通，静音和挂断一直在原处，都点得到`)
process.exit(problems.length ? 1 : 0)
