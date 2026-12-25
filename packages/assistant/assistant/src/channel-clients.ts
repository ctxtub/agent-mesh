import type {
  AssistantChannel,
  AssistantChannelDeclaration,
  ChannelDeps,
  ChannelKind,
  ChannelMessage,
  ChannelRef,
  ChannelStatus,
} from '@agent-mesh/contracts/assistant-channel'
import { channelPaths } from '@agent-mesh/infra/private-dir'
import { type Env, resolveSecretRef, type SecretRegistry } from '@agent-mesh/infra/secrets'
import { ensure, reasonOf } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'
import type { AssistantChannelsConfig } from './config.ts'
import type { LogLevel } from './logs.ts'

interface Ports {
  root: string
  env?: Env
  secrets?: SecretRegistry
  now(): number
  receive(message: ChannelMessage): void
  /** 渠道需要用户处理；name 是渠道的显示名。 */
  alert(name: string, text: string): void
  /** 渠道插件自己在会话里回了一句。 */
  replied(to: ChannelRef): void
  transcribe?: ChannelDeps['transcribe']
  log(level: LogLevel, source: string, text: string): void
}

export class AssistantChannels {
  #clients = new Map<ChannelKind, AssistantChannel>()
  #statuses = new Map<ChannelKind, () => ChannelStatus>()
  #private: string[] = []

  constructor(
    private config: AssistantChannelsConfig,
    private declarations: readonly AssistantChannelDeclaration[],
    private p: Ports,
  ) {
    // 先登记全部渠道的密钥和本人标识，任何一个渠道创建失败时写的日志都能抹干净。
    for (const { id, secretField, privateValues } of declarations) {
      const cfg = config[id]
      if (!cfg?.enabled) continue
      const secret = resolveSecretRef(cfg[secretField] as string, p.env)
      if (typeof secret === 'string' && secret.trim()) this.#private.push(secret)
      this.#private.push(...privateValues(cfg))
    }
    for (const declaration of declarations) if (Object.hasOwn(config, declaration.id)) this.#open(declaration, config[declaration.id])
    // 配置与声明表不一致时不静默丢渠道。
    for (const [kind, { enabled }] of Object.entries(config)) if (enabled && !this.#statuses.has(kind)) this.failed(kind, new Error(`${kind}渠道未接入`))
  }

  #open(declaration: AssistantChannelDeclaration, cfg: AssistantChannelsConfig[string]) {
    const { p } = this
    const { id: kind, name, secretField } = declaration
    const enabled = cfg.enabled
    this.#statuses.set(kind, () => ({ kind, enabled, state: 'stopped' }))
    if (!enabled) return
    try {
      const secret = String(resolveSecretRef(cfg[secretField] as string, p.env) ?? '')
      ensure(secret.trim(), `${name}渠道密钥不可用`)
      p.secrets?.set(`assistant:${kind}`, secret)
      const deps: ChannelDeps = {
        ...channelPaths(p.root, kind),
        now: p.now,
        report: (error) => this.#report(kind, error),
        log: (level, text) => p.log(level, name, this.clean(text)),
        alert: (text) => p.alert(name, this.clean(text)),
        onReply: (to) => p.replied(to),
        ...(p.transcribe ? { transcribe: p.transcribe } : {}),
        onMessage: (message) => {
          try {
            ensure(message.channel.kind === kind, '渠道不匹配')
            p.receive(message)
          } catch (error) {
            this.#report(kind, error)
            this.#clients.get(kind)?.finished?.(message.channel)
          }
        },
      }
      const { enabled: _, ...settings } = cfg
      const client = declaration.create({ ...settings, [secretField]: secret }, deps)
      if (!client) throw new Error(`${name}渠道未接入`)
      this.#clients.set(kind, client)
      this.#statuses.set(kind, () => {
        const { state, lastInboundAt, lastError } = client.status()
        return { kind, enabled, state, lastInboundAt, lastError: lastError && this.clean(lastError) }
      })
    } catch (error) {
      this.failed(kind, error)
    }
  }

  /** 配置里的 enabled 改好之后调用：停掉旧连接，需要时重新建立。 */
  async restart(kind: ChannelKind) {
    const declaration = this.declarations.find((d) => d.id === kind)
    if (!declaration || !Object.hasOwn(this.config, kind)) return
    const old = this.#clients.get(kind)
    this.#clients.delete(kind)
    this.p.secrets?.delete(`assistant:${kind}`)
    await old?.close().catch((error) => this.#report(kind, error))
    this.#open(declaration, this.config[kind])
    this.#begin(kind)
  }

  clean(text: string) {
    for (const value of this.#private) text = text.replaceAll(value, '[REDACTED]')
    return sanitize(text)
  }
  #report(kind: ChannelKind, error: unknown) {
    const name = this.declarations.find((d) => d.id === kind)?.name ?? kind
    // 创建渠道时外层还拿不到本对象，本人标识和密钥在这里先抹掉。
    this.p.log('error', name, this.clean(reasonOf(error)))
  }
  private failed(kind: ChannelKind, error: unknown) {
    const lastError = this.clean(reasonOf(error))
    this.#statuses.set(kind, () => ({ kind, enabled: true, state: 'error', lastError }))
    this.#report(kind, error)
  }
  get(kind: ChannelKind) {
    return this.#clients.get(kind)
  }
  statuses() {
    return [...this.#statuses.values()].map((status) => status())
  }
  start() {
    for (const kind of this.#clients.keys()) this.#begin(kind)
  }
  #begin(kind: ChannelKind) {
    try {
      this.#clients.get(kind)?.start()
    } catch (error) {
      this.failed(kind, error)
    }
  }
  async close() {
    for (const [kind, client] of this.#clients) {
      try {
        await client.close()
      } catch (error) {
        this.#report(kind, error)
      }
    }
    for (const kind of this.#statuses.keys()) this.p.secrets?.delete(`assistant:${kind}`)
  }
}
