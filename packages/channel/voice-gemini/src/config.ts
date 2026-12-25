/** automation.assistant.voice 段。 */
import { BARGE_IN_MODES, type VoiceConfig } from '@agent-mesh/contracts/assistant-voice'
import type { ConfigSection } from '@agent-mesh/infra/config'
import { isSecretRef } from '@agent-mesh/infra/secrets'
import { ensure, integer, MeshError, object, str } from '@agent-mesh/kernel/errors'

/** Gemini Live 的预置音色。 */
export const voices: readonly string[] = Object.freeze(['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'])
export const defaults: VoiceConfig = Object.freeze({
  enabled: false,
  apiKeys: [],
  model: 'gemini-live-1',
  voice: 'Aoede',
  // auto 允许电脑插话，手机放音期间送静音。真机上残余回声被误判为人声，电脑 0 次、手机一通 5 次。
  bargeIn: 'auto',
  silenceMs: 1200,
  maxCallMs: 30 * 60_000,
})

export function voiceConfig(raw: unknown): VoiceConfig {
  const label = 'automation.assistant.voice'
  if (!object(raw)) throw new MeshError(-32602, `Invalid ${label}`)
  ensure(
    Object.keys(raw).every((k) => Object.hasOwn(defaults, k)),
    `Unknown field in ${label}`,
  )
  const { enabled, apiKeys, model, voice, bargeIn, silenceMs, maxCallMs } = { ...defaults, ...raw } as VoiceConfig
  ensure(typeof raw.enabled === 'boolean', `Invalid ${label}.enabled`)
  ensure(
    Array.isArray(apiKeys) && (!enabled || apiKeys.length > 0) && apiKeys.every(isSecretRef),
    `${label}.apiKeys must list env:NAME or envfile:/absolute/path#NAME`,
  )
  ensure(str(model, 'voice.model', 256).trim(), 'Invalid voice.model')
  ensure(voices.includes(voice), 'Invalid voice.voice')
  ensure(BARGE_IN_MODES.includes(bargeIn), 'Invalid voice.bargeIn')
  return {
    enabled,
    apiKeys: [...new Set(apiKeys)],
    model: model.trim(),
    voice,
    bargeIn,
    silenceMs: integer(silenceMs, defaults.silenceMs, 400, 5000),
    maxCallMs: integer(maxCallMs, defaults.maxCallMs, 1, 0x7fffffff),
  }
}

export const voiceSection: ConfigSection = {
  key: 'automation.assistant.voice',
  parse: voiceConfig,
  secrets: ({ enabled, apiKeys }) => (enabled && Array.isArray(apiKeys) ? apiKeys.map((value, i) => ({ field: `apiKeys.${i}`, value })) : []),
}
