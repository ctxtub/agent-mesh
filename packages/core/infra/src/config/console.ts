/** console 段：控制台的公网入口。 */
import { isAbsolute } from 'node:path'
import { ensure, MeshError, object, url } from '@agent-mesh/kernel/errors'
import { accessApp, parsePublicListen } from './public-entry.ts'
import { type Loose, onlyKeys } from './shared.ts'

/**
 * console.public：控制台公网入口模式。listen 只允许回环地址（由 Cloudflare 隧道
 * 转入），origin 是对外 origin，tls 为证书与私钥的绝对路径，access 为 Cloudflare Access 的校验面。
 */
export interface ConsolePublicConfig {
  listen: string
  origin: string[]
  tls: { cert: string; key: string }
  access: { teamDomain: string; aud: string; emails: string[] }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function consolePublic(input: unknown): ConsolePublicConfig {
  ensure(object(input), 'console.public must be an object')
  const p = input as Loose
  onlyKeys(p, new Set(['listen', 'origin', 'tls', 'access']), 'console.public')
  for (const key of ['listen', 'origin', 'tls', 'access']) ensure(p[key] !== undefined, `console.public.${key} is required`)

  parsePublicListen(p.listen, 'console.public')

  const values = Array.isArray(p.origin) ? p.origin : [p.origin]
  ensure(values.length >= 1 && values.length <= 8, 'Invalid console.public.origin')
  const origins = new Set<string>()
  for (const value of values) {
    ensure(typeof value === 'string' && value.length <= 2048, 'Invalid console.public.origin')
    let origin: URL
    try {
      origin = url(value)
    } catch {
      throw new MeshError(-32602, 'console.public.origin must be an https origin')
    }
    ensure(
      origin.protocol === 'https:' && origin.pathname === '/' && !origin.search && !origin.hash && !origin.username && !origin.password,
      'console.public.origin must be an https origin without a path',
    )
    origins.add(origin.origin)
  }

  ensure(object(p.tls), 'console.public.tls must be an object')
  const tls = p.tls as Loose
  onlyKeys(tls, new Set(['cert', 'key']), 'console.public.tls')
  for (const key of ['cert', 'key'] as const)
    ensure(typeof tls[key] === 'string' && tls[key].length <= 4096 && isAbsolute(tls[key]), `console.public.tls.${key} must be an absolute path`)

  ensure(object(p.access), 'console.public.access must be an object')
  const access = p.access as Loose
  onlyKeys(access, new Set(['teamDomain', 'aud', 'emails']), 'console.public.access')
  const app = accessApp(access, 'console.public')
  ensure(
    Array.isArray(access.emails) &&
      access.emails.length >= 1 &&
      access.emails.length <= 64 &&
      access.emails.every((e) => typeof e === 'string' && e.length <= 254 && EMAIL.test(e)),
    'console.public.access.emails must be a non-empty array of email addresses',
  )
  return {
    listen: p.listen as string,
    origin: [...origins],
    tls: { cert: tls.cert as string, key: tls.key as string },
    access: { ...app, emails: [...new Set<string>((access.emails as string[]).map((e) => e.toLowerCase()))] },
  }
}
