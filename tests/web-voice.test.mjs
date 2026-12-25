// provenance: synthetic — 网页语音用例的 WebSocket、WebAudio 与设置数据。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { normalizeSettingsPanel, voiceBargeInLabel } from '../apps/web/src/features/assistant/assistant-panels-model.js'
import { createVoiceController } from '../apps/web/src/features/assistant/voice.js'
import {
  appendToolTranscript,
  appendTranscript,
  buildVoiceWsUrl,
  closeTranscript,
  computeVoiceStatus,
  createVoicePlaybackState,
  decodeVoiceFrame,
  encodeVoiceFrame,
  flushVoicePlaybackBuffer,
  getVoicePlaybackStats,
  interruptVoicePlaybackBuffer,
  isMobileDevice,
  isVoiceActive,
  makeVoiceResampler,
  pushVoicePlaybackChunk,
  resolveBargeIn,
  resolveEndedNotice,
  VOICE_DOWN_RATE,
  VOICE_END_REASONS,
  VOICE_FADE_MS,
  VOICE_PLAYBACK_DEFAULTS,
  VOICE_PREBUFFER_MS,
  VOICE_REBUFFER_MS,
  VOICE_SCHEDULE_LEAD_MS,
  VOICE_TEXT_AUDIO_PAUSED,
  VOICE_TEXT_LINK_LOST,
  VOICE_TEXT_MIC_LOST,
  VOICE_TRANSCRIPT_LIMIT,
  VOICE_UP_CHUNK,
  VOICE_UP_RATE,
  voiceBase64ToFloat32,
  voiceBytesToBase64,
  voiceEntry,
  voiceInt16ToBase64,
  voiceMicErrorText,
  voiceSummaryText,
} from '../apps/web/src/features/assistant/voice-model.js'

function createFakeAudioEnv({ sampleRate = 48000, stuckFirstContext = false, useWorklet = true } = {}) {
  const contexts = []
  const workletNodes = []
  const scriptProcs = []

  class FakeAudioContext {
    constructor() {
      this.index = contexts.length
      this.sampleRate = sampleRate
      this.state = 'suspended'
      this._time = 0
      this._manualClock = false
      this._clockStuck = stuckFirstContext && this.index === 0
      this.closed = false
      this.suspended = 0
      this.resumed = 0
      this.onstatechange = null
      this.destination = { kind: 'destination' }
      this.sources = []
      this.audioWorklet = useWorklet
        ? {
            modules: [],
            async addModule(url) {
              this.modules.push(url)
            },
          }
        : null
      contexts.push(this)
    }

    get currentTime() {
      if (!this._manualClock && this.state === 'running' && !this._clockStuck) {
        this._time += 0.05
      }
      return this._time
    }

    async resume() {
      this.resumed += 1
      if (!this.closed) this.state = 'running'
    }

    async suspend() {
      this.suspended += 1
      if (!this.closed) this.state = 'suspended'
    }

    async close() {
      this.closed = true
      this.state = 'closed'
    }

    createMediaStreamSource(stream) {
      return {
        stream,
        connected: [],
        connect(n) {
          this.connected.push(n)
        },
        disconnect() {},
      }
    }

    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} }
    }

    createBuffer(channels, length, rate) {
      const data = new Float32Array(length)
      return {
        channels,
        length,
        sampleRate: rate,
        duration: length / rate,
        data,
        copyToChannel(src) {
          data.set(src)
        },
      }
    }

    createBufferSource() {
      const src = {
        buffer: null,
        startedAt: null,
        stopped: false,
        onended: null,
        connect() {},
        start(when) {
          this.startedAt = when
        },
        stop() {
          this.stopped = true
        },
        finish() {
          this.onended?.()
        },
      }
      this.sources.push(src)
      return src
    }

    createScriptProcessor(bufferSize, inputs, outputs) {
      const proc = {
        bufferSize,
        inputs,
        outputs,
        onaudioprocess: null,
        connect() {},
        disconnect() {},
      }
      scriptProcs.push(proc)
      return proc
    }
  }

  class FakeAudioWorkletNode {
    constructor(ctx, name) {
      this.ctx = ctx
      this.name = name
      this.port = { onmessage: null }
      workletNodes.push(this)
    }
    connect() {}
    disconnect() {}
    emitInt16(int16) {
      this.port.onmessage?.({ data: int16.buffer.slice(int16.byteOffset, int16.byteOffset + int16.byteLength) })
    }
  }

  return {
    FakeAudioContext,
    FakeAudioWorkletNode: useWorklet ? FakeAudioWorkletNode : null,
    contexts,
    workletNodes,
    scriptProcs,
  }
}

function createFakeWsEnv() {
  const sockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closed = false
      this.onopen = null
      this.onmessage = null
      this.onerror = null
      this.onclose = null
      sockets.push(this)
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    send(data) {
      this.sent.push(JSON.parse(data))
    }
    receive(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) })
    }
    close(code = 1000, reason = '') {
      this.readyState = 3
      this.closed = true
      this.onclose?.({ code, reason })
    }
  }
  return { FakeWebSocket, sockets }
}

function createFakeStream() {
  const track = {
    readyState: 'live',
    muted: false,
    stopped: false,
    onended: null,
    onmute: null,
    onunmute: null,
    stop() {
      this.stopped = true
      this.readyState = 'ended'
    },
  }
  return {
    track,
    stream: {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    },
  }
}

test('buildVoiceWsUrl 由页面地址推出 ws(s) 地址，路径固定为 /ws/voice', () => {
  assert.equal(buildVoiceWsUrl({ protocol: 'https:', host: 'mesh.example.com', pathname: '/' }), 'wss://mesh.example.com/ws/voice')
  assert.equal(buildVoiceWsUrl({ protocol: 'http:', host: '127.0.0.1:9910', pathname: '/' }), 'ws://127.0.0.1:9910/ws/voice')
  assert.equal(buildVoiceWsUrl({ protocol: 'http:', host: '[::1]:9910', pathname: '/sub/dir/' }), 'ws://[::1]:9910/ws/voice')
})

