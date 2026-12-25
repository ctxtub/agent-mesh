// 助理网页实时语音运行层：
// WebSocket、24 kHz 放音、整页共用 AudioContext、
// iOS 锁屏检测、健康检查与手机半双工；所有宿主 API 均可注入以便假 WebSocket 单测。
import { holdPage } from '../../lib/page-busy.js'
import { captureVoice } from './voice-capture.js'
import {
  appendToolTranscript,
  appendTranscript,
  buildVoiceWsUrl,
  closeTranscript,
  computeVoiceStatus,
  createInitialVoiceState,
  createVoicePlaybackState,
  decodeVoiceFrame,
  encodeVoiceFrame,
  flushVoicePlaybackBuffer,
  getVoicePlaybackStats,
  interruptVoicePlaybackBuffer,
  isMobileDevice,
  isVoiceActive,
  pushVoicePlaybackChunk,
  resolveBargeIn,
  resolveEndedNotice,
  VOICE_CAPTURE_STALL_MS,
  VOICE_DOWN_RATE,
  VOICE_ECHO_TAIL_MS,
  VOICE_END_REASONS,
  VOICE_ENDED_KEEP_MS,
  VOICE_PING_MS,
  VOICE_SERVER_IDLE_MS,
  VOICE_SUSPEND_GRACE_MS,
  VOICE_TEXT_AUDIO_PAUSED,
  VOICE_TEXT_AUDIO_STUCK,
  VOICE_TEXT_LINK_LOST,
  VOICE_TEXT_MIC_LOST,
  VOICE_TEXT_MIC_OPEN_FAILED,
  VOICE_TEXT_UNSUPPORTED_BROWSER,
  voiceBase64ToFloat32,
  voiceInt16ToBase64,
  voiceMicErrorText,
} from './voice-model.js'

