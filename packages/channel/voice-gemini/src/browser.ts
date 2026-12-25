// 浏览器对端：一个已升级的浏览器 ws 与 session.ts 之间的适配。
// 浏览器侧自己的东西在这里：ping/pong、帧大小上限、start 超时、mute/duplex 自报、
// browser_lost 的存活判定。Gemini 连接、工具执行、台账轮询、字幕记录都在 session.ts。
// 宿主对象、上游 WebSocket 构造器、定时器和时钟全部注入，单测不连真实网络。
import type { EventEmitter } from 'node:events'
import { reasonOf } from '@agent-mesh/kernel/errors'
import { createLiveService, type LiveDeps } from './session.ts'
export interface BrowserSocket extends EventEmitter {
  readyState: number
  readonly bufferedAmount?: number
  send(text: string): void
  close(code: number, reason: string): void
}
type Data = string | Buffer | Buffer[] | ArrayBuffer

export { GREETING_TEXT } from './session.ts'

export const MAX_BROWSER_FRAME_BYTES = 1 << 20
// 浏览器下行写缓冲高水位（256 KiB ≈ 4 秒 base64 PCM）：超过时丢弃当前音频帧，保控制帧畅通
const BROWSER_AUDIO_HIGH_WATER_BYTES = 256 * 1024
// 页面一点就连过来，麦克风拿到了才发 start；第一次要等用户点允许
const START_TIMEOUT_MS = 60_000
// 浏览器每 5 秒发一次 ping，静音时也发；这么久一帧都没收到，就当浏览器已经没了（手机锁屏、断网）
const BROWSER_IDLE_MS = 20_000
const WS_OPEN = 1

function frameText(data: Data) {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function frameSize(data: Data) {
  if (typeof data === 'string') return Buffer.byteLength(data)
  if (Array.isArray(data)) return data.reduce((sum, b) => sum + b.length, 0)
  return data.byteLength
}

function sendRaw(ws: BrowserSocket, frame: unknown) {
  try {
    if (ws.readyState !== undefined && ws.readyState !== WS_OPEN) return false
    ws.send(JSON.stringify(frame))
    return true
  } catch {
    return false
  }
}

function closeSocket(ws: BrowserSocket, code: number, reason: string) {
  try {
    ws.close(code, reason)
  } catch {
    // 已经关了
  }
}

function readNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.min(Math.round(value), 1_000_000_000)
}

/**
 * 创建语音服务：同一时间只允许一通电话。
 * attach(ws) 接管一个已升级的浏览器连接；activeCallId() 给启动恢复排除正在进行的通话。
 * 传入 live 时用共享的 Live 服务（其他渠道也走同一个实例），没传就自己建一个。
 */
export function createVoiceService({
  live,
  startTimeoutMs = START_TIMEOUT_MS,
  browserIdleMs = BROWSER_IDLE_MS,
  audioHighWaterBytes = BROWSER_AUDIO_HIGH_WATER_BYTES,
  now = () => Date.now(),
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  log = () => {},
  ...liveDeps
}: LiveDeps & { live?: ReturnType<typeof createLiveService>; startTimeoutMs?: number; browserIdleMs?: number; audioHighWaterBytes?: number }) {
  const liveService = live ?? createLiveService({ now, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, log, ...liveDeps })

  function attach(ws: BrowserSocket) {
    ws.on('error', () => {})

    let ended = false
    let lastBrowserMs = now()
    let device: string | null = null // 浏览器自报：mobile / desktop
    let duplex: string | null = null // 浏览器实际用的：full / half
    let underruns: number | null = null // 浏览器上报：下行放音欠载次数
    let maxGapMs: number | null = null // 浏览器上报：下行放音最大空窗（ms）
    let clickToVoiceMs: number | null = null // 浏览器上报：点下电话到听见第一声（ms）
    let droppedAudioFrames = 0 // 服务端写缓冲超水位时丢弃的音频帧数
    let backpressureLogged = false
    let startTimer: NodeJS.Timeout | null = null
    let callHandle: ReturnType<typeof liveService.attach> = null

    const updatePlaybackStats = (msg: Record<string, unknown>) => {
      const u = readNonNegInt(msg.underruns)
      const g = readNonNegInt(msg.maxGapMs)
      const v = readNonNegInt(msg.clickToVoiceMs)
      if (u !== null) underruns = u
      if (g !== null) maxGapMs = g
      if (v !== null) clickToVoiceMs = v
    }

    const peer = {
      sendEvent: (frame: unknown) => sendRaw(ws, frame),
      sendAudio: (data: string) => {
        const buffered = ws.bufferedAmount ?? 0
        if (buffered > audioHighWaterBytes) {
          droppedAudioFrames += 1
          if (!backpressureLogged) {
            backpressureLogged = true
            log({ event: 'voice_browser_backpressure', callId: callHandle?.callId, bufferedBytes: buffered })
          }
          return false
        }
        return sendRaw(ws, { type: 'audio', data })
      },
      close: (code: number, reason: string) => {
        ended = true
        if (startTimer !== null) clearTimeoutFn(startTimer)
        startTimer = null
        closeSocket(ws, code, reason)
      },
      isAlive: () => now() - lastBrowserMs <= browserIdleMs,
      endStats: () => ({
        device,
        duplex,
        ...(underruns !== null ? { underruns } : {}),
        ...(maxGapMs !== null ? { maxGapMs } : {}),
        ...(clickToVoiceMs !== null ? { clickToVoiceMs } : {}),
        ...(droppedAudioFrames > 0 ? { droppedAudioFrames } : {}),
      }),
    }
    const handle = liveService.attach(peer, { via: 'voice' })
    if (!handle) {
      sendRaw(ws, { type: 'ended', reason: 'busy' })
      closeSocket(ws, 1000, 'busy')
      return null
    }
    callHandle = handle

    const onBrowserMessage = (data: Data) => {
      if (ended) return
      lastBrowserMs = now()
      if (frameSize(data) > MAX_BROWSER_FRAME_BYTES) {
        handle.end('error', { message: '浏览器发来的帧超过 1 MB，已断开', code: 'frame_too_large' })
        return
      }
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(frameText(data))
      } catch {
        return
      }
      switch (msg?.type) {
        case 'ping':
          updatePlaybackStats(msg)
          sendRaw(ws, { type: 'pong' })
          return
        case 'start':
          if (startTimer !== null) clearTimeoutFn(startTimer)
          startTimer = null
          handle.start()
          return
        case 'audio':
          handle.sendAudio(msg.data)
          return
        case 'mute':
          handle.setMuted(msg.muted === true)
          return
        case 'duplex':
          if (msg.device === 'mobile' || msg.device === 'desktop') device = msg.device
          if (msg.duplex === 'full' || msg.duplex === 'half') duplex = msg.duplex
          return
        case 'hangup':
          updatePlaybackStats(msg)
          handle.end('hangup')
          return
        default:
      }
    }

    ws.on('message', onBrowserMessage)
    ws.on('close', () => handle.end('browser_closed'))
    ws.on('error', (error) => log({ event: 'voice_browser_socket_error', callId: handle.callId, reason: handle.redact(reasonOf(error)) }))
    startTimer = setTimeoutFn(() => handle.end('error', { message: '等了太久没有打开麦克风，请重新拨打', code: 'voice_start_timeout' }), startTimeoutMs)
    return handle.callId
  }

  return {
    attach,
    activeCallId: () => liveService.activeCallId(),
    activeVia: () => liveService.activeVia(),
    dispose() {
      return liveService.dispose()
    },
  }
}