test('帧编解码、PCM base64 往返与重采样', () => {
  for (const type of ['start', 'audio', 'mute', 'duplex', 'hangup', 'ping']) {
    const encoded = encodeVoiceFrame({ type })
    assert.deepEqual(decodeVoiceFrame(encoded), { type })
  }
  assert.throws(() => encodeVoiceFrame({ type: 'unknown' }), TypeError)
  assert.equal(decodeVoiceFrame(''), null)
  assert.equal(decodeVoiceFrame('{bad'), null)
  assert.equal(decodeVoiceFrame('[]'), null)
  assert.equal(decodeVoiceFrame('{}'), null)

  const pcm = new Int16Array([0, 16384, -16384, 32767, -32768])
  const b64 = voiceInt16ToBase64(pcm)
  assert.equal(b64, voiceBytesToBase64(new Uint8Array(pcm.buffer)))
  const f32 = voiceBase64ToFloat32(b64)
  assert.equal(f32.length, 5)
  assert.equal(f32[0], 0)
  assert.ok(Math.abs(f32[1] - 0.5) < 1e-4)
  assert.ok(Math.abs(f32[2] + 0.5) < 1e-4)
  assert.ok(Math.abs(f32[3] - 32767 / 32768) < 1e-4)
  assert.equal(f32[4], -1)
  assert.equal(voiceBase64ToFloat32('').length, 0)

  // 48 kHz -> 16 kHz 重采样，每三个输入点出一个，攒够一帧（40 ms）发射，超幅值裁剪到 [-1, 1]
  const chunks = []
  const push = makeVoiceResampler(48000, VOICE_UP_RATE, VOICE_UP_CHUNK, (c) => chunks.push(c))
  const frame = VOICE_UP_CHUNK * 3
  const input = new Float32Array(frame * 2)
  input.fill(0.5, 0, frame)
  input.fill(-2.0, frame)
  push(input.subarray(0, frame))
  push(input.subarray(frame))
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].length, VOICE_UP_CHUNK)
  assert.ok(Math.abs(chunks[0][10] - Math.trunc(0.5 * 0x7fff)) <= 1)
  assert.equal(chunks[1][100], -32768)
})

test('状态机、字幕合并、设备识别与错误文案', () => {
  assert.equal(isVoiceActive('idle'), false)
  assert.equal(isVoiceActive('ended'), false)
  assert.equal(isVoiceActive('listening'), true)

  assert.equal(computeVoiceStatus({ active: false, ready: true, playing: 0, muted: false, thinking: false }), 'idle')
  assert.equal(computeVoiceStatus({ active: true, ready: false, playing: 0, muted: false, thinking: false }), 'connecting')
  assert.equal(computeVoiceStatus({ active: true, ready: true, playing: 1, muted: true, thinking: true }), 'speaking')
  assert.equal(computeVoiceStatus({ active: true, ready: true, playing: 0, muted: true, thinking: true }), 'muted')
  assert.equal(computeVoiceStatus({ active: true, ready: true, playing: 0, muted: false, thinking: true }), 'thinking')
  assert.equal(computeVoiceStatus({ active: true, ready: true, playing: 0, muted: false, thinking: false }), 'listening')

  assert.equal(isMobileDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)' }), true)
  assert.equal(isMobileDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 }), true)
  assert.equal(isMobileDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 0 }), false)
  assert.equal(resolveBargeIn('auto', false), true)
  assert.equal(resolveBargeIn('auto', true), false)
  assert.equal(resolveBargeIn('on', true), true)
  assert.equal(resolveBargeIn('off', false), false)

  assert.match(voiceMicErrorText({ name: 'NotAllowedError' }), /麦克风权限被拒绝/)
  assert.match(voiceMicErrorText({ name: 'NotFoundError' }), /没有找到可用/)
  assert.match(voiceMicErrorText({ name: 'NotReadableError' }), /其他程序占用/)
  assert.equal(voiceMicErrorText({ message: 'boom' }), '无法打开麦克风：boom')

  let id = 0
  const nextId = () => ++id
  let list = []
  list = appendTranscript(list, 'in', '帮我', nextId)
  list = appendTranscript(list, 'in', '查一下', nextId)
  assert.equal(list.length, 1)
  assert.equal(list[0].text, '帮我查一下')
  list = appendToolTranscript(list, '查询任务列表', nextId)
  assert.equal(list.length, 2)
  assert.equal(list[0].closed, true)
  assert.equal(list[1].role, 'tool')
  list = appendTranscript(list, 'out', '当前没有在途任务。', nextId)
  list = closeTranscript(list)
  assert.equal(list.length, 3)
  assert.equal(list[2].closed, true)

  assert.equal(voiceSummaryText({ status: 'listening', transcript: list }), '助手：当前没有在途任务。')
  assert.equal(voiceSummaryText({ status: 'listening', transcript: [] }), '')
  assert.equal(voiceSummaryText({ status: 'ended', notice: '已挂断', transcript: list }), '已挂断')

  // 超出上限截断最早条目
  let capped = []
  for (let i = 0; i < VOICE_TRANSCRIPT_LIMIT + 5; i += 1) {
    capped = appendToolTranscript(capped, `t-${i}`, nextId)
  }
  assert.equal(capped.length, VOICE_TRANSCRIPT_LIMIT)
  assert.equal(capped[0].text, 't-5')

  assert.deepEqual(resolveEndedNotice('hangup'), { notice: VOICE_END_REASONS.hangup, noticeKind: 'info' })
  assert.deepEqual(resolveEndedNotice('busy'), { notice: VOICE_END_REASONS.busy, noticeKind: 'error' })
  assert.deepEqual(resolveEndedNotice('error', '上游超时'), { notice: '上游超时', noticeKind: 'error' })
})

