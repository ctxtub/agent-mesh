import type { ToolSchema } from '@agent-mesh/contracts/assistant-voice'
import { object } from '@agent-mesh/kernel/errors'
export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}
export type LiveFrame =
  | { type: 'setup_complete' | 'interrupted' | 'turn_complete' | 'user_talking' | 'user_done' }
  | { type: 'in_text' | 'out_text'; text: string }
  | { type: 'audio'; data: string }
  | { type: 'error'; message: string; code?: string | number }
  | { type: 'tool_call'; calls: ToolCall[] }
  | { type: 'tool_cancelled'; ids: unknown[] }
  | { type: 'go_away'; timeLeft: string }
// Gemini Live 报文：构造上行帧、解析下行帧、工具声明与 key 脱敏。纯函数，字段名以上游实测为准。

export const LIVE_WS_URI = 'wss://generativelanguage.googleapis.com/ws/' + 'google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

/** 麦克风上行的采样率是 16 kHz（模型回话是 24 kHz）。 */
export const IN_MIME = 'audio/pcm;rate=16000'

const PREFIX_PADDING_MS = 300
// 开口前偶尔先来一两个全零采样（base64 不超过 8 个字符），不算声音
const MIN_AUDIO_CHARS = 9

/** key 只能出现在上游 URL 里，这是唯一写出它的地方。 */
export function liveUrl(apiKey: string) {
  return `${LIVE_WS_URI}?key=${encodeURIComponent(apiKey)}`
}

/**
 * 返回一个脱敏函数：把文本里出现的 key（太短的忽略）替换成 ***。
 * 底层 WebSocket 报错常常原样引用它连的 URL，所以任何出站的错误文本和日志都要先过它。
 */
export function makeRedactor(...secrets: string[]) {
  const needles = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 6))].sort((a, b) => b.length - a.length)
  return (text: unknown) => {
    let out = String(text ?? '')
    for (const needle of needles) out = out.split(needle).join('***')
    return out
  }
}

export function wireModel(model: string) {
  return model.startsWith('models/') ? model : `models/${model}`
}

/** JSON Schema（小写 type）转成 Gemini 的 Schema（大写 type），只保留它认的字段。 */
function toLiveSchema(schema: unknown): Record<string, unknown> {
  if (!object(schema)) return { type: 'STRING' }
  const out: Record<string, unknown> = {}
  if (typeof schema.type === 'string') out.type = schema.type.toUpperCase()
  if (typeof schema.description === 'string') out.description = schema.description
  if (Array.isArray(schema.enum)) out.enum = schema.enum.map(String)
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, toLiveSchema(v)]))
  }
  if (schema.items) out.items = toLiveSchema(schema.items)
  if (Array.isArray(schema.required) && schema.required.length > 0) out.required = [...schema.required]
  return out
}

/**
 * 主会话看得见的工具（宿主 tools.schemas 的结果）转成 Live 的工具声明。
 * 语音只是主会话的另一种展开形式，工具就是主会话那一套，不另写一份。全部 NON_BLOCKING。
 */
export function toLiveDeclarations(schemas: ToolSchema[]) {
  const out = []
  for (const s of schemas) {
    const decl: Record<string, unknown> = { name: s.name, behavior: 'NON_BLOCKING', description: s.description }
    const schema = s.parameters
    if (schema.type === 'object' && schema.properties && Object.keys(schema.properties).length > 0) {
      // MCP 工具的参数结构由 MCP 服务提供（可空联合类型、映射参数等），原样传 JSON Schema。
      if (s.name.startsWith('mcp__')) decl.parametersJsonSchema = schema
      else decl.parameters = toLiveSchema(schema)
    }
    out.push(decl)
  }
  return out
}

/** 首帧 setup。不要加 toolConfig、TEXT 模态、VAD 灵敏度类字段（会被 1007 关闭）。 */
export function buildSetup({
  model,
  voice,
  instructions,
  silenceMs,
  tools = [],
}: {
  model: string
  voice: string
  instructions: string
  silenceMs: number
  tools?: Record<string, unknown>[]
}) {
  const setup: Record<string, unknown> = {
    model: wireModel(model),
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    },
    systemInstruction: { parts: [{ text: instructions }] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    sessionResumption: {},
    // 由 Google 负责裁剪上下文，否则纯音频会话大约 15 分钟就会被硬停。
    contextWindowCompression: { slidingWindow: {} },
    realtimeInputConfig: {
      automaticActivityDetection: { silenceDurationMs: silenceMs, prefixPaddingMs: PREFIX_PADDING_MS },
    },
  }
  if (Array.isArray(tools) && tools.length > 0) {
    setup.tools = [{ functionDeclarations: tools }]
  }
  return { setup }
}