export function createVoiceController(deps = {}) {
  const getWindow = () => deps.window ?? (typeof window !== 'undefined' ? window : null)
  const getDocument = () => deps.document ?? (typeof document !== 'undefined' ? document : null)
  const getNavigator = () => deps.navigator ?? (typeof navigator !== 'undefined' ? navigator : null)
  const getLocation = () => deps.location ?? (typeof location !== 'undefined' ? location : null)
  const getAudioContextCtor = () => {
    if (deps.AudioContext !== undefined) return deps.AudioContext
    const win = getWindow()
    return win?.AudioContext || win?.webkitAudioContext || null
  }
  const getAudioWorkletNodeCtor = () => {
    if (deps.AudioWorkletNode !== undefined) return deps.AudioWorkletNode
    return typeof AudioWorkletNode !== 'undefined' ? AudioWorkletNode : null
  }
  const getWebSocketCtor = () => deps.WebSocket ?? (typeof WebSocket !== 'undefined' ? WebSocket : null)
  const getUrlApi = () => deps.URL ?? (typeof URL !== 'undefined' ? URL : null)
  const getBlobCtor = () => deps.Blob ?? (typeof Blob !== 'undefined' ? Blob : null)
  const now = deps.now ?? (() => Date.now())
  const setTimeoutFn = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearTimeoutFn = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id))
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms))
  const clearIntervalFn = deps.clearInterval ?? ((id) => globalThis.clearInterval(id))
  const wakeCheckDelayMs = deps.wakeCheckDelayMs ?? 300
  const wakeWaitMs = deps.wakeWaitMs ?? 1500
  const endedKeepMs = deps.endedKeepMs ?? VOICE_ENDED_KEEP_MS
  const pingMs = deps.pingMs ?? VOICE_PING_MS
  const serverIdleMs = deps.serverIdleMs ?? VOICE_SERVER_IDLE_MS
  const captureStallMs = deps.captureStallMs ?? VOICE_CAPTURE_STALL_MS
  const suspendGraceMs = deps.suspendGraceMs ?? VOICE_SUSPEND_GRACE_MS
  const echoTailMs = deps.echoTailMs ?? VOICE_ECHO_TAIL_MS

  const listeners = new Set()
  const endedListeners = new Set()
  let call = null
  // 整个页面共用一个 AudioContext：iOS 上反复新建、关闭容易拿到被系统挂起的实例
  let sharedCtx = null
  let noticeTimer = null
  let disposed = false
  let seq = 0
  let state = createInitialVoiceState()

  function nextId() {
    seq += 1
    return seq
  }

  function emit() {
    for (const fn of Array.from(listeners)) {
      try {
        fn(state)
      } catch {
        // 订阅者异常不影响通话
      }
    }
  }

  function emitEnded(info) {
    for (const fn of Array.from(endedListeners)) {
      try {
        fn(info)
      } catch {
        // 忽略订阅者异常
      }
    }
  }

  function patch(p) {
    state = { ...state, ...p }
    emit()
  }

  function clearNoticeTimer() {
    if (noticeTimer !== null) {
      clearTimeoutFn(noticeTimer)
      noticeTimer = null
    }
  }

  function scheduleEndedReset() {
    clearNoticeTimer()
    if (disposed) return
    noticeTimer = setTimeoutFn(() => {
      noticeTimer = null
      if (state.status === 'ended') {
        patch({
          status: 'idle',
          notice: '',
          noticeKind: '',
          lastTool: '',
          transcript: [],
          startedAt: 0,
          endedAt: 0,
        })
      }
    }, endedKeepMs)
  }

  function recompute() {
    if (!call || !isVoiceActive(state.status)) return
    const status = computeVoiceStatus({
      active: true,
      ready: call.ready,
      playing: call.playing,
      muted: state.muted,
      thinking: call.thinking,
    })
    if (status !== state.status) patch({ status })
  }

  function stopAllPlayback(c) {
    for (const src of Array.from(c.sources)) {
      try {
        src.onended = null
        src.stop()
      } catch {
        // 已停止
      }
    }
    c.sources.clear()
    if (c.playing > 0) c.echoUntil = now() + echoTailMs
    c.playing = 0
    c.playback = interruptVoicePlaybackBuffer(c.playback)
    if (c.early) c.early = []
  }

  function releaseCall(c) {
    if (!c) return
    c.released = true
    if (c.healthTimer !== null) {
      clearIntervalFn(c.healthTimer)
      c.healthTimer = null
    }
    if (c.graceTimer !== null) {
      clearTimeoutFn(c.graceTimer)
      c.graceTimer = null
    }
    try {
      const doc = getDocument()
      if (c.onVisible && doc?.removeEventListener) doc.removeEventListener('visibilitychange', c.onVisible)
    } catch {
      // 忽略
    }
    try {
      if (c.ctx) c.ctx.onstatechange = null
    } catch {
      // 忽略
    }
    try {
      c.stopCapture?.()
    } catch {
      // 忽略
    }
    try {
      for (const track of c.stream?.getTracks?.() ?? []) {
        track.onended = null
        track.onmute = null
        track.onunmute = null
        track.stop?.()
      }
    } catch {
      // 忽略
    }
    stopAllPlayback(c)
    // 坏掉的 AudioContext 不再复用；好的留给下一通
    if (c.ctx && c.ctx === sharedCtx) {
      if (c.ctx.state !== 'running') {
        sharedCtx = null
        try {
          if (c.ctx.state !== 'closed') void Promise.resolve(c.ctx.close?.()).catch(() => {})
        } catch {
          // 忽略
        }
      } else {
        try {
          void Promise.resolve(c.ctx.suspend?.()).catch(() => {})
        } catch {
          // 忽略
        }
      }
    }
    try {
      if (c.ws) {
        c.ws.onopen = null
        c.ws.onmessage = null
        c.ws.onerror = null
        c.ws.onclose = null
        if (c.ws.readyState === 0 || c.ws.readyState === 1) c.ws.close?.()
      }
    } catch {
      // 忽略
    }
  }

  function finish(text, kind) {
    const c = call
    if (!c) return
    call = null
    releaseCall(c)
    // 非正常结束（麦克风丢失、声音通道中断、断线）后不再复用这个 AudioContext，下一通在点击时新建
    if (kind === 'error' && c.ctx && c.ctx === sharedCtx) {
      sharedCtx = null
      try {
        if (c.ctx.state !== 'closed') void Promise.resolve(c.ctx.close?.()).catch(() => {})
      } catch {
        // 忽略
      }
    }
    const transcript = closeTranscript(state.transcript)
    patch({
      status: 'ended',
      endedAt: now(),
      expanded: false,
      muted: false,
      running: 0,
      transcript,
      notice: text,
      noticeKind: kind,
    })
    scheduleEndedReset()
    emitEnded({ notice: text, noticeKind: kind, hadReady: c.ready })
  }

  function failWithoutCall(text) {
    const t = now()
    patch({
      status: 'ended',
      startedAt: t,
      endedAt: t,
      transcript: [],
      lastTool: '',
      expanded: false,
      muted: false,
      running: 0,
      notice: text,
      noticeKind: 'error',
    })
    scheduleEndedReset()
  }

  function schedulePlayback(c, emit) {
    const ctx2 = c.ctx
    if (!ctx2 || c.released || !emit || emit.samples.length === 0) return
    const buf = ctx2.createBuffer(1, emit.samples.length, VOICE_DOWN_RATE)
    buf.copyToChannel(emit.samples, 0)
    const src = ctx2.createBufferSource()
    src.buffer = buf
    src.connect(ctx2.destination)
    src.start(emit.startAt)
    c.clickToVoiceMs ??= Math.round(now() - c.clickedAt + (emit.startAt - ctx2.currentTime) * 1000)
    c.sources.add(src)
    c.playing = c.sources.size
    c.thinking = false
    src.onended = () => {
      c.sources.delete(src)
      c.playing = c.sources.size
      if (c.playing === 0) c.echoUntil = now() + echoTailMs
      if (c === call) recompute()
    }
    if (ctx2.state === 'suspended') void Promise.resolve(ctx2.resume?.()).catch(() => {})
  }

  function playChunk(c, b64) {
    const ctx2 = c.ctx
    if (!ctx2 || c.released) return
    if (c.early) {
      c.early.push(b64)
      return
    }
    const f32 = voiceBase64ToFloat32(b64)
    if (f32.length === 0) return
    const { state: nextPlayback, emit } = pushVoicePlaybackChunk(c.playback, f32, ctx2.currentTime)
    c.playback = nextPlayback
    if (emit) schedulePlayback(c, emit)
    else if (ctx2.state === 'suspended') void Promise.resolve(ctx2.resume?.()).catch(() => {})
  }

  function flushPlayback(c) {
    const ctx2 = c.ctx
    if (!ctx2 || c.released) return
    if (c.early) {
      c.early.push(null)
      return
    }
    const { state: nextPlayback, emit } = flushVoicePlaybackBuffer(c.playback, ctx2.currentTime)
    c.playback = nextPlayback
    if (emit) schedulePlayback(c, emit)
  }

  /** 声音通道就绪：把提前到的声音按顺序放出来，null 是一轮的结尾。 */
  function openPlayback(c) {
    const early = c.early ?? []
    c.early = null
    for (const b64 of early) {
      if (b64 === null) flushPlayback(c)
      else playChunk(c, b64)
    }
    recompute()
  }

  /** 上报给控制台记日志的放音情况。 */
  function playbackReport(c) {
    const nowSec = c.playback.gapStartSec !== null ? c.ctx?.currentTime : undefined
    const { underruns, maxGapMs } = getVoicePlaybackStats(c.playback, nowSec)
    return { underruns, maxGapMs, ...(c.clickToVoiceMs === null ? {} : { clickToVoiceMs: c.clickToVoiceMs }) }
  }

  function sendHangup(c) {
    send(c, { type: 'hangup', ...playbackReport(c) })
  }

  function send(c, obj) {
    try {
      if (c.ws && c.ws.readyState === 1) c.ws.send(encodeVoiceFrame(obj))
    } catch {
      // 连接异常由 onclose 处理
    }
  }

  function onFrame(c, msg) {
    c.lastServerMs = now()
    switch (msg.type) {
      case 'pong':
        break
      case 'ready': {
        c.ready = true
        const mobile = isMobileDevice(getNavigator())
        c.bargeIn = resolveBargeIn(msg.bargeIn, mobile)
        send(c, { type: 'duplex', device: mobile ? 'mobile' : 'desktop', duplex: c.bargeIn ? 'full' : 'half' })
        if (c.pendingMuteSync) send(c, { type: 'mute', muted: true })
        recompute()
        break
      }
      case 'audio':
        if (typeof msg.data === 'string') playChunk(c, msg.data)
        recompute()
        break
      case 'interrupted':
        stopAllPlayback(c)
        c.thinking = false
        recompute()
        break
      case 'in_text': {
        const transcript = appendTranscript(state.transcript, 'in', String(msg.text ?? ''), nextId)
        c.thinking = true
        patch({ transcript })
        recompute()
        break
      }
      case 'out_text': {
        const transcript = appendTranscript(state.transcript, 'out', String(msg.text ?? ''), nextId)
        patch({ transcript })
        break
      }
      case 'turn_complete': {
        flushPlayback(c)
        const transcript = closeTranscript(state.transcript)
        c.thinking = false
        patch({ transcript })
        recompute()
        break
      }
      case 'tool': {
        const summary = String(msg.summary || msg.name || '')
        const transcript = summary ? appendToolTranscript(state.transcript, summary, nextId) : state.transcript
        patch({ transcript, lastTool: summary })
        break
      }
      case 'tasks':
        patch({ running: Number(msg.running) || 0 })
        break
      case 'error':
        c.lastError = String(msg.message || msg.code || '未知错误')
        break
      case 'ended': {
        const { notice, noticeKind } = resolveEndedNotice(msg.reason, c.lastError)
        finish(notice, noticeKind)
        break
      }
      default:
        break
    }
  }

  function noteChunk(c) {
    c.lastChunkMs = now()
    c.gotChunk = true
  }

  // 等 AudioContext 真正跑起来：state 是 running 还不够，iOS 上被打断过的实例会报 running 但时钟不走、不出声也不采音
  async function waitRunning(ctx2, ms) {
    if (ctx2.state !== 'running') {
      try {
        await Promise.race([Promise.resolve(ctx2.resume?.()), new Promise((r) => setTimeoutFn(r, ms))])
      } catch {
        // 忽略
      }
      if (ctx2.state !== 'running') return false
    }
    const t0 = ctx2.currentTime
    await new Promise((r) => setTimeoutFn(r, wakeCheckDelayMs))
    return ctx2.state === 'running' && ctx2.currentTime > t0
  }

  // 通话中的健康检查：连接、采集、AudioContext 任何一个坏了就结束通话，不让页面假装在听
  function checkHealth(c) {
    if (c.released || call !== c) return
    const t = now()
    const track = c.stream?.getAudioTracks?.()[0]
    if (track && track.readyState === 'ended') {
      finish(VOICE_TEXT_MIC_LOST, 'error')
      return
    }
    if (c.ws && c.ws.readyState > 1) {
      finish(c.lastError || VOICE_TEXT_LINK_LOST, 'error')
      return
    }
    if (c.ready && t - c.lastServerMs > serverIdleMs) {
      finish(VOICE_TEXT_LINK_LOST, 'error')
      return
    }
    if (c.ctx.state !== 'running') void Promise.resolve(c.ctx.resume?.()).catch(() => {})
    if (c.ready && t - c.lastChunkMs > captureStallMs) {
      finish(c.gotChunk ? VOICE_TEXT_AUDIO_PAUSED : VOICE_TEXT_AUDIO_STUCK, 'error')
      return
    }
    send(c, { type: 'ping', ...playbackReport(c) })
  }

  // 麦克风静音 / AudioContext 挂起：先给一点时间自己恢复，恢复不了就结束
  function armGrace(c, text) {
    if (c.graceTimer !== null) return
    c.graceTimer = setTimeoutFn(() => {
      c.graceTimer = null
      if (c.released || call !== c) return
      const track = c.stream?.getAudioTracks?.()[0]
      if (track && (track.readyState === 'ended' || track.muted)) finish(VOICE_TEXT_MIC_LOST, 'error')
      else if (c.ctx.state !== 'running') finish(text, 'error')
    }, suspendGraceMs)
  }

  function watchCall(c) {
    const track = c.stream?.getAudioTracks?.()[0]
    if (track) {
      track.onended = () => {
        if (call === c) finish(VOICE_TEXT_MIC_LOST, 'error')
      }
      track.onmute = () => {
        if (call === c) armGrace(c, VOICE_TEXT_MIC_LOST)
      }
    }
    c.ctx.onstatechange = () => {
      if (call !== c || c.ctx.state === 'running') return
      void Promise.resolve(c.ctx.resume?.()).catch(() => {})
      armGrace(c, VOICE_TEXT_AUDIO_PAUSED)
    }
    const doc = getDocument()
    if (doc?.addEventListener) {
      c.onVisible = () => {
        if (doc.visibilityState === 'visible') checkHealth(c)
      }
      doc.addEventListener('visibilitychange', c.onVisible)
    }
    c.healthTimer = setIntervalFn(() => checkHealth(c), pingMs)
  }

  function onMicChunk(c, int16) {
    if (c.released) return
    noteChunk(c)
    if (!c.ready || state.muted) return
    // 半双工：助手在说话时送同样长度的静音，模型的语音检测照常走，但听不到自己的回声
    const payload = !c.bargeIn && (c.playing > 0 || now() < c.echoUntil) ? new Int16Array(int16.length) : int16
    send(c, { type: 'audio', data: voiceInt16ToBase64(payload) })
  }

  function resumeAudio(AC) {
    if (!sharedCtx || sharedCtx.state === 'closed') sharedCtx = new AC()
    if (sharedCtx.state !== 'running') void Promise.resolve(sharedCtx.resume?.()).catch(() => {})
    return sharedCtx
  }

  function wakeAudio() {
    const AC = getAudioContextCtor()
    if (!AC) return
    try {
      resumeAudio(AC)
    } catch {
      // 没有可用的声音通道
    }
  }

  async function start() {
    if (disposed || isVoiceActive(state.status)) return
    clearNoticeTimer()
    const AC = getAudioContextCtor()
    const nav = getNavigator()
    const WsCtor = getWebSocketCtor()
    if (!AC || !nav?.mediaDevices?.getUserMedia || !WsCtor) {
      failWithoutCall(VOICE_TEXT_UNSUPPORTED_BROWSER)
      return
    }
    const startTs = now()
    const c = {
      ready: false,
      thinking: false,
      released: false,
      playing: 0,
      playback: createVoicePlaybackState(),
      // 声音通道就绪前到的音频；就绪后是 null，直接播放
      early: [],
      sources: new Set(),
      ws: null,
      stream: null,
      ctx: null,
      stopCapture: null,
      lastError: '',
      pendingMuteSync: false,
      healthTimer: null,
      graceTimer: null,
      onVisible: null,
      clickedAt: startTs,
      clickToVoiceMs: null,
      lastServerMs: startTs,
      lastChunkMs: startTs,
      echoUntil: 0,
      gotChunk: false,
      bargeIn: true,
    }
    call = c
    state = {
      status: 'connecting',
      startedAt: startTs,
      endedAt: 0,
      muted: false,
      transcript: [],
      running: 0,
      lastTool: '',
      notice: '',
      noticeKind: '',
      expanded: true,
    }
    emit()

    try {
      // 在点击手势内创建 / 唤醒 AudioContext，避免被自动播放策略挂起；采集和放音共用
      c.ctx = resumeAudio(AC)
      // 连控制台和要麦克风同时进行；两样都好了才拨号，用户不给麦克风就不占通话额度
      const mic = nav.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      })
      connect(c, WsCtor)
      const stream = await mic
      if (c.released) {
        for (const track of stream?.getTracks?.() ?? []) track.stop?.()
        return
      }
      c.stream = stream
    } catch (err) {
      if (call === c) finish(voiceMicErrorText(err), 'error')
      return
    }
    dial(c)

    // 锁屏回来后旧的 AudioContext 可能一直挂着：换一个新的再试
    if (!(await waitRunning(c.ctx, wakeWaitMs))) {
      if (c.released || call !== c) return
      try {
        void Promise.resolve(c.ctx.close?.()).catch(() => {})
      } catch {
        // 忽略
      }
      sharedCtx = new AC()
      c.ctx = sharedCtx
      if (!(await waitRunning(c.ctx, wakeWaitMs))) {
        if (call === c) finish(VOICE_TEXT_AUDIO_STUCK, 'error')
        return
      }
    }
    if (c.released || call !== c) return

    const track = c.stream?.getAudioTracks?.()[0]
    if (!track || track.readyState === 'ended') {
      finish(VOICE_TEXT_MIC_OPEN_FAILED, 'error')
      return
    }

    let stopCapture
    try {
      stopCapture = await captureVoice({
        ctx: c.ctx,
        stream: c.stream,
        onChunk: (int16) => onMicChunk(c, int16),
        AudioWorkletNode: getAudioWorkletNodeCtor(),
        URL: getUrlApi(),
        Blob: getBlobCtor(),
      })
    } catch (err) {
      if (call === c) finish(err?.message ? `音频采集初始化失败：${err.message}` : '音频采集初始化失败', 'error')
      return
    }
    if (c.released || call !== c) {
      stopCapture()
      return
    }
    c.stopCapture = stopCapture

    watchCall(c)
    openPlayback(c)
  }

  /** 连上控制台的语音服务。 */
  function connect(c, WsCtor) {
    let ws
    try {
      ws = new WsCtor(buildVoiceWsUrl(getLocation()))
    } catch (err) {
      finish(err?.message ? String(err.message) : '无法连接语音服务', 'error')
      return
    }
    c.ws = ws
    ws.onopen = () => dial(c)
    ws.onmessage = (ev) => {
      if (call !== c || typeof ev?.data !== 'string') return
      const msg = decodeVoiceFrame(ev.data)
      if (msg) {
        try {
          onFrame(c, msg)
        } catch {
          // 单帧处理失败不拖垮通话
        }
      }
    }
    ws.onerror = () => {
      // 紧随其后会有 close
    }
    ws.onclose = (ev) => {
      if (call !== c) return
      const codeText = ev?.code ? `（${ev.code}${ev.reason ? ` ${ev.reason}` : ''}）` : ''
      finish(c.lastError || (c.ready ? VOICE_TEXT_LINK_LOST : `无法连接语音服务${codeText}`), 'error')
    }
  }

  /** 麦克风和连接都好了就拨号；连接那边和麦克风这边各调一次，后到的那次生效。 */
  function dial(c) {
    if (call === c && c.stream && c.ws?.readyState === 1) send(c, { type: 'start' })
  }

  function hangup() {
    const c = call
    if (!c) return
    sendHangup(c)
    finish(VOICE_END_REASONS.hangup, 'info')
  }

  function setMuted(muted) {
    const c = call
    if (!c || !isVoiceActive(state.status)) return
    const m = Boolean(muted)
    if (m === state.muted) return
    state = { ...state, muted: m }
    if (c.ready) send(c, { type: 'mute', muted: m })
    else c.pendingMuteSync = m
    emit()
    recompute()
  }

  function setExpanded(v) {
    const next = Boolean(v)
    if (next !== state.expanded) patch({ expanded: next })
  }

  function subscribe(fn) {
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }

  function onEnded(fn) {
    endedListeners.add(fn)
    return () => {
      endedListeners.delete(fn)
    }
  }

  function dispose() {
    disposed = true
    const c = call
    if (c) {
      sendHangup(c)
      call = null
      releaseCall(c)
    }
    if (sharedCtx) {
      try {
        if (sharedCtx.state !== 'closed') void Promise.resolve(sharedCtx.close?.()).catch(() => {})
      } catch {
        // 忽略
      }
      sharedCtx = null
    }
    clearNoticeTimer()
    listeners.clear()
    endedListeners.clear()
  }

  return {
    start,
    hangup,
    setMuted,
    setExpanded,
    subscribe,
    onEnded,
    getState: () => state,
    wakeAudio,
    audioContext: () => sharedCtx,
    dispose,
  }
}

const voiceController = createVoiceController()
// 通话中不自动刷新页面，也不自动跳去登录
holdPage(() => isVoiceActive(voiceController.getState().status))

export const getVoiceSnapshot = () => voiceController.getState()
export const subscribeVoice = (listener) => voiceController.subscribe(listener)
export const onVoiceEnded = (listener) => voiceController.onEnded(listener)
export const startVoiceCall = (options) => voiceController.start(options)
export const hangupVoiceCall = () => voiceController.hangup()
export const setVoiceMuted = (muted) => voiceController.setMuted(muted)
export const setVoiceExpanded = (expanded) => voiceController.setExpanded(expanded)
export const wakeVoiceAudio = () => voiceController.wakeAudio()
