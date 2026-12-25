/** 公网入口共用的校验：隧道指过来的监听地址，和 Cloudflare Access 应用。 */
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import type { Loose } from './shared.ts'

const LISTEN = /^(127\.0\.0\.1|\[::1\]|::1):(\d{1,5})$/

/** 只允许回环地址，端口 1..65535。端口由隧道固定指向，不允许 0。 */
export function parsePublicListen(listen: unknown, label: string): { host: string; port: number } {
  const m = typeof listen === 'string' ? LISTEN.exec(listen) : null
  if (!m) throw new MeshError(-32602, `${label}.listen must be 127.0.0.1:PORT or [::1]:PORT`)
  const port = Number(m[2])
  ensure(port >= 1 && port <= 65535, `${label}.listen port must be 1..65535`)
  return { host: m[1] === '127.0.0.1' ? '127.0.0.1' : '::1', port }
}

/** Access 应用：团队域和 AUD。 */
export function accessApp(access: Loose, label: string): { teamDomain: string; aud: string } {
  const teamDomain = typeof access.teamDomain === 'string' ? access.teamDomain.toLowerCase() : ''
  ensure(typeof access.aud === 'string' && /^\S{1,256}$/.test(access.aud), `Invalid ${label}.access.aud`)
  ensure(
    teamDomain.length <= 253 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(teamDomain),
    `Invalid ${label}.access.teamDomain`,
  )
  return { teamDomain, aud: access.aud as string }
}
