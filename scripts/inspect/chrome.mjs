// 检查脚本共用：起一个全新的无头 Chrome，经调试端口操作。装在别处时用 CHROME_PATH 指定。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHROME = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome')

/** 同时开很多页时，后台的页也照常走帧和计时。 */
const AWAKE = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows']

/** 返回 send（发调试命令）、open（在独立的浏览器资料里开一页）和 close（关掉 Chrome，删掉临时资料）。 */
export async function openChrome(...flags) {
  const profile = mkdtempSync(join(tmpdir(), 'mesh-chrome-'))
  const chrome = spawn(
    CHROME,
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio', ...AWAKE, ...flags],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  )
  const endpoint = await new Promise((resolve, reject) => {
    let output = ''
    chrome.stderr.on('data', (chunk) => {
      output += chunk
      const url = output.match(/ws:\/\/\S+/)
      if (url) resolve(url[0])
    })
    chrome.on('error', reject)
    chrome.on('exit', () => reject(new Error(`Chrome 没有启动：${output.slice(-300)}`)))
  })
  const socket = new WebSocket(endpoint)
  await new Promise((resolve) => {
    socket.onopen = resolve
  })
  const waiting = new Map()
  let calls = 0
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    if (!waiting.has(id)) return
    const { resolve, reject } = waiting.get(id)
    waiting.delete(id)
    if (error) reject(new Error(error.message))
    else resolve(result)
  }
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = ++calls
      waiting.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })

  /** source 在页面自己的代码之前运行。宽度小于 768 的按手机算，有触屏。 */
  async function open(browserContextId, { width, height, source }) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const page = (method, params) => send(method, params, sessionId)
    const mobile = width < 768
    await page('Page.enable')
    await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await page('Emulation.setTouchEmulationEnabled', { enabled: mobile })
    await page('Page.addScriptToEvaluateOnNewDocument', { source })
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    }
    return { page, evaluate, close: () => send('Target.closeTarget', { targetId }) }
  }

  async function close() {
    chrome.removeAllListeners('exit')
    const exited = new Promise((resolve) => chrome.once('exit', resolve))
    chrome.kill()
    await exited
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  }
  return { send, open, close }
}
