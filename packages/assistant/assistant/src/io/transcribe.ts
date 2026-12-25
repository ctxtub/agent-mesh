/** 语音转文字：把渠道收到的语音交给 OpenAI 兼容的转写接口。 */
import type { SpeechAudio } from '@agent-mesh/contracts/assistant-channel'
import { type ConfigSection, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { type Env, isSecretRef, resolveSecretRef } from '@agent-mesh/infra/secrets'
import { ensure, object, url } from '@agent-mesh/kernel/errors'

export interface TranscriptionConfig {
  apiKey: string
  baseUrl: string
  model: string
}

/** 第一次没回应就再问一次。6 秒的语音约半秒转完，几分钟的也在十秒内。 */
const TIMEOUTS_MS = [20_000, 40_000]
/** 没人说话的片段，模型会编出一句话来，只能靠它自己给的概率分辨：静音实测 0.70，正常说话 0.04。 */
const NO_SPEECH = 0.6

export const transcriptionSection: ConfigSection = {
  key: 'automation.assistant.transcription',
  parse(input, { label }) {
    const { apiKey, baseUrl, model = 'whisper-1', ...rest } = objectSection(input, label)
    onlyKeys(rest, new Set(), label)
    ensure(isSecretRef(apiKey), `${label}.apiKey must be "env:NAME" or "envfile:/absolute/path#NAME"`)
    ensure(url(baseUrl).protocol === 'https:', `${label}.baseUrl must be an https URL`)
    ensure(typeof model === 'string' && /^\S{1,256}$/.test(model), `Invalid ${label}.model`)
    return { apiKey, baseUrl: String(baseUrl).replace(/\/+$/, ''), model }
  },
  secrets: ({ apiKey }) => [{ field: 'apiKey', value: apiKey }],
}

/** 返回转写函数。没有听到说话时得到空串；超时重问一次，其余错误直接抛出，原因里不带密钥和接口返回的内容。 */
export function transcriber(config: TranscriptionConfig, { env, signal, fetch: fetchImpl = fetch }: { env?: Env; signal: AbortSignal; fetch?: typeof fetch }) {
  return async (audio: SpeechAudio): Promise<string> => {
    const key = String(resolveSecretRef(config.apiKey, env) ?? '').trim()
    ensure(key, '语音转写密钥不可用', -32004)
    for (const ms of TIMEOUTS_MS) {
      const timeout = AbortSignal.timeout(ms)
      try {
        return await ask(config, key, audio, AbortSignal.any([signal, timeout]), fetchImpl)
      } catch (error) {
        signal.throwIfAborted()
        if (!timeout.aborted) throw error
      }
    }
    throw new Error(`语音转写没有回应，问了 ${TIMEOUTS_MS.length} 次`)
  }
}

async function ask({ baseUrl, model }: TranscriptionConfig, key: string, audio: SpeechAudio, signal: AbortSignal, fetchImpl: typeof fetch) {
  const body = new FormData()
  body.set('model', model)
  body.set('language', 'zh')
  body.set('response_format', 'verbose_json')
  body.set('file', new Blob([Buffer.from(audio.data)], { type: audio.type }), audio.name)
  // 报错只写状态码和固定说法：响应里可能有用户说的话。
  let response: Response
  try {
    response = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${key}` },
      body,
      signal,
    })
  } catch {
    throw new Error('语音转写接口连接失败')
  }
  ensure(response.ok, `语音转写接口 HTTP ${response.status}`)
  const data: unknown = await response.json().catch(() => undefined)
  if (!object(data) || typeof data.text !== 'string') throw new Error('语音转写接口没有返回文字')
  const segments = Array.isArray(data.segments) ? data.segments.filter(object) : []
  const silent = segments.length > 0 && segments.every((s) => typeof s.no_speech_prob === 'number' && s.no_speech_prob >= NO_SPEECH)
  return silent ? '' : data.text.trim()
}
