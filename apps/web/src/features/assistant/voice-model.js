// 助理网页实时语音纯函数数据层：
// 无 DOM/React 依赖，供运行层（voice.js）、通话界面与 Node 单测直接复用。

export const VOICE_UP_RATE = 16000
export const VOICE_UP_CHUNK = 640 // 40 ms @ 16 kHz：越短，说完话越早被听出来
export const VOICE_DOWN_RATE = 24000
export const VOICE_PREBUFFER_MS = 280 // 起播前先攒这么多，抵消跨洋网络的抖动
export const VOICE_REBUFFER_MS = 400 // 欠载后重缓冲：断音后蓄满 400 ms 再接续，避免连续卡顿
export const VOICE_SCHEDULE_LEAD_MS = 50 // BufferSource 起播排程余量，确保音频线程来得及准时开播
export const VOICE_FADE_MS = 4 // 接缝短淡入淡出（4 ms = 96 采样 @ 24 kHz），消除起停与欠载接缝咔哒声
export const VOICE_PLAYBACK_DEFAULTS = Object.freeze({
  sampleRate: VOICE_DOWN_RATE,
  prebufferMs: VOICE_PREBUFFER_MS,
  rebufferMs: VOICE_REBUFFER_MS,
  scheduleLeadMs: VOICE_SCHEDULE_LEAD_MS,
  fadeMs: VOICE_FADE_MS,
})
export const VOICE_TRANSCRIPT_LIMIT = 30
export const VOICE_ENDED_KEEP_MS = 8000
export const VOICE_PING_MS = 5000
export const VOICE_SERVER_IDLE_MS = 15000 // 这么久没收到服务端任何帧，当连接已断
export const VOICE_CAPTURE_STALL_MS = 8000 // 这么久采集没出数据，当音频被系统暂停
export const VOICE_SUSPEND_GRACE_MS = 3000 // 麦克风静音 / 音频挂起后等它自己恢复的时间
export const VOICE_ECHO_TAIL_MS = 400 // 助手说话期间和说完后这么久，半双工下上行改送静音

export const VOICE_TEXT_MIC_LOST = '麦克风连接丢失，请重新拨打'
export const VOICE_TEXT_AUDIO_PAUSED = '声音通道中断，请重新拨打'
export const VOICE_TEXT_LINK_LOST = '连接中断，请重新拨打'
export const VOICE_TEXT_AUDIO_STUCK = '声音通道打不开，请刷新页面后重新拨打'
export const VOICE_TEXT_MIC_OPEN_FAILED = '麦克风打不开，请刷新页面后重新拨打'
export const VOICE_TEXT_UNSUPPORTED_BROWSER = '当前浏览器不支持语音通话（需要麦克风和 Web Audio，且必须是 https 或 localhost）'

export const VOICE_END_REASONS = Object.freeze({
  hangup: '已挂断',
  go_away: '对方结束了会话',
  upstream_closed: '上游连接已关闭',
  error: '通话出错',
  busy: '已有一通电话在进行',
  browser_lost: '连接中断，请重新拨打',
})

export const VOICE_STATUS_TEXT = Object.freeze({
  connecting: '连接中',
  listening: '在听',
  speaking: '在说',
  thinking: '在想',
  muted: '已静音',
  ended: '已结束',
})

const CLIENT_FRAME_TYPES = new Set(['start', 'audio', 'mute', 'duplex', 'hangup', 'ping'])

/**
 * 按页面地址拼语音 WebSocket 地址：https 页面用 wss://，http 页面用 ws://，主机与端口取 location.host，
 * 路径固定为控制台的 /ws/voice。
 */
