/**
 * 配置段：每个插件包声明并校验自己在 mesh.json 里的那一段。
 *
 * key 是从根开始的键路径（如 automation.assistant.brain）。子段先于上级归一化，上级拿到的
 * 输入已去掉子段，子段结果在 children 里；没有任何段认领的顶层键保持原样。
 */
import { MeshError, object } from '@agent-mesh/kernel/errors'
import type { MeshConfig } from './index.ts'
import type { Loose, PluginConfigShape } from './shared.ts'

/** 配置里引用 mesh.env 变量的地方，供 config check 核对。 */
export interface SecretUse {
  /** 相对本段的字段路径。 */
  field: string
  value: unknown
  /** 约定的变量名；给出后只接受 env:<expected>。 */
  expected?: string
}

export interface SectionContext {
  /** 正在归一化的整份配置：身份、节点表和宿主表已可用。 */
  config: MeshConfig
  /** 本段键路径，用于报错。 */
  label: string
  /** 已归一化的子段，键是子段名。 */
  children: Loose
  /** 按宿主名取配置形状。 */
  host(name: unknown): PluginConfigShape
}

export interface ConfigSection {
  key: string
  /** 上级段存在时，即使没写也要归一化出缺省值。 */
  always?: true
  parse(input: unknown, ctx: SectionContext): unknown
  secrets?(raw: Loose): SecretUse[]
}

const depth = (key: string) => key.split('.').length

function childrenOf(sections: readonly ConfigSection[], key: string): [string, ConfigSection][] {
  return sections.flatMap((section) =>
    section.key.startsWith(`${key}.`) && depth(section.key) === depth(key) + 1 ? [[section.key.slice(key.length + 1), section] as [string, ConfigSection]] : [],
  )
}

function parseSection(section: ConfigSection, input: unknown, sections: readonly ConfigSection[], config: MeshConfig, host: SectionContext['host']): unknown {
  const children: Loose = {}
  let own = input
  const nested = childrenOf(sections, section.key)
  if (nested.length && object(input)) {
    own = { ...input }
    for (const [name, child] of nested) {
      delete (own as Loose)[name]
      if (input[name] !== undefined || child.always) children[name] = parseSection(child, input[name], sections, config, host)
    }
  }
  return section.parse(own, { config, label: section.key, children, host })
}

/** 归一化全部已写的配置段，结果写回 config。 */
export function parseSections(config: MeshConfig, sections: readonly ConfigSection[], host: SectionContext['host']): void {
  const seen = new Set<string>()
  for (const { key } of sections) {
    if (seen.has(key)) throw new Error(`Duplicate config section: ${key}`)
    seen.add(key)
  }
  for (const section of sections) {
    if (depth(section.key) > 1) continue
    if (config[section.key] !== undefined) (config as Loose)[section.key] = parseSection(section, config[section.key], sections, config, host)
  }
}

/** 原始配置里各段声明的变量引用；形状不对的留给归一化去报。 */
export function sectionSecrets(raw: Loose, sections: readonly ConfigSection[]): (SecretUse & { label: string })[] {
  return sections.flatMap((section) => {
    let value: unknown = raw
    for (const name of section.key.split('.')) value = object(value) ? value[name] : undefined
    if (!section.secrets || !object(value)) return []
    return section.secrets(value).map((use) => ({ ...use, label: `${section.key}.${use.field}` }))
  })
}

export function objectSection(input: unknown, label: string): Loose {
  if (!object(input)) throw new MeshError(-32602, `${label} must be an object`)
  return input as Loose
}