test('运行层：假 WebSocket 全双工完整通话、字幕/工具、放音打断、静音与挂断', async () => {
  const audio = createFakeAudioEnv({ sampleRate: 48000, useWorklet: true })
  const wsEnv = createFakeWsEnv()
  const { stream } = createFakeStream()
  let clock = 1000
  let endedEvent = null

  const ctrl = createVoiceController({
    AudioContext: audio.FakeAudioContext,
    AudioWorkletNode: audio.FakeAudioWorkletNode,
    WebSocket: wsEnv.FakeWebSocket,
    URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
    Blob: class FakeBlob {
      constructor(parts) {
        this.parts = parts
      }
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      maxTouchPoints: 0,
      mediaDevices: { getUserMedia: async () => stream },
    },
    location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    now: () => clock,
    wakeCheckDelayMs: 0,
    wakeWaitMs: 50,
    endedKeepMs: 5000,
    pingMs: 60000,
  })

  ctrl.onEnded((ev) => {
    endedEvent = ev
  })

  await ctrl.start()
  assert.equal(wsEnv.sockets.length, 1)
  const ws = wsEnv.sockets[0]
  assert.equal(ws.url, 'wss://mesh.example.com/ws/voice')
  assert.equal(ctrl.getState().status, 'connecting')

  // 预静音并在 ready 后同步
  ctrl.setMuted(true)
  ws.open()
  assert.deepEqual(ws.sent[0], { type: 'start' })

  ws.receive({ type: 'ready', bargeIn: 'auto' })
  assert.deepEqual(ws.sent[1], { type: 'duplex', device: 'desktop', duplex: 'full' })
  assert.deepEqual(ws.sent[2], { type: 'mute', muted: true })
  assert.equal(ctrl.getState().status, 'muted')

  // 静音期间采集音频不上行
  audio.workletNodes[0].emitInt16(new Int16Array([1000, -1000]))
  assert.equal(ws.sent.length, 3)

  // 取消静音后采集上行音频
  ctrl.setMuted(false)
  assert.deepEqual(ws.sent[3], { type: 'mute', muted: false })
  assert.equal(ctrl.getState().status, 'listening')
  const sample = new Int16Array([1200, -1200, 3000, -3000])
  audio.workletNodes[0].emitInt16(sample)
  assert.equal(ws.sent[4].type, 'audio')
  assert.equal(ws.sent[4].data, voiceInt16ToBase64(sample))

  // 下行字幕、工具、任务计数、放音与打断
  ws.receive({ type: 'in_text', text: '看一下' })
  assert.equal(ctrl.getState().status, 'thinking')
  ws.receive({ type: 'tool', name: 'work_list', summary: '查询任务' })
  ws.receive({ type: 'tasks', running: 2 })
  assert.equal(ctrl.getState().running, 2)
  assert.equal(ctrl.getState().lastTool, '查询任务')

  // 发送 >= 280ms（7200 采样 = 300ms @ 24kHz）触发起播
  const burst300ms = new Int16Array(7200)
  burst300ms.fill(2000)
  ws.receive({ type: 'audio', data: voiceInt16ToBase64(burst300ms) })
  assert.equal(ctrl.getState().status, 'speaking')
  assert.equal(audio.contexts[0].sources.length, 1)

  ws.receive({ type: 'out_text', text: '正在处理两项任务。' })
  ws.receive({ type: 'interrupted' })
  assert.equal(audio.contexts[0].sources[0].stopped, true)
  assert.equal(ctrl.getState().status, 'listening')

  ws.receive({ type: 'turn_complete' })
  assert.deepEqual(
    ctrl.getState().transcript.map((x) => `${x.role}:${x.text}`),
    ['in:看一下', 'tool:查询任务', 'out:正在处理两项任务。'],
  )

  clock += 5000
  ctrl.hangup()
  assert.deepEqual(ws.sent.at(-1), { type: 'hangup', underruns: 0, maxGapMs: 0, clickToVoiceMs: 0 })
  assert.equal(ctrl.getState().status, 'ended')
  assert.equal(ctrl.getState().notice, '已挂断')
  assert.equal(ctrl.getState().noticeKind, 'info')
  assert.deepEqual(endedEvent, { notice: '已挂断', noticeKind: 'info', hadReady: true })
  // 正常挂断保留 sharedCtx（suspend）
  assert.equal(audio.contexts[0].closed, false)
  assert.equal(audio.contexts[0].suspended, 1)
  ctrl.dispose()
})

