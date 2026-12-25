/** 把宿主清单包成插件：id 就是配置里 agents.<id>.plugin 的取值。 */
import { definePlugin, type MeshPlugin } from '@agent-mesh/host'
import type { PluginManifest } from './manifest.ts'

export const adapterPlugin = (id: string, manifest: PluginManifest): MeshPlugin =>
  definePlugin({ name: `mesh-adapter-${id}`, config: manifest.config, extensions: { adapter: { id, manifest } } })
