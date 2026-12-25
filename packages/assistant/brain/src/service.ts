/** 大脑的持有者：当前模型的对话引擎，以及换模型、试用和列模型。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Env, resolveSecretRef } from '@agent-mesh/infra/secrets'
import { Context } from '@deepseek-ai/cordis'
import type { Brain, BrainStatus, BrainTurn } from './brain.ts'
import type { BrainConfig } from './config.ts'
import { DshBrain } from './engine.ts'

const PROBE_TIMEOUT_MS = 30_000
const LIST_TIMEOUT_MS = 8000

export interface BrainServiceOptions {
  ctx: Context
  /** 会话目录。 */
  root: string
  /** 图片目录。 */
  imageRoot: string
  env: Env
  signal: AbortSignal
  now?: () => number
  /** 测试注入的大脑，代替 DSH。 */
  override?: Brain
}

const OFF: BrainStatus = { engine: 'dsh', state: 'error', reason: '助理大脑没有配置' }

export class BrainService {
  readonly #o: BrainServiceOptions
  #config?: BrainConfig
  #report: (error: unknown) => void = () => {}
  #engine?: DshBrain

  constructor(options: BrainServiceOptions) {
    this.#o = options
  }

  /** 按配置启动。返回的对象在换模型后不变，使用方不用重新取。配置里的模型改动在下次 replace 时生效。 */
  open(config: BrainConfig | undefined, report: (error: unknown) => void): Brain {
    this.#config = config
    this.#report = report
    if (config && !this.#o.override) this.#engine = this.#start()
    return {
      turn: (args: BrainTurn) => this.#target.turn(args),
      abort: () => this.#target.abort(),
      compact: () => this.#target.compact(),
      hasHistory: () => this.#target.hasHistory(),
      status: () => this.#o.override?.status() ?? this.#engine?.status() ?? OFF,
    }
  }

  /** 按当前配置重新启动。调用方保证没有轮次在跑；主会话不变，对话接着用。 */
  async replace(): Promise<void> {
    if (!this.#engine) return
    await this.#engine.dispose()
    this.#engine = this.#start()
    await this.#engine.ready
  }

  /** 用候选模型带一个工具实际跑一小轮，在独立的插件树和临时目录里做，不碰主会话。 */
  async probe(model: string): Promise<void> {
    const { env, signal, override } = this.#o
    const config = this.#config
    if (!config || override) return
    const root = await mkdtemp(join(tmpdir(), 'agent-mesh-brain-'))
    const ctx = new Context()
    const brain = new DshBrain({
      ctx,
      root: join(root, 'sessions'),
      imageRoot: join(root, 'images'),
      config: { ...config, model: { ...config.model, id: model }, turnTimeoutMs: PROBE_TIMEOUT_MS },
      apiKey: () => resolveSecretRef(config.model.apiKey, env) as string | undefined,
      signal,
      report: () => {},
    })
    try {
      await brain.ready
      await brain.turn({
        system: '你在做连通检查，不调用工具。',
        input: '只回复一个字：好',
        background: true,
        tools: [{ name: 'noop', description: '不需要调用。', parameters: { type: 'object', properties: {} }, run: async () => null }],
        signal,
      })
    } finally {
      await brain.dispose()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }

  /** 同一供应商能用的对话模型。 */
  async listModels(fetchImpl: typeof fetch = fetch): Promise<string[]> {
    const { env, signal } = this.#o
    const config = this.#config
    if (!config) return []
    const { model } = config
    const key = String(resolveSecretRef(model.apiKey, env) ?? '')
    const google = model.api === 'google-generative-ai'
    const response = await fetchImpl(`${model.baseUrl}/models${google ? '?pageSize=1000' : ''}`, {
      headers: google ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const body = (await response.json()) as { models?: { name?: unknown }[]; data?: { id?: unknown }[] }
    return [...(body.models ?? []).map((m) => m.name), ...(body.data ?? []).map((m) => m.id)]
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.replace(/^models\//, ''))
      .filter((id) => !/embedding|whisper|^tts|image/i.test(id))
  }

  async close(): Promise<void> {
    await this.#engine?.dispose()
  }

  get #target(): Brain {
    const target = this.#o.override ?? this.#engine
    if (!target) throw new Error(OFF.reason)
    return target
  }
  #start(): DshBrain {
    const { ctx, root, imageRoot, env, signal, now } = this.#o
    const snapshot = structuredClone(this.#config!)
    return new DshBrain({
      ctx,
      root,
      imageRoot,
      config: snapshot,
      apiKey: () => resolveSecretRef(snapshot.model.apiKey, env) as string | undefined,
      signal,
      now,
      report: this.#report,
    })
  }
}
