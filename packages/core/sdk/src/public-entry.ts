/**
 * 公网入口准入：Cloudflare Access 签发的 JWT 校验与 JWKS 缓存。
 * 控制台的 HTTP 请求、WebSocket upgrade 和 MCP 公网入口共用同一份判定。
 * 边界：只读请求头、按需拉取 JWKS（可注入，便于离线测试）；只用 Node 自带 crypto；
 * 拒绝原因只分类别。令牌不写进任何日志，邮箱只有通过之后才写进审计。
 */
import { createPublicKey, type JsonWebKey, type KeyObject, verify } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

/** 拒绝原因类别：缺失 / 签名 / aud / 过期 / 邮箱，另有签发者、JWKS 不可用与 Host / Origin 不符。 */
export type AccessDenyReason = 'missing' | 'signature' | 'aud' | 'issuer' | 'expired' | 'email' | 'jwks' | 'host' | 'origin'
/** caller 是凭证里的邮箱，没有邮箱时是 sub。 */
export type AccessVerdict = { ok: true; caller: string } | { ok: false; reason: AccessDenyReason }
export type JwksFetcher = (url: string) => Promise<unknown>

const JWKS_TTL_MS = 10 * 60 * 1000
const JWKS_LIMIT = 262144
const LEEWAY_SECONDS = 60
const JWKS_TIMEOUT_MS = 5000
// 未知 kid 触发的强制刷新最小间隔：拒绝拿伪造 kid 的请求把刷新变成对 certs 端点的放大请求。
const FORCED_REFRESH_MIN_GAP_MS = 30 * 1000

interface RsaJwk {
  kty?: unknown
  kid?: unknown
  n?: unknown
  e?: unknown
}

/** 默认 JWKS 拉取：GET Access 团队域的 certs 端点，5 秒超时、不跟随跳转、正文上限 256 KiB。 */
async function fetchAccessJwks(jwksUrl: string): Promise<unknown> {
  const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS), redirect: 'error', headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error('Access JWKS fetch failed')
  const text = await res.text()
  if (text.length > JWKS_LIMIT) throw new Error('Access JWKS response is too large')
  return JSON.parse(text)
}

function decode(segment: string): Buffer {
  return Buffer.from(segment, 'base64url')
}

/** 取 `name=<value>` cookie；没有时返回 undefined。 */
function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

/** 请求携带的 Access 令牌：优先 `Cf-Access-Jwt-Assertion` 头，其次 `CF_Authorization` cookie。 */
export function accessToken(req: IncomingMessage): string | undefined {
  const header = req.headers['cf-access-jwt-assertion']
  const fromHeader = Array.isArray(header) ? header[0] : header
  if (typeof fromHeader === 'string' && fromHeader) return fromHeader
  return cookieValue(req.headers.cookie, 'CF_Authorization') || undefined
}

/**
 * Cloudflare Access 准入：JWKS 缓存 10 分钟，未知 kid 强制刷新（至多每 30 秒一次），拉取失败时用旧缓存、无缓存则拒绝。
 * 构造入参为已归一化的 access 配置（emails 已小写，不给就不查名单，谁能登录由 Access 策略决定）；fetchJwks 与 now 由调用方注入。
 */
export class AccessGate {
  private readonly aud: string
  private readonly issuer: string
  private readonly jwksUrl: string
  private readonly emails: Set<string> | undefined
  private readonly fetchJwks: JwksFetcher
  private readonly now: () => number
  private cache: { keys: Map<string, KeyObject>; at: number } | null = null
  private lastForced = Number.NEGATIVE_INFINITY
  private inflight: Promise<Map<string, KeyObject>> | null = null

  constructor(access: { teamDomain: string; aud: string; emails?: string[] }, options: { fetchJwks?: JwksFetcher; now?: () => number } = {}) {
    this.aud = access.aud
    this.issuer = `https://${access.teamDomain}`
    this.jwksUrl = `${this.issuer}/cdn-cgi/access/certs`
    this.emails = access.emails && new Set(access.emails)
    this.fetchJwks = options.fetchJwks ?? fetchAccessJwks
    this.now = options.now ?? Date.now
  }

