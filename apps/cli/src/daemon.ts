/** 装配根：读配置、占用实例锁、打开存储，把整棵插件树交给底座挂载。 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  configSections,
  type PluginTable,
  pluginEnv,
  pluginNames,
  pluginStorage,
  pluginTree,
  runtimePlugin,
  runtimePlugins,
  sectionsOf,
} from '@agent-mesh/base'
import { type StorageEntry, storageTable } from '@agent-mesh/contracts/storage'
import { type HostLookup, type MeshPlugin, type ProvidedPort, provide } from '@agent-mesh/host'
import { Host } from '@agent-mesh/host/host'
import { pluginAssets } from '@agent-mesh/host/registry'
import { deviceRoot, type MeshConfig, validateConfig } from '@agent-mesh/infra/config'
import { checkConfig } from '@agent-mesh/infra/config/check'
import { envFileFor, loadEnvFile } from '@agent-mesh/infra/env-file'
import { HostIdentities } from '@agent-mesh/infra/host-identities'
import { type Env, SecretRegistry } from '@agent-mesh/infra/secrets'
import { ensure } from '@agent-mesh/kernel/errors'
import { InstanceLock, Store } from '@agent-mesh/store'
import { $driverOverrides } from '@agent-mesh/tasks'
import type { A2AServer } from '@agent-mesh/transport-http'
import { $controlSocket, $operatorToken } from '@agent-mesh/transport-ipc'

type Loose = Record<string, any>

const pluginFor = (name: unknown): Loose => runtimePlugin(name)

/** `agent-mesh config check` 的装配入口：插件解析面与清单 env 声明在此注入。 */
export function checkConfigFile(path: string) {
  return checkConfig(path, { plugins: pluginFor, pluginEnv: pluginEnv(), sections: configSections })
}

export function pluginCliHelp(): string[] {
  return Object.values(runtimePlugins).flatMap((plugin) => (plugin.cli ? [plugin.cli.help] : []))
}

/** 宿主插件自己的本机命令；没有这个插件或它没有命令时返回 undefined。 */
export function pluginCli(name = '') {
  const cli = Object.hasOwn(runtimePlugins, name) ? runtimePlugins[name].cli : undefined
  if (!cli) return
  return {
    options: cli.options,
    run(args: string[], flags: Loose): Promise<number> {
      const configPath = flags.config ?? cli.defaultConfig?.(args)
      ensure(typeof configPath === 'string', 'Plugin commands require --config FILE')
      loadEnvFile(envFileFor(configPath))
      const config = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')), process.env, {
        plugins: pluginFor,
        sections: configSections,
      })
      const agents = Object.entries(config.agents)
        .filter(([, agent]) => agent.plugin === name)
        .map(([id, agent]) => ({ ...agent, id }))
      return cli.run(args, { stateDir: config.stateDir, config, agents, flags })
    },
  }
}

/** 全部持久化资产：底座、各能力与各宿主适配的登记合并；重名直接报错。 */
export function storageRegistry(host: Pick<Host, 'plugins'>, plugins: PluginTable = runtimePlugins): StorageEntry[] {
  return storageTable(pluginAssets(host.plugins), pluginStorage(plugins))
}

export interface MeshNodeOptions {
  /** 只供测试隔离设备服务目录，不是配置项。 */
  instanceRoot?: string
  /** 按 Agent id 替换驱动。 */
  drivers?: Map<string, any>
  env?: Env
  configPath?: string
  plugins?: PluginTable
  /** 叠加的插件：同名替换默认实现，其余追加。 */
  extra?: readonly MeshPlugin[]
  /** 覆盖或补充装配根提供的外部实现（时钟、出站请求等）。 */
  ports?: readonly ProvidedPort[]
}

