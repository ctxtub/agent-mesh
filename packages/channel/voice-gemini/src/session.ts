// 一通 Live 会话的核心（对端无关）：上游 Gemini Live 连接与 setup、工具执行与立即应答、
// 台账轮询与安静时提示、字幕与通话记录、最长时长与收尾投递。
// 宿主对象、上游 WebSocket 构造器、定时器和时钟全部注入，单测不连真实网络。
//
// 对端抽象（peer，由浏览器或设备各自实现）：
//   peer = {
//     sendAudio(b64pcm24k),   // Live 下行音频（base64 的 24 kHz PCM16）
//     sendEvent(evt),         // 现在发给浏览器的那套 JSON 帧：ready / out_text / in_text /
//                             // interrupted / turn_complete / error / ended / tool / tasks
//     close(code, reason),    // 关闭对端连接
//     isAlive?(),             // 每个 tick 检查；返回 false 按 'browser_lost' 语义结束（缺省视为活着）
//     endStats?(),            // 通话结束日志里并入的对端统计（浏览器是 { device, duplex }）
//   }
// attach 保留一通电话的位置，start 后由守护分配正式 callId。

import type { PeerTool, ToolReply, ToolSchema, VoiceConfig } from '@agent-mesh/contracts/assistant-voice'
import { object, reasonOf } from '@agent-mesh/kernel/errors'
import { createKeyRing } from './keys.ts'
import { createNoteQueue, diffWorks, type Folded, NOTE_PREFIX, type Note, REPLY_WAIT_MS, resultNoteText, TALK_WAIT_MS, type VoiceWork } from './notes.ts'
import { createOpening } from './opening.ts'
import { createPace } from './pace.ts'
import { type CallRecord, createTranscript, echoStats, newCallId } from './store.ts'
import {
  audioChunk,
  audioEnd,
  buildSetup,
  functionResponse,
  type LiveFrame,
  liveUrl,
  makeRedactor,
  parseServerFrame,
  redactFrame,
  type ToolCall,
  textInput,
  toLiveDeclarations,
} from './wire.ts'
export interface Peer {
  sendAudio(data: string): unknown
  sendEvent(frame: unknown): unknown
  close(code: number, reason: string): void
  isAlive?(): boolean
  endStats?(): Record<string, unknown>
  /** 开通时取一次：与守护工具同名时以守护工具为准。 */
  liveTools?(): PeerTool[]
  /** 开通时取一次，追加在守护给的系统提示之后。 */
  instructions?(): string
}
export type VoiceOpen = Omit<VoiceConfig, 'enabled'> & { callId: string; instructions: string; tools: ToolSchema[] }
export interface LiveDeps {
  open(): Promise<VoiceOpen>
  tool(callId: string, name: string, args: Record<string, unknown>): Promise<ToolReply>
  board(callId: string): Promise<{ works: VoiceWork[] }>
  record(record: CallRecord): Promise<unknown>
  WebSocket?: typeof WebSocket
  now?: () => number
  setTimeout?: typeof setTimeout
  clearTimeout?: typeof clearTimeout
  setInterval?: typeof setInterval
  clearInterval?: typeof clearInterval
  tickMs?: number
  setupTimeoutMs?: number
  disposeTimeoutMs?: number
  log?: (e: Record<string, unknown>) => void
}

// 接通后让助手先开口，像真人接电话一样，而不是等用户在提示音后自己开口
export const GREETING_TEXT = `${NOTE_PREFIX} 用户打来电话，你刚接起来。先用一两句简短自然的话跟用户打招呼。看一眼上面刚才的对话和任务摘要：有没聊完的话题、用户还没得到答复的事、在等用户决定的任务，就顺口提一句，问要不要接着说。提起之前的事要说得完整：是哪件事、做到哪一步、还差什么，让已经忘了的人一听就明白，不要只说半句指代；只提最要紧的一件。话题明显已经结束的不用提，只问有什么要办的。`
const TICK_MS = 1000
const SETUP_TIMEOUT_MS = 30_000
const DISPOSE_TIMEOUT_MS = 2000
// 上游 120 秒收不到内容就断开，静音时隔这么久补 20 ms 静音
const KEEPALIVE_MS = 30_000
const SILENCE = Buffer.alloc(640).toString('base64')
const QUOTA_TEXT = '语音通话的额度用完了，每天下午四点后恢复'
const MAX_TIMER_MS = 0x7fffffff
const WS_OPEN = 1

