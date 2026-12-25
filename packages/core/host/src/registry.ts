/** 插件清单的静态汇总：不启动守护即可得到命令、节点方法、观察段和存储登记。 */
import { storageEntries } from '@agent-mesh/contracts/storage'
import { MeshError } from '@agent-mesh/kernel/errors'
import type { ObservationRoute } from './paging.ts'
import type { CommandDef, Context, Extensions, MeshPlugin, RpcDef, SectionDef } from './plugin.ts'

type Loose = Record<string, any>
type Owned<T> = T & { plugin: MeshPlugin }

function collect<T extends object>(
  plugins: readonly MeshPlugin[],
  kind: string,
  pick: (plugin: MeshPlugin) => Record<string, T> | undefined,
): Map<string, Owned<T>> {
  const table = new Map<string, Owned<T>>()
  for (const plugin of plugins)
    for (const [name, def] of Object.entries(pick(plugin) ?? {})) {
      if (table.has(name)) throw new Error(`Duplicate ${kind}: ${name} (${table.get(name)!.plugin.name}, ${plugin.name})`)
      table.set(name, { ...def, plugin })
    }
  return table
}

export const commandTable = (plugins: readonly MeshPlugin[]) => collect<CommandDef>(plugins, 'command', (m) => m.commands)
export const rpcTable = (plugins: readonly MeshPlugin[]) =>
  collect<{ run: RpcDef }>(plugins, 'node method', (m) => Object.fromEntries(Object.entries(m.rpc ?? {}).map(([name, run]) => [name, { run: run as RpcDef }])))
export const sectionTable = (plugins: readonly MeshPlugin[]) => collect<SectionDef>(plugins, 'observe section', (m) => m.observe)

export type SectionTable = ReturnType<typeof sectionTable>

export function sectionOf(table: SectionTable, section: string) {
  const def = table.get(section)
  if (!def) throw new MeshError(-32602, 'Unknown observe section')
  return def
}
export function routeOf(table: SectionTable, section: string, params: Loose = {}): ObservationRoute {
  const def = sectionOf(table, section)
  return def.variant?.(params) ?? def
}

/** 运行中的登记表：插件启动时加入，卸载时撤销；未启用的插件只登记名字，没有上下文。 */
export class Contributions {
  readonly commands: Map<string, Owned<CommandDef>> = new Map()
  readonly rpc: Map<string, Owned<{ run: RpcDef }>> = new Map()
  readonly sections: SectionTable = new Map()
  /** 已启动插件的上下文，按启动顺序。 */
  readonly contexts = new Map<MeshPlugin, Context>()
  readonly #declared: MeshPlugin[] = []

  add(plugin: MeshPlugin, ctx?: Context): () => void {
    if (this.#declared.some(({ name }) => name === plugin.name)) throw new Error(`Duplicate plugin: ${plugin.name}`)
    const groups = [
      ['command', this.commands, commandTable([plugin])],
      ['node method', this.rpc, rpcTable([plugin])],
      ['observe section', this.sections, sectionTable([plugin])],
    ] as [string, Map<string, Owned<object>>, Map<string, Owned<object>>][]
    for (const [kind, table, own] of groups)
      for (const name of own.keys()) if (table.has(name)) throw new Error(`Duplicate ${kind}: ${name} (${table.get(name)!.plugin.name}, ${plugin.name})`)
    for (const [, table, own] of groups) for (const [name, def] of own) table.set(name, def)
    this.#declared.push(plugin)
    if (ctx) this.contexts.set(plugin, ctx)
    return () => {
      for (const [, table, own] of groups) for (const name of own.keys()) table.delete(name)
      this.#declared.splice(this.#declared.indexOf(plugin), 1)
      this.contexts.delete(plugin)
    }
  }
}

/** 插件清单登记的全部持久化资产。 */
export const pluginAssets = (plugins: readonly MeshPlugin[]) => plugins.flatMap((plugin) => storageEntries(plugin.name, plugin.storage))

/** 某个登记点的全部实现，按清单顺序。 */
export const extensionsOf = <K extends keyof Extensions>(plugins: readonly MeshPlugin[], key: K): NonNullable<Extensions[K]>[] =>
  plugins.flatMap(({ extensions }) => (extensions?.[key] === undefined ? [] : [extensions[key] as NonNullable<Extensions[K]>]))

/** 依赖检查：每个服务只有一个提供者，inject 必须由更靠前的插件提供。 */
export function checkPlugins(plugins: readonly MeshPlugin[]): void {
  const provided = new Map<string, string>([['mesh', 'host']])
  const names = new Set<string>()
  for (const { name, inject, provide } of plugins) {
    if (names.has(name)) throw new Error(`Duplicate plugin: ${name}`)
    names.add(name)
    for (const key of inject) if (!provided.has(key)) throw new Error(`Plugin ${name} needs ${key}, which no earlier plugin provides`)
    for (const key of provide) {
      if (provided.has(key)) throw new Error(`Duplicate service: ${key} (${provided.get(key)}, ${name})`)
      provided.set(key, name)
    }
  }
}