/** 麦克风和声音通道都由用例控制何时就绪的一通电话。 */
function dialRig({ stream = createFakeStream().stream } = {}) {
  const audio = createFakeAudioEnv()
  const wsEnv = createFakeWsEnv()
  const mic = Promise.withResolvers()
  const module = Promise.withResolvers()
  const clock = { now: 1000 }
  class SlowAudioContext extends audio.FakeAudioContext {
    constructor() {
      super()
      this.audioWorklet.addModule = () => module.promise
    }
  }
  const ctrl = createVoiceController({
    AudioContext: SlowAudioContext,
    AudioWorkletNode: audio.FakeAudioWorkletNode,
    WebSocket: wsEnv.FakeWebSocket,
    URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
    Blob: class FakeBlob {},
    navigator: { userAgent: 'Desktop', mediaDevices: { getUserMedia: () => mic.promise } },
    location: { protocol: 'https:', host: 'mesh.example', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    now: () => clock.now,
    wakeCheckDelayMs: 0,
    pingMs: 60000,
  })
  return { ctrl, audio, sockets: wsEnv.sockets, mic, module, clock, stream, settle: () => new Promise((r) => setTimeout(r, 5)) }
}

test('拨打：点下去就同时连控制台和要麦克风，两样都好了才拨号；拒绝麦克风时没有拨出去', async () => {
  for (const micFirst of [true, false]) {
    const r = dialRig()
    const started = r.ctrl.start()
    const [ws] = r.sockets
    assert.ok(ws, '不等麦克风就开始连')
    const steps = [() => r.mic.resolve(r.stream), () => ws.open()]
    if (!micFirst) steps.reverse()
    steps[0]()
    await r.settle()
    assert.deepEqual(ws.sent, [])
    steps[1]()
    await r.settle()
    assert.deepEqual(ws.sent, [{ type: 'start' }])
    r.module.resolve()
    await started
    r.ctrl.dispose()
  }

  const denied = dialRig()
  const started = denied.ctrl.start()
  denied.sockets[0].open()
  denied.mic.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
  await started
  assert.deepEqual(denied.sockets[0].sent, [])
  assert.equal(denied.sockets[0].closed, true)
  assert.match(denied.ctrl.getState().notice, /麦克风权限被拒绝/)
  denied.ctrl.dispose()
})

test('拨打中挂断：晚到的麦克风立刻关掉', async () => {
  const { stream, track } = createFakeStream()
  const r = dialRig({ stream })
  const started = r.ctrl.start()
  r.ctrl.hangup()
  r.mic.resolve(stream)
  await started
  assert.equal(track.stopped, true)
  assert.equal(r.ctrl.getState().notice, '已挂断')
  r.ctrl.dispose()
})

test('声音通道就绪前到的话先存着，就绪后按顺序放出；上报点下到听见第一声用了多久', async () => {
  const r = dialRig()
  const started = r.ctrl.start()
  r.mic.resolve(r.stream)
  const [ws] = r.sockets
  ws.open()
  await r.settle()
  const pcmMs = (ms) => voiceInt16ToBase64(new Int16Array((VOICE_DOWN_RATE * ms) / 1000).fill(3000))
  ws.receive({ type: 'ready', bargeIn: 'on' })
  ws.receive({ type: 'audio', data: pcmMs(100) })
  ws.receive({ type: 'turn_complete' })
  ws.receive({ type: 'audio', data: pcmMs(300) })
  const [ctx] = r.audio.contexts
  assert.equal(ctx.sources.length, 0)
  r.clock.now += 1900
  ctx._manualClock = true
  r.module.resolve()
  await started
  assert.deepEqual(
    ctx.sources.map((src) => src.buffer.length),
    [2400, 7200],
  )
  assert.ok(ctx.sources[1].startedAt >= ctx.sources[0].startedAt + 0.1)
  assert.equal(r.ctrl.getState().status, 'speaking')
  r.ctrl.hangup()
  assert.equal(ws.sent.at(-1).clickToVoiceMs, 1950)
  r.ctrl.dispose()
})

test('运行层：手机半双工在放音与回声尾期间上行送静音，不支持 AudioWorklet 时回退 ScriptProcessor', async () => {
  const audio = createFakeAudioEnv({ sampleRate: 16000, useWorklet: false })
  const wsEnv = createFakeWsEnv()
  const { stream } = createFakeStream()
  let clock = 10_000

  const ctrl = createVoiceController({
    AudioContext: audio.FakeAudioContext,
    AudioWorkletNode: null,
    WebSocket: wsEnv.FakeWebSocket,
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      mediaDevices: { getUserMedia: async () => stream },
    },
    location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    now: () => clock,
    wakeCheckDelayMs: 0,
    wakeWaitMs: 50,
    echoTailMs: 400,
    pingMs: 60000,
  })

  await ctrl.start()
  assert.equal(audio.scriptProcs.length, 1)
  const ws = wsEnv.sockets[0]
  ws.open()
  ws.receive({ type: 'ready', bargeIn: 'auto' })
  assert.deepEqual(ws.sent[1], { type: 'duplex', device: 'mobile', duplex: 'half' })

  // 助手开始说话（300ms 达到预缓冲阈值立即排程）
  const speech = new Int16Array(7200)
  speech.fill(3000)
  ws.receive({ type: 'audio', data: voiceInt16ToBase64(speech) })
  assert.equal(ctrl.getState().status, 'speaking')

  // ScriptProcessor 送入非零音频，半双工下应发送全零静音
  const loud = new Float32Array(VOICE_UP_CHUNK + 2).fill(0.5)
  audio.scriptProcs[0].onaudioprocess({ inputBuffer: { getChannelData: () => loud } })
  const audioFrameWhileSpeaking = ws.sent.find((f) => f.type === 'audio')
  assert.ok(audioFrameWhileSpeaking)
  const decodedSilence = voiceBase64ToFloat32(audioFrameWhileSpeaking.data)
  assert.equal(decodedSilence.length, VOICE_UP_CHUNK)
  assert.equal(
    decodedSilence.every((v) => v === 0),
    true,
  )

  // 放音结束但仍在 400ms 回声尾内 -> 依然静音
  audio.contexts[0].sources[0].finish()
  clock += 200
  audio.scriptProcs[0].onaudioprocess({ inputBuffer: { getChannelData: () => loud } })
  const audioFrameInTail = ws.sent.filter((f) => f.type === 'audio')[1]
  assert.equal(
    voiceBase64ToFloat32(audioFrameInTail.data).every((v) => v === 0),
    true,
  )

  // 过了回声尾 -> 恢复真实人声上行
  clock += 300
  audio.scriptProcs[0].onaudioprocess({ inputBuffer: { getChannelData: () => loud } })
  const audioFrameAfterTail = ws.sent.filter((f) => f.type === 'audio')[2]
  assert.ok(voiceBase64ToFloat32(audioFrameAfterTail.data).some((v) => Math.abs(v) > 0.2))

  ctrl.dispose()
})