const WATCH_STATUSES = new Set(['running', 'waiting', 'unknown'])
const textDecoder = new TextDecoder()

async function upstreamText(data: unknown) {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return textDecoder.decode(data)
  if (data instanceof Blob) return textDecoder.decode(await data.arrayBuffer())
  return String(data ?? '')
}

export function createLiveService({
  open,
  tool,
  board,
  record: writeRecord,
  WebSocket: UpstreamWebSocket = globalThis.WebSocket,
  tickMs = TICK_MS,
  setupTimeoutMs = SETUP_TIMEOUT_MS,
  disposeTimeoutMs = DISPOSE_TIMEOUT_MS,
  now = Date.now,
  setInterval: setIntervalFn = globalThis.setInterval,
  clearInterval: clearIntervalFn = globalThis.clearInterval,
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  log = () => {},
}: LiveDeps) {
  let active: ReturnType<typeof runCall> | null = null
  let disposed = false
  const pendingRecords = new Set<Promise<void>>()
  const starting = new Set<Promise<void>>()
  const ring = createKeyRing(now)
  function runCall(peer: Peer, { via, greet, idleEndMs }: { via: string; greet: boolean; idleEndMs: number }) {
    let callId = newCallId()
    const startedAtMs = now()
    const transcript = createTranscript()
    /**
     * 用户最近说的一句话，答复待决策卡时当原话；n 是第几句。
     * 他再开口就换成新的一句；又有新的事提示给他就作废，免得拿之前的“可以”批后来的卡。
     */
    let speech = { text: '', n: 0 }
    let nextSentence = true
    const toolLog: CallRecord['tools'] = []
    const works = new Map<string, CallRecord['works'][number]>()
    const watchSet = new Set<string>()
    const pendingTexts: string[] = []

    let phase = 'waiting_start'
    const ended = () => phase === 'ended'
    let config: VoiceOpen | null = null
    /** 还没试过的密钥，第一把是正在用的。 */
    let keys: string[] = []
    let redact = makeRedactor()
    let upstream: WebSocket | null = null
    let upstreamError = ''
    let muted = false
    const pace = createPace(now)
    /** 模型这一轮是否已经出声。 */
    let speaking = false
    /** 从上一句用户的话或提示算起，模型应过声没有。 */
    let replied = false
    let lastSentAt = now()
    let prevFolded: Folded | null = null
    let lastRunning = -1
    // 本通派出且仍在跑的任务数：静默计时只为它们暂停（开通前就在跑的任务不算，避免长任务把通话一直挂着）
    let runningCount = 0
    let ticking = false
    let lastBoardAt = now()
    let finalReason = 'browser_closed'
    let chain = Promise.resolve()
    const peerTools = new Map<string, PeerTool>()
    let setup: ReturnType<typeof buildSetup> | null = null
    let tickTimer: NodeJS.Timeout | null = null
    let maxTimer: NodeJS.Timeout | null = null
    let setupTimer: NodeJS.Timeout | null = null
    let idleTimer: NodeJS.Timeout | null = null

    const queue = createNoteQueue({
      now,
      send: (note) => {
        sendUpstream(textInput(note.text))
        pace.prompted()
        replied = false
        speech.text = ''
        nextSentence = true
        armIdle()
        log({ event: 'voice_note_sent', callId, key: note.key })
      },
    })

    const sendPeer = (frame: unknown) => {
      try {
        peer.sendEvent(frame)
        return true
      } catch {
        return false
      }
    }

    function sendUpstream(frame: unknown) {
      if (!upstream || upstream.readyState !== WS_OPEN) throw new Error('Gemini Live 连接未就绪')
      upstream.send(JSON.stringify(frame))
      lastSentAt = now()
    }

    const opening = createOpening({
      play: (data) => {
        try {
          peer.sendAudio(data)
        } catch {
          // 对端正在断开，随后会走它的 close
        }
      },
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
    })

    /** 模型这一轮第一次出声。 */
    function startSpeaking() {
      speaking = true
      replied = true
      pace.replied()
      opening.begin()
    }

    function snapshotRecord(endedAtMs: number | null, endReason: string | null): CallRecord {
      return {
        v: 1,
        callId,
        startedAt: new Date(startedAtMs).toISOString(),
        endedAt: endedAtMs !== null ? new Date(endedAtMs).toISOString() : null,
        endReason: endReason ?? null,
        model: config?.model ?? null,
        voice: config?.voice ?? null,
        // 通话发起渠道：网页 'voice' 不写字段（记录格式不变），设备渠道记渠道 id
        ...(via !== 'voice' ? { channel: via } : {}),
        turns: transcript.turns(),
        tools: toolLog.map((t) => ({ ...t })),
        works: [...works.values()],
        delivered: false,
      }
    }

    // 每轮断句保存进度。按顺序写入，避免晚到的快照覆盖最终记录。
    let writes = Promise.resolve()
    function persist(record: CallRecord) {
      if (!config) return
      writes = writes
        .then(async () => {
          await writeRecord(record)
        })
        .catch((error) => {
          log({ event: 'voice_record_write_failed', callId, reason: redact(reasonOf(error)) })
        })
      const current = writes
      pendingRecords.add(current)
      void current.finally(() => pendingRecords.delete(current))
    }

    function clearTimers() {
      if (tickTimer !== null) clearIntervalFn(tickTimer)
      for (const t of [maxTimer, setupTimer, idleTimer]) if (t !== null) clearTimeoutFn(t)
      tickTimer = maxTimer = setupTimer = idleTimer = null
      opening.release({ drop: true })
    }

    const isIdlePaused = () => muted || runningCount > 0

    function armIdle() {
      if (idleTimer !== null) clearTimeoutFn(idleTimer)
      idleTimer = null
      if (phase !== 'live' || !(idleEndMs > 0) || isIdlePaused()) return
      idleTimer = setTimeoutFn(() => end('idle_timeout'), idleEndMs)
    }

    function heard(text: string) {
      if (nextSentence) {
        speech = { text: '', n: speech.n + 1 }
        replied = speaking
      }
      nextSentence = false
      speech.text += redact(text)
    }

    function deliverUserText(text: string) {
      if (phase !== 'live') return
      try {
        sendUpstream(textInput(text))
      } catch {
        return
      }
      pace.prompted()
      armIdle()
      queue.hold(REPLY_WAIT_MS)
      transcript.breakTurn()
      nextSentence = true
      heard(text)
      nextSentence = true
      transcript.add('user', redact(text))
      transcript.breakTurn()
      log({ event: 'voice_text_sent', callId, chars: text.length })
    }

    function end(reason: string, errorInfo?: { message: string; code?: string | number }) {
      if (phase === 'ended') return
      phase = 'ended'
      finalReason = reason
      pendingTexts.length = 0
      clearTimers()
      if (errorInfo) {
        const message = redact(errorInfo.message)
        const code = typeof errorInfo.code === 'string' ? redact(errorInfo.code) : errorInfo.code
        sendPeer({
          type: 'error',
          message,
          ...(code !== undefined ? { code } : {}),
        })
        log({ event: 'voice_call_error', callId, reason, message, code })
      }
      sendPeer({ type: 'ended', reason })
      if (upstream) {
        // 上游已经在关了也没关系；不留没人听的计费会话
        try {
          upstream.onopen = null
          upstream.onmessage = null
          upstream.onerror = null
          upstream.onclose = null
          upstream.close(1000, 'call ended')
        } catch {
          // 已关闭
        }
      }
      try {
        peer.close(1000, reason.slice(0, 100))
      } catch {
        // 已经关了
      }
      if (active === handle) active = null

      const record = snapshotRecord(now(), reason)
      // 出错原因只随最后一次提交给守护写运行日志，不进通话记录文件。
      persist(errorInfo ? { ...record, error: redact(errorInfo.message) } : record)
      log({
        event: 'voice_call_ended',
        callId,
        reason,
        seconds: Math.round((now() - startedAtMs) / 1000),
        turns: record.turns.length,
        works: record.works.length,
        ...pace.report(),
        bargeIn: config?.bargeIn ?? null,
        ...peer.endStats?.(),
        ...echoStats(record.turns),
      })
    }
    async function readFolded(): Promise<Folded> {
      const { works } = await board(callId)
      lastBoardAt = now()
      return { works: new Map(works.map((w) => [w.id, w])) }
    }
    function countRunning(folded: Folded) {
      let n = 0
      for (const id of watchSet) if (folded.works.get(id)?.status === 'running') n++
      return n
    }

    function sendTasks(folded: Folded) {
      const running = countRunning(folded)
      const wasRunning = runningCount > 0
      runningCount = 0
      for (const id of works.keys()) if (folded.works.get(id)?.status === 'running') runningCount++
      if (running !== lastRunning) {
        lastRunning = running
        sendPeer({ type: 'tasks', running })
      }
      if (runningCount > 0 !== wasRunning) armIdle()
    }

    async function tick() {
      if (phase !== 'live') return
      // 守护 60 秒未收到心跳会释放通话位；控制台先停止失联的上游。
      if (now() - lastBoardAt >= 45_000) {
        end('error', { message: '语音服务连接中断', code: 'voice_ipc_lost' })
        return
      }
      if (ticking) return
      if (typeof peer.isAlive === 'function' && !peer.isAlive()) {
        end('browser_lost')
        return
      }
      ticking = true
      try {
        if (now() - lastSentAt >= KEEPALIVE_MS) sendUpstream(audioChunk(SILENCE))
        const folded = await readFolded()
        if (ended()) return
        for (const [id, work] of folded.works) if (work.pendingAction) watchSet.add(id)
        for (const note of diffWorks(prevFolded, folded, watchSet)) queue.push(await withFullResult(note))
        if (ended()) return
        prevFolded = folded
        sendTasks(folded)
        await queue.release()
      } catch (error) {
        log({ event: 'voice_tick_failed', callId, reason: redact(reasonOf(error)) })
      } finally {
        ticking = false
      }
    }

    // 台账里被截断的结果：去执行会话取完整原文，取不到就用台账里那段
    async function withFullResult(note: Note) {
      if (!note.truncated || !note.title) return note
      try {
        const { result } = await tool(callId, 'work_read', { id: note.workId })
        if (object(result) && typeof result.conclusion === 'string') return { ...note, text: resultNoteText(note.title, result.conclusion, note.check) }
      } catch (error) {
        log({ event: 'voice_full_result_failed', callId, reason: redact(reasonOf(error)) })
      }
      return note
    }

    async function executeTool(name: string, args: Record<string, unknown>): Promise<{ result: string; summary: string | null; silent?: boolean }> {
      const local = peerTools.get(name)
      if (local) {
        const reply = await local.run(args)
        const text = typeof reply.result === 'string' ? reply.result : JSON.stringify(reply.result ?? null)
        return { result: redact(text), summary: reply.summary ? redact(reply.summary) : null, silent: reply.silent }
      }
      if (name === 'decision_answer') {
        if (!speech.text.trim()) throw new Error('没有听到本人的答复，请本人再说一次')
        args = { ...args, voiceEvidence: speech.text, voiceTurn: speech.n }
      }
      const { result, summary } = await tool(callId, name, args)
      if ((name === 'work_create' || name === 'work_message') && object(result) && typeof result.id === 'string') {
        watchSet.add(result.id)
        works.set(result.id, { id: result.id, title: redact(String(result.title ?? args.title ?? '')) })
        if (name === 'work_create') return { result: `已创建并派发任务 ${result.id}`, summary: summary ? redact(summary) : null, silent: true }
      }
      return { result: redact(typeof result === 'string' ? result : JSON.stringify(result)), summary: summary ? redact(summary) : null }
    }

    async function runTool(call: ToolCall) {
      if (!call.id) {
        log({ event: 'voice_tool_call_without_id', callId, name: call.name })
        return
      }
      const askedAt = now()
      let out: Awaited<ReturnType<typeof executeTool>>
      try {
        out = await executeTool(call.name, call.args)
      } catch (error) {
        out = { result: `操作失败：${redact(reasonOf(error))}`, summary: null }
        log({ event: 'voice_tool_failed', callId, name: call.name, reason: redact(reasonOf(error)) })
      }
      if (phase === 'ended') return
      // 说过“我去查”的，派出去就不用再说一句
      const silent = out.silent === true && replied
      try {
        sendUpstream(functionResponse(call.id, call.name, out.result, silent))
        armIdle()
        if (!silent) queue.hold(REPLY_WAIT_MS)
      } catch (error) {
        log({ event: 'voice_tool_response_failed', callId, name: call.name, reason: redact(reasonOf(error)) })
        return
      }
      if (out.summary) {
        toolLog.push({ name: call.name, summary: out.summary })
        sendPeer({ type: 'tool', name: call.name, summary: out.summary })
      }
      log({ event: 'voice_tool', callId, name: call.name, ms: now() - askedAt })
      try {
        const folded = await readFolded()
        if (!ended()) sendTasks(folded)
      } catch {
        // 下一个 tick 会补发
      }
    }

    function handleFrame(frame: LiveFrame) {
      switch (frame.type) {
        case 'setup_complete':
          if (phase !== 'connecting' || !config) return
          phase = 'live'
          if (setupTimer !== null) clearTimeoutFn(setupTimer)
          setupTimer = null
          tickTimer = setIntervalFn(() => {
            void tick()
          }, tickMs)
          maxTimer = setTimeoutFn(() => end('max_duration'), Math.min(Math.max(1, config.maxCallMs), MAX_TIMER_MS))
          armIdle()
          sendPeer({ type: 'ready', callId, model: config.model, bargeIn: config.bargeIn })
          log({ event: 'voice_call_ready', callId, model: config.model, ms: pace.sinceDial() })
          if (greet) {
            try {
              sendUpstream(textInput(GREETING_TEXT))
            } catch {
              // 上游正在关闭，随后会走 onclose
            }
          }
          for (const text of pendingTexts.splice(0)) deliverUserText(text)
          return
        case 'audio':
          armIdle()
          queue.hold()
          if (!speaking) startSpeaking()
          opening.push(frame.data)
          return
        case 'out_text':
          armIdle()
          queue.hold()
          transcript.add('assistant', frame.text)
          sendPeer(frame)
          return
        case 'user_talking':
          replied = false
          armIdle()
          queue.hold(TALK_WAIT_MS)
          return
        case 'user_done':
          armIdle()
          queue.hold(REPLY_WAIT_MS)
          return
        case 'in_text':
          armIdle()
          queue.hold(REPLY_WAIT_MS)
          heard(frame.text)
          transcript.add('user', frame.text)
          sendPeer(frame)
          return
        case 'interrupted':
          pace.interrupted()
          opening.release({ drop: true })
          speaking = false
          sendPeer(frame)
          return
        case 'turn_complete':
          // 工具调用后模型马上结束这一轮，等结果回来再说下一轮，所以原话这时还不能作废
          nextSentence = true
          armIdle()
          opening.release()
          speaking = false
          transcript.breakTurn()
          if (transcript.turns().length) persist(snapshotRecord(null, null))
          sendPeer(frame)
          return
        case 'error':
          log({ event: 'voice_upstream_error_frame', callId, message: frame.message, code: frame.code })
          upstreamError = frame.message
          // 接通之前先不告诉对端：还可能换一把密钥接着连
          if (phase === 'live') sendPeer(frame)
          return
        case 'tool_call':
          armIdle()
          for (const call of frame.calls) void runTool(call)
          return
        case 'go_away':
          end('go_away')
          return
        default:
        // tool_cancelled：工具都是立即应答，没有可取消的
      }
    }

    async function handleUpstreamData(data: unknown) {
      let parsed: unknown
      try {
        parsed = JSON.parse(await upstreamText(data))
      } catch (error) {
        log({ event: 'voice_upstream_bad_frame', callId, reason: redact(reasonOf(error)) })
        return
      }
      for (const frame of parseServerFrame(parsed)) {
        if (phase === 'ended') return
        handleFrame(redactFrame(frame, redact))
      }
    }

    function onUpstreamClose(ev: CloseEvent) {
      if (ended()) return
      const { code } = ev
      const closeReason = redact(ev.reason)
      const live = phase === 'live'
      const reason = live ? closeReason || upstreamError : upstreamError || closeReason
      const quota = ring.checkQuota(keys[0], reason)
      const more = keys.length > 1
      if (!live && more) {
        log({ event: 'voice_key_switched', callId, left: keys.length - 1, code, reason })
        keys.shift()
        connect()
        return
      }
      const message = quota ? (more ? '这把密钥的额度用完了，请重新拨打' : QUOTA_TEXT) : reason
      if (!live) end('error', { message: message || `连接 Gemini Live 失败（code ${code}）`, code })
      else if (code !== undefined && code !== 1000) end('upstream_closed', { message: message || `Gemini Live 连接已断开（code ${code}）`, code })
      else end('upstream_closed')
    }

    function readPeerTools(): PeerTool[] {
      try {
        const list = typeof peer.liveTools === 'function' ? peer.liveTools() : []
        return (Array.isArray(list) ? list : []).filter((t) => t && typeof t.name === 'string' && t.name && typeof t.run === 'function')
      } catch (error) {
        log({ event: 'voice_peer_tools_failed', callId, reason: redact(reasonOf(error)) })
        return []
      }
    }

    function readPeerInstructions() {
      try {
        const text = typeof peer.instructions === 'function' ? peer.instructions() : ''
        return typeof text === 'string' ? text.trim() : ''
      } catch {
        return ''
      }
    }

    /** 用第一把密钥连上游。接通前断开就换下一把，全都不行才结束。 */
    function connect() {
      if (setupTimer !== null) clearTimeoutFn(setupTimer)
      upstreamError = ''
      let socket: WebSocket
      try {
        socket = new UpstreamWebSocket(liveUrl(keys[0]))
        socket.binaryType = 'arraybuffer'
      } catch (error) {
        end('error', { message: redact(reasonOf(error)), code: 'voice_connect_failed' })
        return
      }
      const inOrder = (run: () => unknown) => {
        chain = chain.then(run).then(
          () => {},
          (error) => log({ event: 'voice_upstream_frame_failed', callId, reason: redact(reasonOf(error)) }),
        )
      }
      socket.onopen = () => {
        try {
          sendUpstream(setup)
        } catch (error) {
          end('error', { message: redact(reasonOf(error)), code: 'voice_setup_failed' })
        }
      }
      socket.onmessage = (ev) => inOrder(() => handleUpstreamData(ev.data))
      socket.onerror = (ev) => {
        upstreamError = redact((ev as ErrorEvent).message ?? (ev as ErrorEvent).error?.message ?? 'Gemini Live 连接出错')
      }
      // 断开前收到的报错先处理完，才知道是不是额度用完
      socket.onclose = (ev) => inOrder(() => onUpstreamClose(ev))
      upstream = socket
      setupTimer = setTimeoutFn(() => end('error', { message: 'Gemini Live 没有在时限内确认会话设置', code: 'voice_setup_timeout' }), setupTimeoutMs)
    }

    /** 开通时已有的任务做基线，之后的变化才提示。和连上游同时进行，读完之前不比较。 */
    async function readBaseline() {
      ticking = true
      try {
        const folded = await readFolded()
        for (const [id, work] of folded.works) {
          if (WATCH_STATUSES.has(work.status)) watchSet.add(id)
          // 首次实时轮询也应提醒开通前已在等待的审批。
          if (work.pendingAction?.kind === 'approval') folded.works.set(id, { ...work, pendingAction: undefined })
        }
        prevFolded = folded
      } catch (error) {
        log({ event: 'voice_baseline_failed', callId, reason: redact(reasonOf(error)) })
      } finally {
        ticking = false
      }
    }

    async function begin() {
      phase = 'connecting'
      pace.dialed()
      const opened = await open()
      config = opened
      callId = opened.callId
      redact = makeRedactor(...opened.apiKeys, ...opened.apiKeys.map(encodeURIComponent))
      if (ended()) {
        persist(snapshotRecord(now(), finalReason))
        return
      }
      keys = ring.order(opened.apiKeys)
      const { model, voice, silenceMs } = opened
      const daemonTools = opened.tools.filter((t) => t.name !== 'stay_quiet')
      peerTools.clear()
      for (const t of readPeerTools()) if (!daemonTools.some((d) => d.name === t.name)) peerTools.set(t.name, t)
      const extra = readPeerInstructions()
      setup = buildSetup({
        model,
        voice,
        silenceMs,
        instructions: extra ? `${opened.instructions}\n\n${redact(extra)}` : opened.instructions,
        tools: toLiveDeclarations([...daemonTools, ...peerTools.values()]),
      })
      log({ event: 'voice_call_connecting', callId, model, voice, ms: pace.sinceDial() })
      connect()
      await readBaseline()
    }

    const handle = {
      get callId() {
        return callId
      },
      via,
      isLive: () => phase === 'live',
      start() {
        if (phase !== 'waiting_start') return
        const pending = begin().catch((error) => end('error', { message: redact(reasonOf(error)), code: 'voice_start_failed' }))
        starting.add(pending)
        void pending.finally(() => starting.delete(pending))
      },
      end,
      sendAudio(pcm: unknown) {
        if (phase !== 'live' || muted) return
        const data = typeof pcm === 'string' ? pcm : Buffer.isBuffer(pcm) || pcm instanceof Uint8Array ? Buffer.from(pcm).toString('base64') : null
        if (data === null) return
        pace.heard(data)
        try {
          sendUpstream(audioChunk(data))
        } catch {
          // 上游正在关闭，随后会走 onclose
        }
      },
      sendText(rawText: unknown) {
        if (phase === 'ended') return
        const text = typeof rawText === 'string' ? rawText.trim() : ''
        if (!text) return
        if (phase === 'live') {
          deliverUserText(text)
          return
        }
        if (pendingTexts.length < 10) pendingTexts.push(text)
      },
      setMuted(value: boolean) {
        const next = value === true
        if (next === muted) return
        muted = next
        if (!muted) return armIdle()
        if (idleTimer !== null) clearTimeoutFn(idleTimer)
        idleTimer = null
        if (phase !== 'live') return
        try {
          sendUpstream(audioEnd())
        } catch {
          // 上游正在关闭，随后会走 onclose
        }
      },
      redact: (text: unknown) => redact(text),
    }
    return handle
  }

  return {
    attach(peer: Peer, { via = 'voice', greet = true, idleEndMs = 0 } = {}) {
      if (disposed || active || !peer) return null
      const shouldGreet = greet !== false
      const idleMs = Number.isFinite(Number(idleEndMs)) && Number(idleEndMs) > 0 ? Math.min(Math.round(Number(idleEndMs)), MAX_TIMER_MS) : 0
      active = runCall(peer, { via, greet: shouldGreet, idleEndMs: idleMs })
      return active
    },
    activeCallId: () => active?.callId ?? null,
    inCall: () => active?.isLive() === true,
    activeVia: () => active?.via ?? null,
    async dispose() {
      disposed = true
      active?.end('error', { message: '控制台正在关闭，通话已结束', code: 'plugin_disposed' })
      const drain = async () => {
        await Promise.allSettled(starting)
        await Promise.allSettled(pendingRecords)
      }
      let timer: ReturnType<typeof setTimeoutFn> | null = null
      try {
        await Promise.race([
          drain(),
          new Promise<void>((resolve) => {
            timer = setTimeoutFn(() => {
              timer = null
              resolve()
            }, disposeTimeoutMs)
            ;(timer as { unref?: () => void } | null)?.unref?.()
          }),
        ])
      } finally {
        if (timer !== null) clearTimeoutFn(timer)
      }
    },
  }
}
