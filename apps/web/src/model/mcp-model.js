import { timeMs } from '../lib/format.js'
import { agentOwners, installationOwners, libraryRows, sortLibraryRows } from './library-model.js'
import { scopeKeys, skillInScope } from './scope.js'

/** 左栏条目：内置的在最前，其余按更新时间。 */
export function mcpRows(meshes, mesh) {
  const keys = scopeKeys(meshes, mesh)
  const rows = sortLibraryRows(libraryRows(meshes).filter((row) => skillInScope(keys, row)))
  const others = rows.filter((row) => !row.builtin)
  // 节点分批升级时内置项有几个版本：显示最新的，安装记录合在一起。
  const builtin = rows
    .filter((row) => row.builtin)
    .sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt) || b.version.localeCompare(a.version, undefined, { numeric: true }))
  if (!builtin.length) return others
  return [{ ...builtin[0], distributions: [...builtin].reverse().flatMap((row) => row.distributions) }, ...others]
}

/** 要人处理的：没登录、续期失败、登录后改了安全设置还没确认，或者有 Agent 没装上。 */
export const needsAttention = (row) =>
  Boolean(row.authStatus && row.authStatus !== 'connected') ||
  row.authChanged?.length > 0 ||
  agentOwners(installationOwners(row)).some(({ state }) => state === 'failed')

function typeOf(schema) {
  if (!schema || typeof schema !== 'object') return '—'
  if (Array.isArray(schema.enum)) return schema.enum.join(' | ')
  if (schema.type === 'array') return `${typeOf(schema.items)}[]`
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map(typeOf).join(' | ')
  return Array.isArray(schema.type) ? schema.type.join(' | ') : (schema.type ?? 'any')
}

export function paramsOf(tool) {
  const props = tool.inputSchema?.properties ?? {}
  const required = new Set(Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [])
  return Object.entries(props)
    .map(([name, schema]) => ({
      name,
      type: typeOf(schema),
      required: required.has(name),
      description: typeof schema?.description === 'string' ? schema.description : '',
    }))
    .sort((a, b) => Number(b.required) - Number(a.required))
}

export function splitEnvRefs(value) {
  const parts = []
  let offset = 0
  for (const match of value.matchAll(/\$\{([^{}]+)\}/g)) {
    if (match.index > offset) parts.push({ text: value.slice(offset, match.index), offset })
    parts.push({ key: match[1], offset: match.index })
    offset = match.index + match[0].length
  }
  if (offset < value.length) parts.push({ text: value.slice(offset), offset })
  return parts
}

export function hasMissingEnv(parts, secretKeys = []) {
  return parts.some((part) => part.key && !secretKeys.includes(part.key))
}

export function shellLine(command, args = []) {
  if (!command) return ''
  return [command, ...args].map((arg) => (/^[\w./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ')
}