export function audioChunk(base64: string) {
  return { realtimeInput: { audio: { mimeType: IN_MIME, data: base64 } } }
}

/** 麦克风关了：让上游马上把已经说的话当作说完，不再等停顿。 */
export function audioEnd() {
  return { realtimeInput: { audioStreamEnd: true } }
}

/** 文本提示。turnComplete 不能放在 realtimeInput 里，否则 1007 关闭。 */
export function textInput(text: string) {
  return { realtimeInput: { text } }
}

/** 工具结果。模型正说着话就等它说完再说结果；silent 的只让它知道，不用再开口。 */
export function functionResponse(id: string, name: string, result: unknown, silent = false) {
  const entry = { id, response: { result }, scheduling: silent ? 'SILENT' : 'WHEN_IDLE', ...(name ? { name } : {}) }
  return { toolResponse: { functionResponses: [entry] } }
}

const listOf = (value: unknown) => (Array.isArray(value) ? value : [])

/**
 * 一帧 Live 下行报文换成零到多个帧。永不抛错；不认识的字段直接丢弃。
 * 给浏览器的帧：audio / interrupted / in_text / out_text / turn_complete / error。
 * 给通话逻辑自己用的内部帧：setup_complete / user_talking / user_done / tool_call / tool_cancelled / go_away。
 */
export function parseServerFrame(raw: unknown): LiveFrame[] {
  const out: LiveFrame[] = []
  if (!object(raw)) return out

  if ('setupComplete' in raw) out.push({ type: 'setup_complete' })

  if (raw.error) {
    const err = object(raw.error) ? raw.error : { message: typeof raw.error === 'string' ? raw.error : JSON.stringify(raw.error) }
    out.push({
      type: 'error',
      message: String(err.message ?? JSON.stringify(err)).slice(0, 400),
      ...(typeof err.code === 'string' || typeof err.code === 'number' ? { code: err.code } : {}),
    })
  }

  const activity = object(raw.voiceActivity) ? raw.voiceActivity.type : undefined
  if (activity === 'ACTIVITY_START') out.push({ type: 'user_talking' })
  if (activity === 'ACTIVITY_END') out.push({ type: 'user_done' })

  const content = object(raw.serverContent) ? raw.serverContent : {}
  if (content.interrupted) out.push({ type: 'interrupted' })
  for (const part of listOf(object(content.modelTurn) ? content.modelTurn.parts : [])) {
    const data = part?.inlineData?.data
    if (typeof data === 'string' && data.length >= MIN_AUDIO_CHARS) out.push({ type: 'audio', data })
  }

  for (const [field, type] of [
    ['inputTranscription', 'in_text'],
    ['outputTranscription', 'out_text'],
  ] as const) {
    const text = object(raw[field]) ? raw[field].text : undefined
    if (typeof text === 'string' && text) out.push({ type, text })
  }
  // 转写也可能放在 serverContent 里
  for (const [field, type] of [
    ['inputTranscription', 'in_text'],
    ['outputTranscription', 'out_text'],
  ] as const) {
    const text = object(content[field]) ? content[field].text : undefined
    if (typeof text === 'string' && text && !(object(raw[field]) ? raw[field].text : undefined)) out.push({ type, text })
  }

  // 同一帧里有转写和 turnComplete 时，转写要排在断句前面
  if (content.turnComplete) out.push({ type: 'turn_complete' })

  if (object(raw.toolCall)) {
    const calls = listOf(raw.toolCall.functionCalls)
      .filter((c) => typeof c?.name === 'string' && typeof c?.id === 'string')
      .map((c) => ({
        id: c?.id,
        name: c?.name,
        args: object(c.args) ? c.args : {},
      }))
    if (calls.length > 0) out.push({ type: 'tool_call', calls })
  }
  if (object(raw.toolCallCancellation)) {
    out.push({ type: 'tool_cancelled', ids: listOf(raw.toolCallCancellation.ids) })
  }
  if (object(raw.goAway)) {
    out.push({ type: 'go_away', timeLeft: String(raw.goAway.timeLeft ?? '') })
  }
  return out
}

/** 除声音外，帧里的文字和参数都先脱敏再往外送、写日志或落库；声音是热路径，原样过。 */
export function redactFrame(frame: LiveFrame, redact: (text: unknown) => string): LiveFrame {
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return redact(value)
    if (Array.isArray(value)) return value.map(clean)
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), clean(v)]))
    return value
  }
  return frame.type === 'audio' ? frame : ({ ...(clean(frame) as LiveFrame), type: frame.type } as LiveFrame)
}