  private pull(): Promise<Map<string, KeyObject>> {
    if (!this.inflight) {
      this.inflight = (async () => {
        const body = (await this.fetchJwks(this.jwksUrl)) as { keys?: unknown } | null
        const keys = new Map<string, KeyObject>()
        for (const raw of Array.isArray(body?.keys) ? (body.keys as RsaJwk[]) : []) {
          // 只取 RSA 公钥的 n / e 两项建钥；kid 相同的第一条生效。
          if (raw?.kty !== 'RSA' || typeof raw.kid !== 'string' || typeof raw.n !== 'string' || typeof raw.e !== 'string') continue
          if (keys.has(raw.kid)) continue
          keys.set(raw.kid, createPublicKey({ key: { kty: 'RSA', n: raw.n, e: raw.e } as JsonWebKey, format: 'jwk' }))
        }
        // 一把可用的钥都没有视同拉取失败（沿用旧缓存），不把空结果缓存起来。
        if (!keys.size) throw new Error('Access JWKS has no usable keys')
        this.cache = { keys, at: this.now() }
        return keys
      })().finally(() => {
        this.inflight = null
      })
    }
    return this.inflight
  }

  private async keys(force: boolean): Promise<Map<string, KeyObject>> {
    const now = this.now()
    if (this.cache && now - this.cache.at < JWKS_TTL_MS && !force) return this.cache.keys
    if (force && now - this.lastForced < FORCED_REFRESH_MIN_GAP_MS) return this.cache ? this.cache.keys : new Map()
    if (force) this.lastForced = now
    try {
      return await this.pull()
    } catch (error) {
      if (this.cache) return this.cache.keys
      throw error
    }
  }

  /** 校验一枚 Access JWT：RS256 签名、aud、iss、exp / nbf（60 秒容差），配了名单时再核对 email。 */
  async authorize(token: string | undefined): Promise<AccessVerdict> {
    const deny = (reason: AccessDenyReason): AccessVerdict => ({ ok: false, reason })
    if (token === undefined) return deny('missing')
    const [header, payload, signature, extra] = token.split('.')
    if (extra !== undefined) return deny('signature')
    let kid: unknown
    let claims: Record<string, unknown>
    try {
      const parsedHeader = JSON.parse(decode(header).toString('utf8')) as { alg?: unknown; kid?: unknown }
      claims = JSON.parse(decode(payload).toString('utf8')) as Record<string, unknown>
      kid = parsedHeader.kid
      if (parsedHeader.alg !== 'RS256' || typeof kid !== 'string' || claims === null || typeof claims !== 'object') return deny('signature')
    } catch {
      return deny('signature')
    }
    let keys: Map<string, KeyObject>
    try {
      keys = await this.keys(false)
      if (!keys.has(kid)) keys = await this.keys(true)
    } catch {
      return deny('jwks')
    }
    const key = keys.get(kid)
    if (!key) return deny('signature')
    const signed = Buffer.from(`${header}.${payload}`)
    let valid = false
    try {
      valid = verify('RSA-SHA256', signed, key, decode(signature))
    } catch {
      valid = false
    }
    if (!valid) return deny('signature')

    const aud = claims.aud
    if (!(aud === this.aud || (Array.isArray(aud) && aud.includes(this.aud)))) return deny('aud')
    if (claims.iss !== this.issuer) return deny('issuer')
    const now = this.now() / 1000
    const { exp, nbf } = claims
    const inWindow = typeof exp === 'number' && now <= exp + LEEWAY_SECONDS && (nbf === undefined || (typeof nbf === 'number' && now >= nbf - LEEWAY_SECONDS))
    if (!inWindow) return deny('expired')
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : ''
    if (this.emails && !this.emails.has(email)) return deny('email')
    return { ok: true, caller: email || (typeof claims.sub === 'string' && claims.sub) || 'unknown' }
  }
}
