/** shell 段：跨节点 SSH 通道的授权与时限。 */
import { isAbsolute } from 'node:path'
import { IdentifierSchema } from '@agent-mesh/contracts/source'
import type { ConfigSection, Loose } from '@agent-mesh/infra/config'
import { ensure, integer, object } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

/** 核对授权来源用的本节点身份与 peers。 */
export interface ShellPeers {
  nodeId: string
  alias?: string
  peers: Record<string, Loose>
}

/**
 * 就地归一化 shell 段。没有这一段或 enabled 不为 true 时一律拒绝签发；
 * 授权的 from 精确匹配，节点部分必须是本节点或带入站凭据的 peer。
 */
export function validateShell(input: unknown, node: ShellPeers): Loose {
  ensure(object(input), 'shell must be an object')
  const s = input as Loose
  if (s.enabled !== undefined) ensure(Value.Check(Type.Boolean(), s.enabled), 'shell.enabled must be a boolean')
  if (s.caKeyFile !== undefined) ensure(typeof s.caKeyFile === 'string' && isAbsolute(s.caKeyFile), 'shell.caKeyFile must be an absolute path')
  s.certValidityMs = integer(s.certValidityMs as number | undefined, 300000, 1000, 3600000)
  s.maxSessionMs = integer(s.maxSessionMs as number | undefined, 28800000, 1000, 86400000)
  s.idleMs = integer(s.idleMs as number | undefined, 1800000, 1000, 86400000)
  s.maxSessions = integer(s.maxSessions as number | undefined, 8, 1, 1024)
  if (s.sshd !== undefined) {
    ensure(object(s.sshd), 'shell.sshd must be an object')
    const sshd = s.sshd as Loose
    ensure(
      typeof sshd.host === 'string' && sshd.host.length >= 1 && sshd.host.length <= 253 && !sshd.host.includes('*'),
      'shell.sshd.host must be an explicit host',
    )
    sshd.port = integer(sshd.port as number | undefined, 22, 1, 65535)
    if (sshd.hostKeyFile !== undefined)
      ensure(typeof sshd.hostKeyFile === 'string' && isAbsolute(sshd.hostKeyFile), 'shell.sshd.hostKeyFile must be an absolute path')
  }
  s.grants ??= []
  ensure(Array.isArray(s.grants), 'shell.grants must be an array')
  const attested = new Set([
    node.nodeId,
    node.alias,
    ...Object.entries(node.peers)
      .filter(([, p]) => p.inboundSecretEnv !== undefined)
      .flatMap(([key, p]) => [key, p.alias]),
  ])
  for (const raw of s.grants as unknown[]) {
    ensure(object(raw), 'Invalid shell grant')
    const g = raw as Loose
    const from = String(g.from ?? '')
    const [origin, caller, extra] = from.split('/')
    ensure(origin && caller && !extra, 'shell.grants[].from must be nodeId/caller or nodeId/*')
    ensure(!origin.includes('*'), 'shell.grants[].from wildcard is only allowed in agent segment (e.g. "<nodeId>/*"); node wildcard is rejected')
    ensure(attested.has(origin), `shell.grants[].from node "${origin}" is not attested by any inbound principal source`)
    const canonicalNode =
      origin === node.alias ? node.nodeId : (Object.entries(node.peers).find(([key, p]) => key === origin || p.alias === origin)?.[0] ?? origin)
    g.from = `${canonicalNode}/${caller}`
    ensure(
      caller === '*' || caller === '@operator' || Value.Check(IdentifierSchema, caller),
      'shell.grants[].from caller must be "*", "@operator" or an agentId',
    )
    ensure(typeof g.unixUser === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(g.unixUser), 'shell.grants[].unixUser must be a valid unix user name')
    g.modes ??= ['pty']
    ensure(
      Array.isArray(g.modes) && (g.modes as unknown[]).length > 0 && (g.modes as unknown[]).every((m) => ['pty', 'exec'].includes(m as string)),
      'shell.grants[].modes must be a subset of pty/exec',
    )
    if (g.maxSessions !== undefined) g.maxSessions = integer(g.maxSessions as number | undefined, s.maxSessions as number, 1, 1024)
    if (g.maxSessionMs !== undefined) g.maxSessionMs = integer(g.maxSessionMs as number | undefined, s.maxSessionMs as number, 1000, 86400000)
    if (g.idleMs !== undefined) g.idleMs = integer(g.idleMs as number | undefined, s.idleMs as number, 1000, 86400000)
  }
  // 本节点的命令直接执行，用不到 sshd。
  const remote = (s.grants as Loose[]).some((g) => !String(g.from).startsWith(`${node.nodeId}/`))
  ensure(s.enabled !== true || s.sshd !== undefined || !remote, 'shell.sshd.host is required when other nodes are granted')
  if (s.audit !== undefined) {
    ensure(object(s.audit), 'shell.audit must be an object')
    ;(s.audit as Loose).retentionDays = integer((s.audit as Loose).retentionDays as number | undefined, 90, 1, 3650)
  }
  return s
}

declare module '@agent-mesh/infra/config' {
  interface MeshConfig {
    shell?: Loose
  }
}

export const shellSection: ConfigSection = { key: 'shell', parse: (input, { config }) => validateShell(input, config) }
