/** automation.assistant 段：助理、渠道表、巡查和记忆。大脑、语音和各渠道由所属的包校验。 */
import type { BrainConfig } from '@agent-mesh/brain'
import type { ChannelSettings } from '@agent-mesh/contracts/assistant-channel'
import type { VoiceConfig } from '@agent-mesh/contracts/assistant-voice'
import { type ConfigSection, type Loose, onlyKeys } from '@agent-mesh/infra/config'
import { ensure, integer, object } from '@agent-mesh/kernel/errors'
import { DEFAULT_PATROL_TIMES, DEFAULT_QUIET_HOURS, normalizePatrolTimes, parseQuietHours, parseTimeOfDay } from './clock.ts'
import { type TranscriptionConfig, transcriptionSection } from './io/transcribe.ts'

declare module '@agent-mesh/infra/config' {
  interface AutomationConfig {
    assistant?: AssistantConfig
  }
}

export type AssistantChannelsConfig = Record<string, ChannelSettings>

export interface AssistantConfig {
  voice?: VoiceConfig
  brain?: BrainConfig
  channels?: AssistantChannelsConfig
  /** 助理主动说的话先推哪个渠道，失败改发个人对话；不写就直接发个人对话。 */
  push?: string
  transcription?: TranscriptionConfig
  patrol: { enabled: boolean; times: string[]; quietHours: string; timeZone: string }
  enabled: boolean
  executor: string
  maxRunning: number
  stallMinutes: number
  tickMs: number
  memory: { enabled: boolean; recallBudget: string; mcp: string; maxTokens: number; timeoutMs: number }
}

function parseAssistant(input: unknown, children: Loose): AssistantConfig {
  const a = input as Partial<AssistantConfig>
  ensure(object(a), 'Invalid automation.assistant')
  onlyKeys(a, new Set(['enabled', 'executor', 'maxRunning', 'stallMinutes', 'tickMs', 'memory', 'patrol', 'push']), 'automation.assistant')
  const { enabled = false, executor = 'auto', push } = a
  ensure(
    push === undefined || (typeof push === 'string' && Object.hasOwn((children.channels ?? {}) as Loose, push)),
    'automation.assistant.push must name a channel in automation.assistant.channels',
  )
  const patrol: Partial<AssistantConfig['patrol']> = a.patrol === undefined ? {} : a.patrol
  ensure(object(patrol), 'Invalid automation.assistant.patrol')
  onlyKeys(patrol, new Set(['enabled', 'times', 'quietHours', 'timeZone']), 'automation.assistant.patrol')
  const { enabled: patrolEnabled = true, times = DEFAULT_PATROL_TIMES, quietHours = DEFAULT_QUIET_HOURS, timeZone = 'Asia/Shanghai' } = patrol
  ensure(
    typeof patrolEnabled === 'boolean' &&
      Array.isArray(times) &&
      times.length &&
      times.every((t) => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t) && parseTimeOfDay(t) !== null),
    'Invalid automation.assistant.patrol times or enabled',
  )
  ensure(typeof quietHours === 'string' && parseQuietHours(quietHours), 'Invalid automation.assistant.patrol.quietHours')
  ensure(typeof timeZone === 'string', 'Invalid automation.assistant.patrol.timeZone')
  new Intl.DateTimeFormat('en-US', { timeZone })
  const memory: Partial<AssistantConfig['memory']> = a.memory === undefined ? {} : a.memory
  ensure(
    typeof enabled === 'boolean' && typeof executor === 'string' && /^(auto|[\w.-]+\/[\w.-]+)$/.test(executor),
    'Invalid automation.assistant executor or enabled',
  )
  ensure(object(memory), 'Invalid automation.assistant.memory')
  onlyKeys(memory, new Set(['enabled', 'recallBudget', 'mcp', 'maxTokens', 'timeoutMs']), 'automation.assistant.memory')
  const { enabled: recall = false, recallBudget = 'low', mcp = 'hindsight' } = memory
  ensure(typeof mcp === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mcp), 'Invalid automation.assistant.memory.mcp')
  ensure(typeof recall === 'boolean' && ['low', 'mid', 'high'].includes(recallBudget), 'Invalid automation.assistant.memory')
  ensure(!enabled || children.brain !== undefined, 'automation.assistant.brain is required when assistant is enabled')
  return {
    ...children,
    enabled,
    executor,
    ...(push ? { push } : {}),
    patrol: { enabled: patrolEnabled, times: normalizePatrolTimes(times), quietHours, timeZone },
    maxRunning: integer(a.maxRunning, 3, 1, 100),
    stallMinutes: integer(a.stallMinutes, 20, 1, 10080),
    tickMs: integer(a.tickMs, 5000, 1000, 60000),
    memory: { enabled: recall, recallBudget, mcp, maxTokens: integer(memory.maxTokens, 1500, 1, 100000), timeoutMs: integer(memory.timeoutMs, 5000, 1, 60000) },
  }
}

const channels: ConfigSection = {
  key: 'automation.assistant.channels',
  parse(input, { children }) {
    ensure(object(input), 'Invalid automation.assistant.channels')
    onlyKeys(input as Loose, new Set(), 'automation.assistant.channels')
    return children
  },
}

export const assistantSections: readonly ConfigSection[] = [
  { key: 'automation.assistant', parse: (input, { children }) => parseAssistant(input, children) },
  channels,
  transcriptionSection,
]