test('运行层：iOS 时钟卡死重建 AudioContext 与健康检查断线/停采/丢麦', async () => {
  const audio = createFakeAudioEnv({ sampleRate: 48000, stuckFirstContext: true, useWorklet: true })
  const wsEnv = createFakeWsEnv()
  const { stream, track } = createFakeStream()
  let clock = 1000
  let healthTick = null

  const ctrl = createVoiceController({
    AudioContext: audio.FakeAudioContext,
    AudioWorkletNode: audio.FakeAudioWorkletNode,
    WebSocket: wsEnv.FakeWebSocket,
    URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
    Blob: class FakeBlob {
      constructor(parts) {
        this.parts = parts
      }
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)',
      mediaDevices: { getUserMedia: async () => stream },
    },
    location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    now: () => clock,
    setInterval: (fn) => {
      healthTick = fn
      return 1
    },
    clearInterval: () => {
      healthTick = null
    },
    wakeCheckDelayMs: 0,
    wakeWaitMs: 50,
    serverIdleMs: 15000,
    captureStallMs: 8000,
  })

  await ctrl.start()
  // 第一个 AudioContext 时钟不走被关掉，自动换第二个成功
  assert.equal(audio.contexts.length, 2)
  assert.equal(audio.contexts[0].closed, true)
  assert.equal(audio.contexts[1].closed, false)

  const ws = wsEnv.sockets[0]
  ws.open()
  ws.receive({ type: 'ready', bargeIn: 'on' })
  // 先产出一帧表示采集通道曾经正常，再模拟停采超过 captureStallMs
  audio.workletNodes[0].emitInt16(new Int16Array([100, -100]))
  clock += 9000
  healthTick()
  assert.equal(ctrl.getState().status, 'ended')
  assert.equal(ctrl.getState().notice, VOICE_TEXT_AUDIO_PAUSED)
  // 错误结束不复用 AudioContext
  assert.equal(audio.contexts[1].closed, true)

  // 再开一通测试服务端静音超时与麦克风丢失
  const stream2 = createFakeStream()
  ctrl.dispose()

  const wsEnv2 = createFakeWsEnv()
  const audio2 = createFakeAudioEnv({ sampleRate: 48000, useWorklet: true })
  let clock2 = 1000
  let healthTick2 = null
  const ctrl2 = createVoiceController({
    AudioContext: audio2.FakeAudioContext,
    AudioWorkletNode: audio2.FakeAudioWorkletNode,
    WebSocket: wsEnv2.FakeWebSocket,
    URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
    Blob: class FakeBlob {
      constructor(parts) {
        this.parts = parts
      }
    },
    navigator: { userAgent: 'Desktop', mediaDevices: { getUserMedia: async () => stream2.stream } },
    location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    now: () => clock2,
    setInterval: (fn) => {
      healthTick2 = fn
      return 2
    },
    clearInterval: () => {
      healthTick2 = null
    },
    wakeCheckDelayMs: 0,
    serverIdleMs: 15000,
  })

  await ctrl2.start()
  wsEnv2.sockets[0].open()
  wsEnv2.sockets[0].receive({ type: 'ready', bargeIn: 'on' })
  clock2 += 16_000
  healthTick2()
  assert.equal(ctrl2.getState().status, 'ended')
  assert.equal(ctrl2.getState().notice, VOICE_TEXT_LINK_LOST)

  // 验证 track.onended 直接报麦克风丢失
  assert.equal(track.stopped, true)
  const stream3 = createFakeStream()
  const wsEnv3 = createFakeWsEnv()
  const audio3 = createFakeAudioEnv({ sampleRate: 48000, useWorklet: true })
  const ctrl3 = createVoiceController({
    AudioContext: audio3.FakeAudioContext,
    AudioWorkletNode: audio3.FakeAudioWorkletNode,
    WebSocket: wsEnv3.FakeWebSocket,
    URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
    Blob: class FakeBlob {
      constructor(parts) {
        this.parts = parts
      }
    },
    navigator: { userAgent: 'Desktop', mediaDevices: { getUserMedia: async () => stream3.stream } },
    location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    wakeCheckDelayMs: 0,
    pingMs: 60000,
  })
  await ctrl3.start()
  stream3.track.onended()
  assert.equal(ctrl3.getState().notice, VOICE_TEXT_MIC_LOST)
  ctrl2.dispose()
  ctrl3.dispose()
})

test('设定页语音配置归一化（不含密钥）与源码结构检查', () => {
  assert.equal(normalizeSettingsPanel(null).voice, null)
  assert.equal(normalizeSettingsPanel({}).voice, null)

  const normalized = normalizeSettingsPanel({
    voice: {
      enabled: true,
      model: 'gemini-live-1',
      voice: 'Puck',
      bargeIn: 'off',
      inCall: false,
      apiKey: 'SHOULD_NOT_LEAK',
    },
  })
  assert.deepEqual(normalized.voice, {
    enabled: true,
    model: 'gemini-live-1',
    voice: 'Puck',
    bargeIn: 'off',
    inCall: false,
    hasApiKey: true,
  })
  assert.equal('apiKey' in normalized.voice, false)
  assert.equal(voiceBargeInLabel('auto'), '自动（电脑可插话，手机不行）')
  assert.equal(voiceBargeInLabel('on'), '总是可以')
  assert.equal(voiceBargeInLabel('off'), '总是不行')
  assert.equal(voiceBargeInLabel(''), '—')

  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const voiceBarSrc = readFileSync(join(root, 'apps/web/src/features/assistant/AssistantVoiceBar.jsx'), 'utf8')
  assert.doesNotMatch(voiceBarSrc, /STANDALONE_ONLY/)
  assert.match(voiceBarSrc, /VoiceTopbarBar/)
  const panelsSrc = readFileSync(join(root, 'apps/web/src/features/assistant/AssistantSettings.jsx'), 'utf8')
  assert.match(panelsSrc, /语音/)
  assert.match(panelsSrc, /未配置/)
  assert.match(panelsSrc, /VOICE_BARGE_IN_LABELS/)
  const appSrc = readFileSync(join(root, 'apps/web/src/app/App.jsx'), 'utf8')
  assert.match(appSrc, /wakeVoiceAudio/)
})

