/**
 * 网页可改的助理设置。
 * mesh.json 是基准，改动存库并在启动时叠加；人设与规则沿用主节点状态目录里的文件。
 * 每次改动记下前后取值，恢复就是把那一次改动前的取值再写一遍。
 * 密钥、令牌、地址不在可改之列；连接只能启用和停用。
 */
import { rm } from 'node:fs/promises'
import { BARGE_IN_MODES } from '@agent-mesh/contracts/assistant-voice'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { normalizePatrolTimes, parseQuietHours, parseTimeOfDay } from './clock.ts'
import type { AssistantConfig } from './config.ts'
import type { Assistant } from './service.ts'

type Loose = Record<string, any>
type Value = string | number | boolean | string[] | null
export interface SettingChange {
  key: string
  from: Value
  to: Value
}
interface Entry {
  id: string
  at: number
  changes: SettingChange[]
}

const BUCKET = 'assistant-settings'
const HISTORY_MAX = 100
const TEXT_MAX = 60_000
/** 正文保存在文件里，null 表示用内置默认。 */
const TEXT_KEYS = ['persona', 'rules']
const MODEL_KEY = 'brain.model.id'

const bool = (v: unknown) => typeof v === 'boolean'
const within = (min: number, max: number) => (v: unknown) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
const oneOf = (list: readonly string[]) => (v: unknown) => typeof v === 'string' && list.includes(v)
const RULES: Record<string, (v: unknown) => boolean> = {
  executor: (v) => typeof v === 'string' && v.length <= 128 && /^(auto|[\w.-]+\/[\w.-]+)$/.test(v),
  maxRunning: within(1, 100),
  stallMinutes: within(1, 10080),
  [MODEL_KEY]: (v) => typeof v === 'string' && /^\S{1,256}$/.test(v),
  'memory.enabled': bool,
  'memory.recallBudget': oneOf(['low', 'mid', 'high']),
  'patrol.enabled': bool,
  'patrol.times': (v) =>
    Array.isArray(v) && v.length > 0 && v.length <= 24 && v.every((t) => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t) && parseTimeOfDay(t) !== null),
  'patrol.quietHours': (v) => typeof v === 'string' && parseQuietHours(v) !== null,
  'voice.enabled': bool,
  'voice.bargeIn': oneOf(BARGE_IN_MODES),
}
/** voices 是语音包给出的音色。 */
const ruleOf = (key: string, voices: readonly string[]) => {
  if (key === 'voice.voice') return oneOf(voices)
  if (/^channels\.[\w-]+\.enabled$/.test(key)) return bool
  return Object.hasOwn(RULES, key) ? RULES[key] : undefined
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function owner(config: AssistantConfig, key: string) {
  const path = key.split('.')
  const leaf = path.pop()!
  let at: Loose | undefined = config
  for (const part of path) at = at && Object.hasOwn(at, part) ? at[part] : undefined
  return object(at) && Object.hasOwn(at, leaf) ? { at: at as Loose, leaf } : undefined
}
const read = (config: AssistantConfig, key: string): Value | undefined => {
  const found = owner(config, key)
  return found?.at[found.leaf]
}
function write(config: AssistantConfig, key: string, value: Value) {
  const found = owner(config, key)
  if (found) found.at[found.leaf] = value
}

/** 启动时把库里的改动叠加到配置上，返回叠加前的取值。配置里已经没有的项直接忽略。 */
export function applyStoredSettings(config: AssistantConfig, store: Pick<Store, 'get'>, voices: readonly string[]): AssistantConfig {
  const base = structuredClone(config)
  const { values = {} } = (store.get(BUCKET, 'current') as { values?: Record<string, Value> } | undefined) ?? {}
  for (const [key, value] of Object.entries(values)) {
    // 连接在 mesh.json 里没有启用时，信息可能不全，不由网页打开。
    if (!ruleOf(key, voices)?.(value) || (isConnection(key) && read(base, key) !== true)) continue
    write(config, key, value)
  }
  return base
}
const isConnection = (key: string) => key.startsWith('channels.')

export interface SettingsPorts {
  config: AssistantConfig
  base: AssistantConfig
  store: Pick<Store, 'get' | 'put'>
  assistant: Assistant
  /** 语音包给出的音色；没有语音包时为空。 */
  voices: readonly string[]
  inCall(): boolean
  toggleChannel(kind: string, enabled: boolean): Promise<void>
  /** 用候选模型实际跑一小轮，不可用时抛错。 */
  probeModel(id: string): Promise<void>
  /** 排在当前轮次之后换上新模型。 */
  replaceBrain(): void
  listModels(): Promise<string[]>
}

export class AssistantSettings {
  #queue: Promise<unknown> = Promise.resolve()
  constructor(private readonly p: SettingsPorts) {}

  #history() {
    return (this.p.store.get(BUCKET, 'history') as { entries: Entry[] } | undefined)?.entries ?? []
  }

  view() {
    const { config } = this.p
    return {
      model: config.brain?.model.id ?? '',
      // 只有配置齐全、能在网页上启停的连接才带这一项。
      switches: ['voice.enabled', ...Object.keys(config.channels ?? {}).map((kind) => `channels.${kind}.enabled`)].flatMap((key) =>
        this.#editable(key) ? [{ key, enabled: read(config, key) === true }] : [],
      ),
      history: this.#history()
        .toReversed()
        .map(({ id, at, changes }) => ({
          id,
          at,
          changes: changes.map((c) => (TEXT_KEYS.includes(c.key) ? { key: c.key, from: c.from !== null, to: c.to !== null } : c)),
        })),
    }
  }

  async options() {
    const current = this.p.config.brain?.model.id
    const [models, agents] = await Promise.all([
      this.p.listModels().catch(() => [] as string[]),
      (this.p.assistant.p.agents?.() ?? Promise.resolve([])).catch(() => []),
    ])
    return {
      models: [...new Set([...(current ? [current] : []), ...models])].sort(),
      executors: [...new Set([this.p.config.executor, ...agents.map((a) => a.id)])].filter((id) => id && id !== 'auto').sort(),
      voices: [...this.p.voices],
    }
  }

  #editable(key: string) {
    if (TEXT_KEYS.includes(key)) return true
    if (!ruleOf(key, this.p.voices) || owner(this.p.config, key) === undefined) return false
    if (key.startsWith('voice.')) return Boolean(this.p.config.voice?.apiKeys.length)
    return !isConnection(key) || read(this.p.base, key) === true
  }

  /** 一次只处理一处改动，避免两个页面同时改时前后取值记错。 */
  change(args: Loose): Promise<{ id: string | null }> {
    const run = this.#queue.then(() => this.#change(args))
    this.#queue = run.catch(() => {})
    return run
  }

  async #change(args: Loose) {
    let wanted = args.changes
    if (args.restore !== undefined) {
      const entry = this.#history().find((e) => e.id === args.restore)
      if (!entry) throw new MeshError(-32602, '找不到这条修改记录')
      wanted = Object.fromEntries(entry.changes.map((c) => [c.key, c.from]))
    }
    ensure(object(wanted) && Object.keys(wanted).length > 0, '没有要改的设置')
    const changes: SettingChange[] = []
    for (const [key, raw] of Object.entries(wanted as Record<string, unknown>)) {
      if (!this.#editable(key)) throw new MeshError(-32602, '这项设置不能在网页上改')
      if (TEXT_KEYS.includes(key)) {
        ensure(raw === null || (typeof raw === 'string' && raw.trim() && raw.length <= TEXT_MAX), `正文不能为空，最多 ${TEXT_MAX} 字`)
        const now = await this.p.assistant.settings(key)
        changes.push({ key, from: now.custom ? now.text : null, to: raw as string | null })
        continue
      }
      if (!ruleOf(key, this.p.voices)!(raw)) throw new MeshError(-32602, '设置的取值无效')
      changes.push({ key, from: read(this.p.config, key)!, to: key === 'patrol.times' ? normalizePatrolTimes(raw) : (raw as Value) })
    }
    const effective = changes.filter((c) => !same(c.from, c.to))
    if (!effective.length) return { id: null }
    const changed = new Map(effective.map((c) => [c.key, c.to]))
    if ([...changed.keys()].some((key) => key.startsWith('voice.')) && this.p.inCall()) throw new MeshError(-32004, '正在通话，挂断后再改')
    if (changed.has(MODEL_KEY)) await this.p.probeModel(changed.get(MODEL_KEY) as string)

    for (const { key, to } of effective) {
      if (TEXT_KEYS.includes(key)) {
        const file = this.p.assistant.path(key)
        if (to === null) await rm(file, { force: true })
        else await atomicWrite(file, to as string)
      } else write(this.p.config, key, to)
    }
    const entry: Entry = { id: uid(), at: this.p.assistant.p.now(), changes: effective }
    this.#save(effective, entry)
    // 新时间从现在算起，不补跑今天已经过去的时点。
    if (changed.get('patrol.enabled') === true || changed.has('patrol.times')) this.p.assistant.patrol.skipPast(entry.at)
    if (changed.has(MODEL_KEY)) this.p.replaceBrain()
    for (const [key, to] of changed) if (key.startsWith('channels.')) await this.p.toggleChannel(key.split('.')[1], to === true)
    return { id: entry.id }
  }

  #save(changes: SettingChange[], entry: Entry) {
    const values = { ...(this.p.store.get(BUCKET, 'current') as { values?: Record<string, Value> } | undefined)?.values }
    for (const { key, to } of changes) {
      if (TEXT_KEYS.includes(key)) continue
      // 改回 mesh.json 的取值就不再单独保存，之后改配置文件仍然有效。
      if (same(to, read(this.p.base, key))) delete values[key]
      else values[key] = to
    }
    this.p.store.put(BUCKET, 'current', { values, updatedAt: entry.at })
    this.p.store.put(BUCKET, 'history', { entries: [...this.#history(), entry].slice(-HISTORY_MAX) })
  }
}
