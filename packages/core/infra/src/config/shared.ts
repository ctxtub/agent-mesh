/** 各配置段共用的类型和校验小工具。 */

import { IdentifierSchema } from '@agent-mesh/contracts/source'
import { ensure } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { HostCredential } from '../credential-registry.ts'
import type { Env, secret } from '../secrets.ts'

export type Loose = Record<string, unknown>

export type MeshTopology = { role: 'primary' | 'standalone'; primary: null } | { role: 'secondary'; primary: string }

/** 校验配置时用到的宿主清单字段。 */
export interface PluginConfigShape {
  mcpConfig?: (agent: Loose) => { command?: string }
  settingsFile?: unknown
  credentials?: (agent: Loose, env: Env) => readonly HostCredential[]
  inbound?: false
  connectorRequired?: boolean
  configureEnvironment?: (agents: Loose[]) => void
  configure?: (agent: Loose, ctx: { secret: typeof secret; loopback: typeof loopback; env: Env }) => void
}

/** 宿主名 → 配置形状；可返回空值（由校验器补 'Unknown runtime plugin'）或直接抛错。 */
export type PluginResolver = (name: unknown) => PluginConfigShape | null | undefined

export const loopback = (host: unknown): boolean => ['127.0.0.1', '::1', 'localhost', '[::1]'].includes(host as string)
export const deviceRoot = (): string => (process.platform === 'darwin' ? '/Library/Application Support/AgentMesh/run' : '/var/run/agent-mesh')

export const boundedString = (max: number) => Type.String({ minLength: 1, maxLength: max })

export const slug = (value: unknown): void => {
  ensure(Value.Check(IdentifierSchema, value), 'Invalid identifier')
}

export function onlyKeys(value: Loose, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) ensure(allowed.has(key), `${label ? `${label}.` : ''}${key} is not supported`)
}
