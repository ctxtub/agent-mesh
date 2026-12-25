/** 守护默认挂载的插件清单。命令行、配置校验和存储登记都由它派生。 */

import caller from '@agent-mesh/adapter-caller'
import type { PluginManifest } from '@agent-mesh/adapter-kit'
import { adapterPlugin } from '@agent-mesh/adapter-kit'
import t3 from '@agent-mesh/adapter-t3'
import assistant from '@agent-mesh/assistant'
import automation from '@agent-mesh/automation'
import brain from '@agent-mesh/brain'
import feishu from '@agent-mesh/channel-feishu'
import wechat from '@agent-mesh/channel-wechat'
import { channelTable } from '@agent-mesh/contracts/assistant-channel'
import type { StorageEntry } from '@agent-mesh/contracts/storage'
import delegation from '@agent-mesh/delegation'
import dispatch from '@agent-mesh/dispatch'
import type { MeshPlugin } from '@agent-mesh/host'
import { extensionsOf } from '@agent-mesh/host/registry'
import type { ConfigSection } from '@agent-mesh/infra/config'
import { ensure } from '@agent-mesh/kernel/errors'
import library from '@agent-mesh/library'
import models from '@agent-mesh/models'
import notify from '@agent-mesh/notify'
import shell from '@agent-mesh/shell'
import tasks from '@agent-mesh/tasks'
import http from '@agent-mesh/transport-http'
import ipc from '@agent-mesh/transport-ipc'
import voice from '@agent-mesh/voice-gemini'

/** 能力，按依赖顺序排列：每个插件只能依赖排在它前面的插件。 */
export const CAPABILITIES: readonly MeshPlugin[] = [tasks, delegation, models, dispatch, shell, notify, library, automation, brain, assistant]
/** 可插拔实现：宿主适配、文字渠道、语音。 */
const EXTENSIONS: readonly MeshPlugin[] = [caller, t3, feishu, wechat, voice]

export type PluginTable = Readonly<Record<string, PluginManifest>>
/** 宿主适配表，键是配置里 agents.<id>.plugin 的取值。 */
export const runtimePlugins: PluginTable = Object.freeze(
  Object.fromEntries(extensionsOf(EXTENSIONS, 'adapter').map(({ id, manifest }) => [id, manifest as PluginManifest])),
)

/** 用另一张宿主表替换默认的宿主适配插件，其余扩展不变。 */
export const extensionsWith = (plugins: PluginTable): readonly MeshPlugin[] =>
  plugins === runtimePlugins
    ? EXTENSIONS
    : [...Object.entries(plugins).map(([id, manifest]) => adapterPlugin(id, manifest)), ...EXTENSIONS.filter(({ extensions }) => !extensions?.adapter)]

export function runtimePlugin(name: unknown, plugins: PluginTable = runtimePlugins): PluginManifest {
  return ensure(Object.hasOwn(plugins, name as PropertyKey) ? plugins[name as string] : null, 'Unknown runtime plugin') as PluginManifest
}
export const pluginNames = (plugins: PluginTable = runtimePlugins): readonly string[] => Object.freeze(Object.keys(plugins))

/** 宿主适配写到状态目录的文件；与各插件的登记合并后才是完整的存储登记表。 */
export const pluginStorage = (plugins: PluginTable = runtimePlugins): StorageEntry[] => Object.values(plugins).flatMap(({ statePaths = [] }) => statePaths)

/** 宿主额外需要的 mesh.env 变量，config check 据此不报未引用；非法变量名直接装配失败。 */
const declaredEnv = Object.freeze(
  Object.entries(runtimePlugins).flatMap(([plugin, { env = [] }]) =>
    env.map(({ name, description }) => {
      ensure(/^[A-Z][A-Z0-9_]*$/.test(name), `Invalid mesh.env declaration in plugin ${plugin}`)
      return { plugin, name, description }
    }),
  ),
)
export const pluginEnv = (): readonly { plugin: string; name: string; description: string }[] => declaredEnv

/** 助理文字渠道声明表，即允许列表。 */
export const channelDeclarations = channelTable(extensionsOf(EXTENSIONS, 'channel'))
export const [assistantVoicePorts] = extensionsOf(EXTENSIONS, 'voice')

/** 叠加插件：同名的原位替换，其余追加在末尾。 */
export function overlayPlugins(tree: readonly MeshPlugin[], extra: readonly MeshPlugin[] = []): readonly MeshPlugin[] {
  const names = new Set(tree.map(({ name }) => name))
  return [...tree.map((plugin) => extra.find(({ name }) => name === plugin.name) ?? plugin), ...extra.filter(({ name }) => !names.has(name))]
}

/** 整棵插件树，按挂载顺序：控制 socket 最先，HTTP 入站最后。 */
export const pluginTree = (plugins: PluginTable = runtimePlugins, extra?: readonly MeshPlugin[]): readonly MeshPlugin[] => [
  ipc,
  ...overlayPlugins([...extensionsWith(plugins), ...CAPABILITIES], extra),
  http,
]
/** 一棵插件树的全部配置段。 */
export const sectionsOf = (tree: readonly MeshPlugin[]): readonly ConfigSection[] => tree.flatMap(({ config = [] }) => config)
export const configSections = sectionsOf(pluginTree())