export function buildVoiceWsUrl(loc) {
  const protocol = loc?.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${String(loc?.host || '')}/ws/voice`
}

/** 编码发往服务端的 JSON 帧。 */
export function encodeVoiceFrame(frame) {
  if (!frame || typeof frame !== 'object' || !CLIENT_FRAME_TYPES.has(frame.type)) {
    throw new TypeError(`Unsupported voice client frame: ${String(frame?.type ?? '')}`)
  }
  return JSON.stringify(frame)
}

/** 解码服务端下行的 JSON 帧；非法输入返回 null。 */
export function decodeVoiceFrame(raw) {
  if (typeof raw !== 'string' || !raw) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string' || !parsed.type) {
    return null
  }
  return parsed
}

/**
 * 线性插值重采样到目标采样率 Int16，攒够 chunk 个采样点回调 emit。
 * 必须自包含：会被 toString 后嵌进 AudioWorklet 脚本，主线程回退路径复用同一份。
 */
export function makeVoiceResampler(inRate, outRate, chunk, emit) {
  const ratio = inRate / outRate
  let pos = 0
  let prev = 0
  let out = new Int16Array(chunk)
  let n = 0
  return function push(ch) {
    const len = ch.length
    while (Math.floor(pos) + 1 <= len - 1) {
      const i = Math.floor(pos)
      const f = pos - i
      const a = i < 0 ? prev : ch[i]
      const b = ch[i + 1]
      let v = a + (b - a) * f
      if (v > 1) v = 1
      else if (v < -1) v = -1
      out[n++] = v < 0 ? v * 0x8000 : v * 0x7fff
      if (n === chunk) {
        emit(out)
        out = new Int16Array(chunk)
        n = 0
      }
      pos += ratio
    }
    pos -= len
    if (len > 0) prev = ch[len - 1]
  }
}

/** Uint8Array 字节流转 base64（分块避免参数过多）。 */
export function voiceBytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let bin = ''
  for (let i = 0; i < view.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

/** Int16Array 小端 PCM 编码为 base64。 */
export function voiceInt16ToBase64(int16) {
  return voiceBytesToBase64(new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength))
}

/** base64 小端 PCM16 解码为 Float32Array（范围 [-1, 1)）。 */
export function voiceBase64ToFloat32(b64) {
  if (typeof b64 !== 'string' || !b64) return new Float32Array(0)
  const bin = atob(b64)
  const count = bin.length >> 1
  const f32 = new Float32Array(count)
  for (let i = 0; i < count; i += 1) {
    let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)
    if (v >= 0x8000) v -= 0x10000
    f32[i] = v / 0x8000
  }
  return f32
}

/** 手机 / 平板识别：回声消除不可靠，「自动」档下不允许插话；iPadOS Safari 自称 Macintosh，用触点数识别。 */
export function isMobileDevice(nav = typeof navigator !== 'undefined' ? navigator : null) {
  try {
    if (!nav) return false
    if (nav.userAgentData && typeof nav.userAgentData.mobile === 'boolean' && nav.userAgentData.mobile) return true
    const ua = nav.userAgent || ''
    if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return true
    return /Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1
  } catch {
    return false
  }
}

/** 根据服务端下发的 bargeIn 策略与设备类型决定是否启用全双工插话。 */
export function resolveBargeIn(mode, mobile) {
  return mode === 'on' || (mode !== 'off' && !mobile)
}

/** 麦克风打开失败时的中文提示文案（照 DSH）。 */
export function voiceMicErrorText(err) {
  const name = err?.name || ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '麦克风权限被拒绝：请在浏览器地址栏里允许本站使用麦克风后重试'
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '没有找到可用的麦克风'
  if (name === 'NotReadableError') return '麦克风被其他程序占用，无法打开'
  return err?.message ? `无法打开麦克风：${err.message}` : '无法打开麦克风'
}

/** 初始通话状态快照。 */
export function createInitialVoiceState() {
  return {
    status: 'idle', // idle | connecting | listening | speaking | thinking | muted | ended
    startedAt: 0,
    endedAt: 0,
    muted: false,
    transcript: [],
    running: 0,
    lastTool: '',
    notice: '',
    noticeKind: '', // '' | 'error' | 'info'
    expanded: false,
  }
}

export function isVoiceActive(status) {
  return status !== 'idle' && status !== 'ended'
}

/**
 * 输入框上方的通话条和输入框里的电话图标各自显不显示：
 * 没有通话时只有电话图标；通话中显示通话条，收起后换成电话图标；刚结束时两个都在，看得到原因也能马上重拨。
 */
export function voiceEntry(status, { hidden = false, available = false } = {}) {
  return { bar: status !== 'idle' && !hidden, call: isVoiceActive(status) ? hidden : available }
}

/** 由当前通话资源推导状态机状态。 */
export function computeVoiceStatus({ active, ready, playing, muted, thinking }) {
  if (!active) return 'idle'
  if (!ready) return 'connecting'
  if (playing > 0) return 'speaking'
  if (muted) return 'muted'
  if (thinking) return 'thinking'
  return 'listening'
}

/** 追加用户或助理字幕：同角色未封闭片段直接拼接，切换角色先封闭上一段；超出上限裁掉最早条。 */
export function appendTranscript(list, role, text, nextId, limit = VOICE_TRANSCRIPT_LIMIT) {
  if (!text) return list
  const next = list.slice()
  const last = next[next.length - 1]
  if (last && last.role === role && !last.closed) {
    next[next.length - 1] = { ...last, text: last.text + text }
  } else {
    if (last && !last.closed) next[next.length - 1] = { ...last, closed: true }
    next.push({ id: typeof nextId === 'function' ? nextId() : nextId, role, text, closed: false })
  }
  while (next.length > limit) next.shift()
  return next
}

/** 封闭最后一条未封闭字幕。 */
export function closeTranscript(list) {
  if (!list.length) return list
  const last = list[list.length - 1]
  if (!last || last.closed) return list
  return [...list.slice(0, -1), { ...last, closed: true }]
}

/** 追加一条工具动作到字幕流，先封闭上一段字幕以保持时间顺序。 */
export function appendToolTranscript(list, summary, nextId, limit = VOICE_TRANSCRIPT_LIMIT) {
  if (!summary) return list
  const closed = closeTranscript(list)
  const next = [...closed, { id: typeof nextId === 'function' ? nextId() : nextId, role: 'tool', text: summary, closed: true }]
  while (next.length > limit) next.shift()
  return next
}

/** 结束帧的文案与类型推导（对照 DSH onFrame case 'ended'）。 */
export function resolveEndedNotice(reason, lastError = '') {
  const r = String(reason || '')
  if (r === 'error' && lastError) return { notice: lastError, noticeKind: 'error' }
  if (r === 'busy') return { notice: VOICE_END_REASONS.busy, noticeKind: 'error' }
  return {
    notice: VOICE_END_REASONS[r] || lastError || (r ? `通话结束：${r}` : '通话已结束'),
    noticeKind: r === 'hangup' ? 'info' : 'error',
  }
}

/** 收起态的一行摘要文案：结束时显示原因，通话中显示最近一句非工具字幕。 */
export function voiceSummaryText(state) {
  const active = isVoiceActive(state?.status)
  if (state?.notice && !active) return state.notice
  const list = Array.isArray(state?.transcript) ? state.transcript : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const line = list[i]
    if (line && line.role !== 'tool') {
      return `${line.role === 'in' ? '你：' : '助手：'}${line.text}`
    }
  }
  return ''
}

function concatFloat32(chunks, totalLength) {
  if (chunks.length === 1) return new Float32Array(chunks[0])
  const out = new Float32Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function resolvePlaybackOptions(options) {
  const sampleRate = options?.sampleRate ?? VOICE_PLAYBACK_DEFAULTS.sampleRate
  const prebufferMs = options?.prebufferMs ?? VOICE_PLAYBACK_DEFAULTS.prebufferMs
  const rebufferMs = options?.rebufferMs ?? VOICE_PLAYBACK_DEFAULTS.rebufferMs
  const scheduleLeadMs = options?.scheduleLeadMs ?? VOICE_PLAYBACK_DEFAULTS.scheduleLeadMs
  const fadeMs = options?.fadeMs ?? VOICE_PLAYBACK_DEFAULTS.fadeMs
  return {
    sampleRate,
    leadSec: Math.max(0, scheduleLeadMs) / 1000,
    fadeSamples: Math.max(0, Math.round((sampleRate * Math.max(0, fadeMs)) / 1000)),
    prebufferSamples: Math.max(0, Math.round((sampleRate * Math.max(0, prebufferMs)) / 1000)),
    rebufferSamples: Math.max(0, Math.round((sampleRate * Math.max(0, rebufferMs)) / 1000)),
  }
}

/**
 * 为待排程音频段加接缝短淡入淡出：
 * - 有 prevTail（连续流衔接）：前置 prevTail 并做线性淡入，与上一段末尾的线性淡出完全互补（和恒为 1，无音量凹陷），同时把本段末尾存为下一段 tail 并做淡出；
 * - 无 prevTail（起播或欠载重缓冲后接续）：段首线性淡入，段尾线性淡出，确保突发欠载或话音结束时无爆音。
 */
function shapePlaybackBurst(raw, prevTail, { fadeSamples, keepTail }) {
  const n = raw.length
  if (prevTail && prevTail.length > 0) {
    const p = prevTail.length
    const out = new Float32Array(p + n)
    for (let i = 0; i < p; i += 1) {
      out[i] = prevTail[i] * ((i + 1) / (p + 1))
    }
    out.set(raw, p)
    const outLen = fadeSamples > 0 ? Math.min(fadeSamples, n) : 0
    const nextTail = keepTail && outLen > 0 ? raw.slice(n - outLen) : null
    for (let i = 0; i < outLen; i += 1) {
      out[p + n - outLen + i] *= (outLen - i) / (outLen + 1)
    }
    return { samples: out, overlapSamples: p, nextTail }
  }

  const out = new Float32Array(raw)
  if (n < 2 || fadeSamples <= 0) {
    return { samples: out, overlapSamples: 0, nextTail: null }
  }
  const inLen = Math.min(fadeSamples, Math.floor(n / 2))
  const outLen = Math.min(fadeSamples, n - inLen)
  for (let i = 0; i < inLen; i += 1) {
    out[i] *= (i + 1) / (inLen + 1)
  }
  const nextTail = keepTail && outLen > 0 ? raw.slice(n - outLen) : null
  for (let i = 0; i < outLen; i += 1) {
    out[n - outLen + i] *= (outLen - i) / (outLen + 1)
  }
  return { samples: out, overlapSamples: 0, nextTail }
}

/** 创建下行放音抖动缓冲状态（纯数据，可跨单测与运行层复用）。 */
export function createVoicePlaybackState() {
  return {
    mode: 'idle', // idle | buffering | playing | rebuffering
    pending: [],
    pendingSamples: 0,
    playhead: 0,
    tail: null,
    gapStartSec: null,
    underruns: 0,
    maxGapMs: 0,
  }
}

/**
 * 喂入一块下行 Float32 PCM，返回下一状态及可选的待排程块 { samples, startAt, duration }：
 * - 起播攒够 prebufferMs 再排程；
 * - 播放中若 nowSec >= playhead 判为欠载，计数并切到 rebuffering，攒够 rebufferMs 再接续，记录空窗时长；
 * - 连续播放中直接排程并在接缝处做互补淡入淡出。
 */
export function pushVoicePlaybackChunk(pb, chunk, nowSec, options = VOICE_PLAYBACK_DEFAULTS) {
  if (!chunk || chunk.length === 0) return { state: pb, emit: null }
  const now = Math.max(0, Number.isFinite(nowSec) ? nowSec : 0)
  const { sampleRate, leadSec, fadeSamples, prebufferSamples, rebufferSamples } = resolvePlaybackOptions(options)

  if (pb.mode === 'playing') {
    if (now >= pb.playhead) {
      const underruns = pb.underruns + 1
      const gapStartSec = pb.playhead
      if (chunk.length >= rebufferSamples) {
        const startAt = Math.max(pb.playhead, now + leadSec)
        const gapMs = Math.max(0, Math.round((startAt - gapStartSec) * 1000))
        const maxGapMs = Math.max(pb.maxGapMs, gapMs)
        const shaped = shapePlaybackBurst(chunk, null, { fadeSamples, keepTail: true })
        const playhead = startAt + chunk.length / sampleRate
        return {
          state: { mode: 'playing', pending: [], pendingSamples: 0, playhead, tail: shaped.nextTail, gapStartSec: null, underruns, maxGapMs },
          emit: { samples: shaped.samples, startAt, duration: shaped.samples.length / sampleRate },
        }
      }
      return {
        state: { ...pb, mode: 'rebuffering', pending: [chunk], pendingSamples: chunk.length, tail: null, gapStartSec, underruns },
        emit: null,
      }
    }

    const tailSec = pb.tail ? pb.tail.length / sampleRate : 0
    const canOverlap = Boolean(pb.tail && pb.tail.length > 0 && pb.playhead - tailSec >= now)
    const shaped = shapePlaybackBurst(chunk, canOverlap ? pb.tail : null, { fadeSamples, keepTail: true })
    const startAt = canOverlap ? pb.playhead - shaped.overlapSamples / sampleRate : pb.playhead
    const playhead = pb.playhead + chunk.length / sampleRate
    return {
      state: { ...pb, playhead, tail: shaped.nextTail },
      emit: { samples: shaped.samples, startAt, duration: shaped.samples.length / sampleRate },
    }
  }

  const nextMode = pb.mode === 'idle' ? 'buffering' : pb.mode
  const pending = [...pb.pending, chunk]
  const pendingSamples = pb.pendingSamples + chunk.length
  const threshold = nextMode === 'rebuffering' ? rebufferSamples : prebufferSamples
  if (pendingSamples < threshold) {
    return {
      state: { ...pb, mode: nextMode, pending, pendingSamples },
      emit: null,
    }
  }

  const raw = concatFloat32(pending, pendingSamples)
  const startAt = Math.max(pb.playhead, now + leadSec)
  let maxGapMs = pb.maxGapMs
  if (nextMode === 'rebuffering' && pb.gapStartSec !== null) {
    const gapMs = Math.max(0, Math.round((startAt - pb.gapStartSec) * 1000))
    if (gapMs > maxGapMs) maxGapMs = gapMs
  }
  const shaped = shapePlaybackBurst(raw, null, { fadeSamples, keepTail: true })
  const playhead = startAt + raw.length / sampleRate
  return {
    state: { mode: 'playing', pending: [], pendingSamples: 0, playhead, tail: shaped.nextTail, gapStartSec: null, underruns: pb.underruns, maxGapMs },
    emit: { samples: shaped.samples, startAt, duration: shaped.samples.length / sampleRate },
  }
}

/** 收到 turn_complete：立即放出尚在缓冲的短句，并结束本轮流状态以便下一轮重新起播预缓冲。 */
export function flushVoicePlaybackBuffer(pb, nowSec, options = VOICE_PLAYBACK_DEFAULTS) {
  const now = Math.max(0, Number.isFinite(nowSec) ? nowSec : 0)
  if (!pb.pendingSamples) {
    return {
      state: { ...pb, mode: 'idle', pending: [], pendingSamples: 0, tail: null, gapStartSec: null },
      emit: null,
    }
  }
  const { sampleRate, leadSec, fadeSamples } = resolvePlaybackOptions(options)
  const raw = concatFloat32(pb.pending, pb.pendingSamples)
  const startAt = Math.max(pb.playhead, now + leadSec)
  let maxGapMs = pb.maxGapMs
  if (pb.mode === 'rebuffering' && pb.gapStartSec !== null) {
    const gapMs = Math.max(0, Math.round((startAt - pb.gapStartSec) * 1000))
    if (gapMs > maxGapMs) maxGapMs = gapMs
  }
  const shaped = shapePlaybackBurst(raw, null, { fadeSamples, keepTail: false })
  const playhead = startAt + raw.length / sampleRate
  return {
    state: { mode: 'idle', pending: [], pendingSamples: 0, playhead, tail: null, gapStartSec: null, underruns: pb.underruns, maxGapMs },
    emit: { samples: shaped.samples, startAt, duration: shaped.samples.length / sampleRate },
  }
}

/** 收到 interrupted 或主动停止放音：清空待播队列与游标，保留本通累计的欠载诊断计数。 */
export function interruptVoicePlaybackBuffer(pb) {
  return {
    mode: 'idle',
    pending: [],
    pendingSamples: 0,
    playhead: 0,
    tail: null,
    gapStartSec: null,
    underruns: pb?.underruns ?? 0,
    maxGapMs: pb?.maxGapMs ?? 0,
  }
}

/** 读取本通放音欠载统计；若挂断时仍处于欠载重缓冲中，计入截至当前的空窗时长。 */
export function getVoicePlaybackStats(pb, nowSec) {
  const underruns = pb?.underruns ?? 0
  let maxGapMs = pb?.maxGapMs ?? 0
  if (pb?.gapStartSec !== null && pb?.gapStartSec !== undefined && Number.isFinite(nowSec) && nowSec > pb.gapStartSec) {
    const liveGapMs = Math.round((nowSec - pb.gapStartSec) * 1000)
    if (liveGapMs > maxGapMs) maxGapMs = liveGapMs
  }
  return { underruns, maxGapMs }
}