export class MeshNode {
  readonly config: MeshConfig
  host!: Host
  store!: Store
  socket!: string
  adminToken!: string
  readonly #o: Required<Pick<MeshNodeOptions, 'instanceRoot' | 'env' | 'plugins' | 'ports'>> & MeshNodeOptions
  readonly #hosts: HostLookup
  readonly #tree: readonly MeshPlugin[]
  readonly #secrets: SecretRegistry
  #lock?: InstanceLock
  #closing?: Promise<void>

  constructor(config: unknown, options: MeshNodeOptions = {}) {
    this.#o = { instanceRoot: deviceRoot(), env: process.env, plugins: runtimePlugins, ports: [], ...options }
    const { plugins, env, extra } = this.#o
    this.#tree = pluginTree(plugins, extra)
    this.#hosts = { get: (name) => runtimePlugin(name, plugins), names: () => pluginNames(plugins) }
    this.config = validateConfig(config, env, { plugins: this.#hosts.get as never, sections: sectionsOf(this.#tree) })
    this.#secrets = new SecretRegistry(this.config)
  }

  /** 根上下文，按服务名取已启动的服务，如 ctx.meshEngine。 */
  get ctx(): Host['ctx'] {
    return this.host.ctx
  }
  get http(): A2AServer {
    return this.host.ctx.meshHttp
  }

  async start(): Promise<this> {
    for (const warning of this.config.warnings) console.warn(`[config] ${warning}`)
    try {
      this.#openState()
      const identities = new HostIdentities(this.config, this.#o.configPath, this.socket, this.#secrets)
      for (const [id, { path }] of identities.files) this.config.agents[id].hostFile = path
      this.host = await Host.create({
        config: this.config,
        store: this.store,
        plugins: this.#tree,
        hosts: this.#hosts,
        env: this.#o.env,
        secrets: this.#secrets,
        identities,
        configPath: this.#o.configPath,
        configSections: sectionsOf(this.#tree),
        redact: () => [this.adminToken],
        ports: [
          provide($controlSocket, this.socket),
          provide($operatorToken, this.adminToken),
          ...(this.#o.drivers ? [provide($driverOverrides, this.#o.drivers)] : []),
          ...this.#o.ports,
        ],
      })
      storageRegistry(this.host, this.#o.plugins)
      await this.host.start()
      return this
    } catch (error) {
      await this.close()
      throw error
    }
  }

  /** 实例锁、状态目录、控制 socket、存储与 operator 凭据。 */
  #openState(): void {
    const { stateDir, nodeId, db } = this.config
    this.#lock = new InstanceLock(join(this.#o.instanceRoot, 'instance.sqlite'))
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    ensure(!lstatSync(stateDir).isSymbolicLink(), 'State directory cannot be a symlink')
    chmodSync(stateDir, 0o700)
    this.socket = join(this.#o.instanceRoot, 'control.sock')
    if (existsSync(this.socket)) {
      ensure(lstatSync(this.socket).isSocket(), 'Refusing to remove a non-socket path')
      unlinkSync(this.socket)
    }
    this.store = new Store(db)
    const owner = this.store.get('system', 'nodeId')
    ensure(!owner || owner === nodeId, 'State belongs to a different nodeId')
    this.store.put('system', 'nodeId', nodeId)
    if (this.store.get('system', 'replica-epoch') === undefined) this.store.put('system', 'replica-epoch', randomBytes(32).toString('hex'))
    const file = join(stateDir, 'operator.json')
    if (!existsSync(file)) writeFileSync(file, `${JSON.stringify({ token: randomBytes(32).toString('hex') })}\n`, { mode: 0o600, flag: 'wx' })
    const stat = lstatSync(file)
    ensure(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Operator credential file must be private')
    this.adminToken = JSON.parse(readFileSync(file, 'utf8')).token
    ensure(typeof this.adminToken === 'string' && this.adminToken.length >= 32, 'Invalid operator credential')
  }

  /** 停止接入新请求，关闭全部模块，再断开调用方；重复调用等同一次关闭。 */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      await this.host?.close()
      this.store?.close()
      this.#lock?.close()
    })()
    return this.#closing
  }
}
