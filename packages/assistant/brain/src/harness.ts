/**
 * DSH 组件栈：把 DeepSeek Harness 的会话、工具、压缩、重试和模型协议插件挂到给定的上下文下。
 *
 * 这些包只在助理启用时才加载。它们提供的服务名（agents、sessions、llm……）与 Mesh 的
 * mesh* 服务不重名，挂在同一棵插件树上；卸载返回的 fiber 即全部关闭。
 */
import { createRequire } from 'node:module'
import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { BrainConfig } from './config.ts'
import { IMAGE_BYTES, IMAGE_STEP, REQUEST_IMAGES } from './images.ts'

export type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
export type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 密钥引用名。真正的值由下面的 credentials 服务在每次请求时现取，不写进环境变量。 */
const KEY_REF = 'MESH_ASSISTANT_API_KEY'
/** 模型返回里的推理档位没有声明表，按通用拼法逐级传递。 */
const EFFORTS = { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' }

export interface Harness {
  fiber: Fiber
  ctx: Context
  agents: AgentRegistry
  sessions: SessionStore
  persistence: SessionPersistence
  compaction: CompactionEngine
  tokenMeter: TokenMeter
  attachments: AttachmentStore
  createUserMessage: typeof import('@deepseek-ai/dsh-llm').createUserMessage
}

/** 随产品安装的 DSH 版本。 */
export const harnessVersion = (): string => (createRequire(import.meta.url)('@deepseek-ai/dsh-agent-loop/package.json') as { version: string }).version

/** 按依赖顺序加载，配置写在各自旁边；名称都是字面量，便于核对安装清单。 */
async function loadPlugins({ config: { model }, sessionRoot, imageRoot }: MountOptions): Promise<(readonly [unknown, unknown?])[]> {
  const entries: [Promise<unknown>, unknown?][] = [
    [import('@deepseek-ai/dsh-llm')],
    [import('@deepseek-ai/dsh-session-store')],
    [import('@deepseek-ai/dsh-session-persistence-jsonl'), { root: sessionRoot, compression: 'none' }],
    [import('@deepseek-ai/dsh-session-data-persisted')],
    [import('@deepseek-ai/dsh-session-projection')],
    [import('@deepseek-ai/dsh-system-prompt'), { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '', personaSuffix: '' }],
    [import('@deepseek-ai/dsh-agent')],
    [import('@deepseek-ai/dsh-tools')],
    [import('@deepseek-ai/dsh-tool-registry-native')],
    [import('@deepseek-ai/dsh-token-meter')],
    [
      import('@deepseek-ai/dsh-compaction-basic'),
      // 用到七成五就压缩；上下文溢出时先压缩再重试同一次请求，工具不会重放。
      { thresholdRatio: 0.75, headroomTokens: Math.min(model.maxTokens, Math.floor(model.contextWindow / 8)) },
    ],
    // 图片超出一次请求的上限时省略最早的。它还让会话认得省略记录，要在恢复会话之前加载。
    [import('@deepseek-ai/dsh-compaction-image-offload')],
    // 大图解码要几百兆内存，一次只处理一张。
    [import('@deepseek-ai/dsh-attachment-local'), { dshHome: imageRoot, maxImageBytes: IMAGE_BYTES, imageCompressionConcurrency: 1 }],
    [import('@deepseek-ai/dsh-llm-retry')],
    [import('@deepseek-ai/dsh-agent-loop')],
    [
      import('@deepseek-ai/dsh-llm-pi-ai'),
      {
        providers: {
          [model.provider]: {
            apiKeyEnv: KEY_REF,
            api: model.api,
            baseURL: model.baseUrl,
            retryPolicy: { mode: 'normal', maxRetries: 3 },
            maxRequestImages: REQUEST_IMAGES,
            imageOffloadCountQuantum: IMAGE_STEP,
            models: [
              {
                id: model.id,
                contextWindow: model.contextWindow,
                maxTokens: model.maxTokens,
                reasoningEfforts: model.reasoning ? EFFORTS : false,
                input: model.images ? ['text', 'image'] : ['text'],
              },
            ],
          },
        },
      },
    ],
  ]
  return Promise.all(
    entries.map(async ([loading, options]) => {
      const module = (await loading) as { default?: unknown }
      return [module.default ?? module, options] as const
    }),
  )
}

export interface MountOptions {
  config: BrainConfig
  /** 会话目录，JSONL 明文，目录 0700、文件 0600。 */
  sessionRoot: string
  /** 会话里图片的存放目录。 */
  imageRoot: string
  apiKey(): string | undefined
}

export async function mountHarness(parent: Context, options: MountOptions): Promise<Harness> {
  const { apiKey } = options
  const [plugins, { createUserMessage }] = await Promise.all([loadPlugins(options), import('@deepseek-ai/dsh-llm')])
  let ctx!: Context
  const fiber = parent.plugin({
    name: 'mesh-harness',
    async apply(inner: Context) {
      ctx = inner
      inner.provide(
        'credentials' as never,
        {
          resolve: async (ref: string) => {
            const value = ref === KEY_REF ? apiKey() : undefined
            return value ? { value } : undefined
          },
          readRecord: async () => undefined,
          listRecords: async () => [],
        } as never,
      )
      for (const [plugin, settings] of plugins) await (inner.plugin(plugin as Plugin.Object<unknown>, settings) as unknown as Fiber).await()
    },
  } as Plugin.Object<void>) as unknown as Fiber
  try {
    await fiber.await()
    const need = <T>(name: string): T => {
      const service = ctx.get(name as never) as T | undefined
      if (!service) throw new Error(`DSH 组件 ${name} 没有启动`)
      return service
    }
    return {
      fiber,
      ctx,
      agents: need('agents'),
      sessions: need('sessions'),
      persistence: need('sessionPersistence'),
      compaction: need('compaction'),
      tokenMeter: need('tokenMeter'),
      attachments: need('attachments'),
      createUserMessage,
    }
  } catch (error) {
    await fiber.dispose()
    throw error
  }
}