test('电话图标和通话条：没通话只有图标，通话中只有通话条，收起后换成图标，刚结束可以直接重拨', () => {
  const show = (status, options) => voiceEntry(status, { available: true, ...options })
  assert.deepEqual(show('idle'), { bar: false, call: true })
  for (const status of ['connecting', 'listening', 'speaking', 'thinking', 'muted']) {
    assert.deepEqual(show(status), { bar: true, call: false }, status)
    assert.deepEqual(show(status, { hidden: true }), { bar: false, call: true }, status)
  }
  assert.deepEqual(show('ended'), { bar: true, call: true })
  assert.deepEqual(show('ended', { hidden: true }), { bar: false, call: true })
  // 这台控制台不能用语音时没有入口
  assert.deepEqual(voiceEntry('idle'), { bar: false, call: false })
})

test('下行抖动缓冲纯函数：起播预缓冲、连续接缝互补淡入淡出、turn_complete 放短句、欠载重缓冲与打断清空', () => {
  assert.ok(VOICE_PREBUFFER_MS >= 250 && VOICE_PREBUFFER_MS <= 300)
  assert.equal(VOICE_REBUFFER_MS, 400)
  assert.equal(VOICE_SCHEDULE_LEAD_MS, 50)
  assert.equal(VOICE_FADE_MS, 4)
  assert.equal(VOICE_PLAYBACK_DEFAULTS.sampleRate, VOICE_DOWN_RATE)

  const msSamples = (ms) => Math.round((VOICE_DOWN_RATE * ms) / 1000)
  const fadeSamples = msSamples(VOICE_FADE_MS)
  const tone = (ms, amp = 0.8) => new Float32Array(msSamples(ms)).fill(amp)

  // 1. 起播预缓冲：前两块共 200ms 不起播，第三块凑满 300ms (>= 280ms) 一次合并放出
  let pb = createVoicePlaybackState()
  const c1 = tone(100, 0.8)
  const c2 = tone(100, 0.8)
  const c3 = tone(100, 0.8)
  let r = pushVoicePlaybackChunk(pb, c1, 1.0)
  pb = r.state
  assert.equal(r.emit, null)
  assert.equal(pb.mode, 'buffering')
  r = pushVoicePlaybackChunk(pb, c2, 1.1)
  pb = r.state
  assert.equal(r.emit, null)
  r = pushVoicePlaybackChunk(pb, c3, 1.2)
  pb = r.state
  assert.ok(r.emit)
  assert.equal(pb.mode, 'playing')
  assert.equal(r.emit.samples.length, msSamples(300))
  assert.ok(Math.abs(r.emit.startAt - 1.25) < 1e-6)
  assert.ok(Math.abs(pb.playhead - 1.55) < 1e-6)
  // 首尾已淡入淡出，且不修改原输入数组
  assert.equal(c1[0], Math.fround(0.8))
  assert.ok(r.emit.samples[0] < 0.05)
  assert.ok(Math.abs(r.emit.samples[fadeSamples] - 0.8) < 1e-5)
  assert.ok(r.emit.samples[r.emit.samples.length - 1] < 0.05)

  // 2. 连续播放：未欠载时直接排程，接缝处上段淡出 + 下段前置淡入互补还原原信号
  const prevTailOut = r.emit.samples.slice(r.emit.samples.length - fadeSamples)
  const c4 = tone(100, 0.8)
  r = pushVoicePlaybackChunk(pb, c4, 1.3)
  pb = r.state
  assert.ok(r.emit)
  assert.equal(r.emit.samples.length, msSamples(100) + fadeSamples)
  assert.ok(Math.abs(r.emit.startAt - (1.55 - VOICE_FADE_MS / 1000)) < 1e-6)
  assert.ok(Math.abs(pb.playhead - 1.65) < 1e-6)
  for (let i = 0; i < fadeSamples; i += 1) {
    assert.ok(Math.abs(prevTailOut[i] + r.emit.samples[i] - 0.8) < 1e-5)
  }
  assert.equal(pb.underruns, 0)
  assert.equal(pb.maxGapMs, 0)

  // 3. 欠载检测与 400ms 重缓冲：nowSec >= playhead 时记欠载并切到 rebuffering
  r = pushVoicePlaybackChunk(pb, tone(150, 0.5), 1.8)
  pb = r.state
  assert.equal(r.emit, null)
  assert.equal(pb.mode, 'rebuffering')
  assert.equal(pb.underruns, 1)
  // 挂断于重缓冲途中也能读到实时空窗
  assert.deepEqual(getVoicePlaybackStats(pb, 1.95), { underruns: 1, maxGapMs: 300 })
  r = pushVoicePlaybackChunk(pb, tone(150, 0.5), 1.95)
  pb = r.state
  assert.equal(r.emit, null)
  r = pushVoicePlaybackChunk(pb, tone(150, 0.5), 2.1)
  pb = r.state
  assert.ok(r.emit)
  assert.equal(pb.mode, 'playing')
  assert.equal(r.emit.samples.length, msSamples(450))
  assert.ok(Math.abs(r.emit.startAt - 2.15) < 1e-6)
  // 空窗 = (2.15 - 1.65) * 1000 = 500ms
  assert.equal(pb.maxGapMs, 500)
  assert.ok(r.emit.samples[0] < 0.05)

  // 4. turn_complete 立即放出未满阈值的短句，并重置轮次使下一轮重新预缓冲
  r = flushVoicePlaybackBuffer(pb, 2.2)
  pb = r.state
  assert.equal(r.emit, null)
  assert.equal(pb.mode, 'idle')

  r = pushVoicePlaybackChunk(pb, tone(120, 0.6), 4.0)
  pb = r.state
  assert.equal(r.emit, null)
  assert.equal(pb.mode, 'buffering')
  r = flushVoicePlaybackBuffer(pb, 4.05)
  pb = r.state
  assert.ok(r.emit)
  assert.equal(r.emit.samples.length, msSamples(120))
  assert.ok(Math.abs(r.emit.startAt - 4.1) < 1e-6)
  assert.equal(pb.mode, 'idle')
  assert.equal(pb.tail, null)

  // 5. interrupted 清空待播队列与游标，保留本通欠载统计
  r = pushVoicePlaybackChunk(pb, tone(100, 0.6), 5.0)
  pb = r.state
  assert.equal(pb.pendingSamples, msSamples(100))
  pb = interruptVoicePlaybackBuffer(pb)
  assert.equal(pb.mode, 'idle')
  assert.equal(pb.pendingSamples, 0)
  assert.equal(pb.playhead, 0)
  assert.deepEqual(getVoicePlaybackStats(pb, 5.2), { underruns: 1, maxGapMs: 500 })
})

