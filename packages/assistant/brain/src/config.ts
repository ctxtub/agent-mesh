/** automation.assistant.brain 段：模型、思考深度和单轮时限。 */
import { boundedString, type ConfigSection, type Loose, onlyKeys } from '@agent-mesh/infra/config'
import { isSecretRef } from '@agent-mesh/infra/secrets'
import { ensure, integer, MeshError, object, url } from '@agent-mesh/kernel/errors'
import { Value } from '@sinclair/typebox/value'

export type BrainThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high'
export type BrainModelApi = 'google-generative-ai' | 'openai-completions'
export interface BrainConfig {
  model: {
    provider: string
    api: BrainModelApi
    baseUrl: string
    id: string
    reasoning: boolean
    /** 模型能看图。 */
    images: boolean
    contextWindow: number
    maxTokens: number
    apiKey: string
  }
  thinking: BrainThinkingLevel
  turnTimeoutMs: number
}

const BRAIN_THINKING_LEVELS: readonly BrainThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high']
const BRAIN_MODEL_APIS: readonly BrainModelApi[] = ['google-generative-ai', 'openai-completions']

function parseBrain(input: unknown): BrainConfig {
  ensure(object(input), 'Invalid automation.assistant.brain')
  const b = input as Loose
  onlyKeys(b, new Set(['model', 'thinking', 'turnTimeoutMs']), 'automation.assistant.brain')
  const thinking = b.thinking === undefined ? 'off' : b.thinking
  ensure(typeof thinking === 'string' && BRAIN_THINKING_LEVELS.includes(thinking as BrainThinkingLevel), 'Invalid automation.assistant.brain.thinking')
  const turnTimeoutMs = integer(b.turnTimeoutMs as number | undefined, 120000, 1000, 600000)
  ensure(object(b.model), 'Invalid automation.assistant.brain.model')
  const m = b.model as Loose
  onlyKeys(m, new Set(['provider', 'api', 'baseUrl', 'id', 'reasoning', 'images', 'contextWindow', 'maxTokens', 'apiKey']), 'automation.assistant.brain.model')
  ensure(typeof m.provider === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(m.provider), 'Invalid automation.assistant.brain.model.provider')
  ensure(typeof m.api === 'string' && BRAIN_MODEL_APIS.includes(m.api as BrainModelApi), 'Invalid automation.assistant.brain.model.api')
  let baseUrl: URL
  try {
    baseUrl = url(m.baseUrl)
  } catch {
    throw new MeshError(-32602, 'automation.assistant.brain.model.baseUrl must be an https URL')
  }
  ensure(
    baseUrl.protocol === 'https:' && !baseUrl.search && !baseUrl.username && !baseUrl.password,
    'automation.assistant.brain.model.baseUrl must be an https URL',
  )
  ensure(Value.Check(boundedString(256), m.id) && (m.id as string).trim().length > 0, 'Invalid automation.assistant.brain.model.id')
  const reasoning = m.reasoning === undefined ? false : m.reasoning
  ensure(typeof reasoning === 'boolean', 'Invalid automation.assistant.brain.model.reasoning')
  const images = m.images === undefined ? true : m.images
  ensure(typeof images === 'boolean', 'Invalid automation.assistant.brain.model.images')
  const contextWindow = integer(m.contextWindow as number | undefined, 200000, 1024, 10000000)
  const maxTokens = integer(m.maxTokens as number | undefined, 8192, 256, 200000)
  ensure(isSecretRef(m.apiKey), 'automation.assistant.brain.model.apiKey must be "env:NAME" or "envfile:/absolute/path#NAME"')
  return {
    model: {
      provider: m.provider as string,
      api: m.api as BrainModelApi,
      baseUrl: (m.baseUrl as string).replace(/\/+$/, ''),
      id: m.id as string,
      reasoning: reasoning as boolean,
      images: images as boolean,
      contextWindow,
      maxTokens,
      apiKey: m.apiKey as string,
    },
    thinking: thinking as BrainThinkingLevel,
    turnTimeoutMs,
  }
}

export const brainSection: ConfigSection = {
  key: 'automation.assistant.brain',
  parse: parseBrain,
  secrets: ({ model }) => (object(model) ? [{ field: 'model.apiKey', value: model.apiKey }] : []),
}
