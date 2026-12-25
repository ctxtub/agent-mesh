/** mcp.public 段：给云端 MCP 客户端用的公网入口，键是 MCP 名称，一个名称一个进程。 */
import { isAbsolute } from 'node:path'
import { BUILTIN_MCP, MCP_NAME } from '@agent-mesh/contracts/mcp-config'
import { ensure, object, url } from '@agent-mesh/kernel/errors'
import { accessApp, parsePublicListen } from './public-entry.ts'
import { type Loose, onlyKeys } from './shared.ts'

export interface McpPublicConfig {
  listen: string
  /** 对外地址，也是登录凭证对应的资源。 */
  url: string
  access: { teamDomain: string; aud: string }
  auditLog: string
  /** 连守护用的宿主身份，只有 agent_mesh 有。其余名称转给节点副本里的同名 MCP。 */
  hostFile?: string
}

function parseEntry(name: string, input: unknown): McpPublicConfig {
  const label = `mcp.public.${name}`
  ensure(MCP_NAME.test(name), `${label} is not a valid MCP name`)
  ensure(object(input), `${label} must be an object`)
  const p = input as Loose
  onlyKeys(p, new Set(['listen', 'url', 'access', 'auditLog', 'hostFile']), label)
  parsePublicListen(p.listen, label)
  const address = url(p.url)
  ensure(address.protocol === 'https:' && address.pathname === '/mcp' && !address.search, `${label}.url must be an https address ending in /mcp`)
  ensure(object(p.access), `${label}.access must be an object`)
  onlyKeys(p.access as Loose, new Set(['teamDomain', 'aud']), `${label}.access`)
  ensure(typeof p.auditLog === 'string' && isAbsolute(p.auditLog), `${label}.auditLog must be an absolute path`)
  if (name === BUILTIN_MCP) ensure(typeof p.hostFile === 'string' && isAbsolute(p.hostFile), `${label}.hostFile must be an absolute path`)
  else ensure(p.hostFile === undefined, `${label}.hostFile is only for ${BUILTIN_MCP}`)
  return {
    listen: p.listen as string,
    url: address.href,
    access: accessApp(p.access as Loose, label),
    auditLog: p.auditLog as string,
    ...(p.hostFile === undefined ? {} : { hostFile: p.hostFile as string }),
  }
}

export function mcpPublic(input: unknown): Record<string, McpPublicConfig> {
  ensure(object(input), 'mcp.public must be an object')
  return Object.fromEntries(Object.entries(input as Loose).map(([name, entry]) => [name, parseEntry(name, entry)]))
}