test('运行层：短句在 turn_complete 立即播出、interrupted 清空预缓冲、欠载统计随 hangup 上报', async () => {
  const audio = createFakeAudioEnv({ sampleRate: 48000, useWorklet: true })
  const wsEnv = createFakeWsEnv()
  const { stream } = createFakeStream()
  let clock = 1000

  const ctrl = createVoiceController({
    AudioContext: audio.FakeAudioContext,
    AudioWorkletNode: audio.FakeAudioWorkletNode,
    WebSocket: wsEnv.FakeWebSocket,
    URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
    Blob: class FakeBlob {
      constructor(parts) {
        this.parts = parts
      }
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      maxTouchPoints: 0,
      mediaDevices: { getUserMedia: async () => stream },
    },
    location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    now: () => clock,
    wakeCheckDelayMs: 0,
    wakeWaitMs: 50,
    pingMs: 60000,
  })

  await ctrl.start()
  const ws = wsEnv.sockets[0]
  ws.open()
  ws.receive({ type: 'ready', bargeIn: 'on' })

  const pcmMs = (ms) => {
    const arr = new Int16Array(Math.round((VOICE_DOWN_RATE * ms) / 1000))
    arr.fill(4000)
    return voiceInt16ToBase64(arr)
  }

  // 短句（100ms）先留在预缓冲，收到 turn_complete 才立即排程播放
  ws.receive({ type: 'audio', data: pcmMs(100) })
  assert.equal(audio.contexts[0].sources.length, 0)
  ws.receive({ type: 'turn_complete' })
  assert.equal(audio.contexts[0].sources.length, 1)
  assert.equal(ctrl.getState().status, 'speaking')
  audio.contexts[0].sources[0].finish()

  // 预缓冲中被打断：清空缓冲不播出
  ws.receive({ type: 'audio', data: pcmMs(100) })
  assert.equal(audio.contexts[0].sources.length, 1)
  ws.receive({ type: 'interrupted' })
  ws.receive({ type: 'turn_complete' })
  assert.equal(audio.contexts[0].sources.length, 1)

  // 触发欠载：起播 300ms 后模拟音频时钟跑过 playhead，再收到新音频触发重缓冲 400ms
  ws.receive({ type: 'audio', data: pcmMs(300) })
  assert.equal(audio.contexts[0].sources.length, 2)
  audio.contexts[0]._time += 1.0 // 超过 playhead，形成欠载
  ws.receive({ type: 'audio', data: pcmMs(200) })
  assert.equal(audio.contexts[0].sources.length, 2) // 重缓冲未满 400ms
  ws.receive({ type: 'audio', data: pcmMs(250) })
  assert.equal(audio.contexts[0].sources.length, 3) // 满 450ms 接续播放

  ctrl.hangup()
  const hangupFrame = ws.sent.at(-1)
  assert.equal(hangupFrame.type, 'hangup')
  assert.equal(hangupFrame.underruns, 1)
  assert.ok(hangupFrame.maxGapMs > 0)
  ctrl.dispose()
})

test('欠载重缓冲恢复与 rebuffering 期间 turn_complete 立即放出（纯函数 + 运行层）', async () => {
  const msSamples = (ms) => Math.round((VOICE_DOWN_RATE * ms) / 1000)
  const tone = (ms, amp = 0.6) => new Float32Array(msSamples(ms)).fill(amp)
  const pcmMs = (ms) => {
    const arr = new Int16Array(msSamples(ms))
    arr.fill(4000)
    return voiceInt16ToBase64(arr)
  }

  // --- 纯函数验证 1：正常起播 -> 断流欠载进入 rebuffering -> 累计超过 VOICE_REBUFFER_MS 恢复播放 ---
  let pb = createVoicePlaybackState()
  let r = pushVoicePlaybackChunk(pb, tone(300), 1.0)
  pb = r.state
  assert.equal(pb.mode, 'playing')
  assert.ok(Math.abs(r.emit.startAt - 1.05) < 1e-6)
  assert.ok(Math.abs(pb.playhead - 1.35) < 1e-6)

  // 播放头 1.35s 已被 1.55s 追上，新到达 200ms < VOICE_REBUFFER_MS(400ms)，进入 rebuffering
  r = pushVoicePlaybackChunk(pb, tone(200), 1.55)
  pb = r.state
  assert.equal(r.emit, null)
  assert.equal(pb.mode, 'rebuffering')
  assert.equal(pb.underruns, 1)
  assert.equal(pb.pendingSamples, msSamples(200))

  // 再来 150ms（累计 350ms < 400ms），保持 rebuffering
  r = pushVoicePlaybackChunk(pb, tone(150), 1.7)
  pb = r.state
  assert.equal(r.emit, null)
  assert.equal(pb.mode, 'rebuffering')

  // 再来 100ms（累计 450ms > VOICE_REBUFFER_MS），恢复排程播放
  r = pushVoicePlaybackChunk(pb, tone(100), 1.85)
  pb = r.state
  assert.ok(r.emit)
  assert.equal(pb.mode, 'playing')
  assert.equal(r.emit.samples.length, msSamples(450))
  assert.ok(Math.abs(r.emit.startAt - 1.9) < 1e-6)
  assert.equal(pb.underruns, 1)
  // 断流时长 = 恢复开播时间 1.90s - 上一段播放头 1.35s = 550ms
  assert.equal(pb.maxGapMs, 550)

  // --- 纯函数验证 2：rebuffering 期间收到 turn_complete 立即放出已缓冲内容 ---
  let pb2 = createVoicePlaybackState()
  r = pushVoicePlaybackChunk(pb2, tone(300), 2.0)
  pb2 = r.state
  assert.equal(pb2.mode, 'playing')
  assert.ok(Math.abs(pb2.playhead - 2.35) < 1e-6)

  // 2.60s 超过 playhead 2.35s，150ms 进入 rebuffering
  r = pushVoicePlaybackChunk(pb2, tone(150), 2.6)
  pb2 = r.state
  assert.equal(r.emit, null)
  assert.equal(pb2.mode, 'rebuffering')
  assert.equal(pb2.underruns, 1)

  // 未攒够 400ms 即收到 turn_complete，立即放出已缓冲 150ms
  r = flushVoicePlaybackBuffer(pb2, 2.7)
  pb2 = r.state
  assert.ok(r.emit)
  assert.equal(r.emit.samples.length, msSamples(150))
  assert.ok(Math.abs(r.emit.startAt - 2.75) < 1e-6)
  assert.equal(pb2.mode, 'idle')
  assert.equal(pb2.pendingSamples, 0)
  assert.equal(pb2.underruns, 1)
  // 断流时长 = 放出开播时间 2.75s - 上一段播放头 2.35s = 400ms
  assert.equal(pb2.maxGapMs, 400)

  // --- 运行层验证：可控 AudioContext 时钟下，重缓冲恢复与 rebuffering 期间 turn_complete 立即放出 ---
  async function startRuntimeCall() {
    const audio = createFakeAudioEnv({ sampleRate: 48000, useWorklet: true })
    const wsEnv = createFakeWsEnv()
    const { stream } = createFakeStream()
    const ctrl = createVoiceController({
      AudioContext: audio.FakeAudioContext,
      AudioWorkletNode: audio.FakeAudioWorkletNode,
      WebSocket: wsEnv.FakeWebSocket,
      URL: { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} },
      Blob: class FakeBlob {
        constructor(parts) {
          this.parts = parts
        }
      },
      navigator: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        maxTouchPoints: 0,
        mediaDevices: { getUserMedia: async () => stream },
      },
      location: { protocol: 'https:', host: 'mesh.example.com', pathname: '/' },
      document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
      wakeCheckDelayMs: 0,
      wakeWaitMs: 50,
      pingMs: 60000,
    })
    await ctrl.start()
    const ws = wsEnv.sockets[0]
    const ctx = audio.contexts[0]
    ws.open()
    ws.receive({ type: 'ready', bargeIn: 'on' })
    ctx._manualClock = true
    return { ctrl, ws, ctx }
  }

  // 运行层场景 A：正常起播 -> 断流进 rebuffering -> 累计超过 VOICE_REBUFFER_MS 恢复播放，精准上报 underruns 与 maxGapMs
  const callA = await startRuntimeCall()
  callA.ctx._time = 1.0
  callA.ws.receive({ type: 'audio', data: pcmMs(300) })
  assert.equal(callA.ctx.sources.length, 1)
  assert.ok(Math.abs(callA.ctx.sources[0].startedAt - 1.05) < 1e-6)

  callA.ctx._time = 1.55 // 超过 playhead(1.35s)
  callA.ws.receive({ type: 'audio', data: pcmMs(200) })
  assert.equal(callA.ctx.sources.length, 1)
  callA.ctx._time = 1.7
  callA.ws.receive({ type: 'audio', data: pcmMs(150) })
  assert.equal(callA.ctx.sources.length, 1)
  callA.ctx._time = 1.85
  callA.ws.receive({ type: 'audio', data: pcmMs(100) })
  assert.equal(callA.ctx.sources.length, 2)
  assert.equal(callA.ctx.sources[1].buffer.length, msSamples(450))
  assert.ok(Math.abs(callA.ctx.sources[1].startedAt - 1.9) < 1e-6)
  callA.ctrl.hangup()
  const playback = ({ type, underruns, maxGapMs }) => ({ type, underruns, maxGapMs })
  assert.deepEqual(playback(callA.ws.sent.at(-1)), { type: 'hangup', underruns: 1, maxGapMs: 550 })
  callA.ctrl.dispose()

  // 运行层场景 B：rebuffering 期间收到 turn_complete 立即放出已缓冲内容
  const callB = await startRuntimeCall()
  callB.ctx._time = 2.0
  callB.ws.receive({ type: 'audio', data: pcmMs(300) })
  assert.equal(callB.ctx.sources.length, 1)
  callB.ctx.sources[0].finish()

  callB.ctx._time = 2.6 // 超过 playhead(2.35s)
  callB.ws.receive({ type: 'audio', data: pcmMs(150) })
  assert.equal(callB.ctx.sources.length, 1)
  assert.equal(callB.ctrl.getState().status, 'listening')

  callB.ctx._time = 2.7
  callB.ws.receive({ type: 'turn_complete' })
  assert.equal(callB.ctx.sources.length, 2)
  assert.equal(callB.ctx.sources[1].buffer.length, msSamples(150))
  assert.ok(Math.abs(callB.ctx.sources[1].startedAt - 2.75) < 1e-6)
  assert.equal(callB.ctrl.getState().status, 'speaking')
  callB.ctrl.hangup()
  assert.deepEqual(playback(callB.ws.sent.at(-1)), { type: 'hangup', underruns: 1, maxGapMs: 400 })
  callB.ctrl.dispose()
})
