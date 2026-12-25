/**
 * 认证类 MCP 的凭证：令牌只存在主节点 stateDir/credentials/mcp/，0600、不跟随符号链接。
 * 登录走粘贴回填：生成授权链接 → 用户在浏览器批准 → 把跳转后的完整地址交回 complete。
 * 不开回调端口、不在 HTTP 入口加路由；令牌与客户端密钥不进审计、观察段和节点间复制。
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { ensure, MeshError, object, reasonOf } from '@agent-mesh/kernel/errors'
import type { McpOutbound } from './outbound.ts'
import type { OAuthSettings, RelayedDefinition } from './package.ts'

type Loose = Record<string, any>

const PENDING_TTL = 10 * 60_000
const REFRESH_MARGIN = 5 * 60_000
const HTTP_TIMEOUT = 15_000
const MAX_BODY = 64 * 1024
const MAX_FILE = 64 * 1024

export type AuthStatus = 'connected' | 'login-required' | 'refresh-failed'

/** 令牌文件。clientId/clientSecret 只在动态注册时出现。 */
type TokenFile = {
  accessToken: string
  tokenType: string
  refreshToken?: string
  expiresAt?: number
  scope?: string
  tokenEndpoint: string
  revocationEndpoint?: string
  resource?: string
  clientId?: string
  clientSecret?: string
  obtainedAt: number
  /** 登录失效的时间；调用成功后清除。 */
  refreshFailedAt?: number
  /** 登录（或 operator 确认改动）时的定义快照；当前定义与之不同时通知 operator，令牌照常使用。 */
  bound?: Bound
  /** 已审计通知过的改动指纹，同一改动只通知一次。 */
  noticed?: string
  /** 已就本次失效通知过用户；调用成功后清除。 */
  userNotifiedAt?: number
}

type Pending = {
  state: string
  verifier: string
  redirectUri: string
  clientId: string
  clientSecret?: string
  tokenEndpoint: string
  revocationEndpoint?: string
  resource?: string
  createdAt: number
}

type Endpoints = { authorizationEndpoint: string; tokenEndpoint: string; revocationEndpoint?: string; registrationEndpoint?: string; resource?: string }

const base64url = (buf: Buffer) => buf.toString('base64url')
const owned = (stat: { uid: number }) => process.getuid?.() === undefined || stat.uid === process.getuid()

function credentialDir(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = lstatSync(path)
  ensure(stat.isDirectory() && owned(stat) && (stat.mode & 0o077) === 0, 'MCP credential directory must be private and owned by the current user', -32004)
}

function readPrivate(path: string): unknown {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return undefined
  ensure(entry.isFile(), 'MCP credential file is invalid', -32004)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    ensure(
      stat.isFile() && owned(stat) && (stat.mode & 0o777) === 0o600 && stat.size <= MAX_FILE,
      'MCP credential file is invalid or has unsafe permissions',
      -32004,
    )
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

function expand(text: string, values: Loose): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
    ensure(typeof values[key] === 'string' && values[key] !== '', `Missing .env variable: ${key}`, -32004)
    return values[key]
  })
}

const tags = (value: unknown) => (Array.isArray(value) ? [...value] : value === undefined ? [] : [value]).map(String).sort()

/** 登录时的定义快照（不含密钥：clientSecret 只是 ${NAME} 引用）。 */
export type Bound = { url: string; oauth: unknown; mesh: string[]; agent: string[] }

function boundOf(definition: RelayedDefinition): Bound {
  const d = definition as Loose
  return { url: d.url, oauth: d.oauth ?? null, mesh: tags(d['agentMesh-meshId']), agent: tags(d['agentMesh-agentId']) }
}

/**
 * 与登录时相比改动了哪些安全相关字段：address（地址）、oauth（端点、客户端、scope）、scope-tags（范围标签）。
 * MCP 库对宿主可写，令牌却按名称存放，所以这些改动要通知 operator；令牌继续可用，不因此停用。
 */
function changedSince(bound: Bound | undefined, definition: RelayedDefinition): string[] {
  if (!bound) return []
  const now = boundOf(definition)
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  return [
    ...(same(bound.url, now.url) ? [] : ['address']),
    ...(same(bound.oauth, now.oauth) ? [] : ['oauth']),
    ...(same(bound.mesh, now.mesh) && same(bound.agent, now.agent) ? [] : ['scope-tags']),
  ]
}

const fingerprint = (definition: RelayedDefinition) =>
  createHash('sha256')
    .update(JSON.stringify(boundOf(definition)))
    .digest('base64url')

async function readJson(io: McpOutbound, response: Response): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  const text = (await io.readBody(response, MAX_BODY)).toString('utf8')
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {}
  return { ok: response.ok, status: response.status, data, text }
}

/** 授权服务器明确拒绝，要用户重新登录才会好。没有这个标记的失败是临时故障，过一会儿可能自己恢复。 */
const REJECTED = 'OAUTH_REJECTED'
export const oauthRejected = (error: unknown): boolean => error instanceof MeshError && error.reason === REJECTED

/** 5xx 和 408、425、429 是对方一时处理不了，其余 4xx 是拒绝。 */
const refused = (status: number) => status >= 400 && status < 500 && ![408, 425, 429].includes(status)

/** 授权服务器的原话：优先 error/error_description，否则截断正文。 */
function oauthFailure(where: string, r: { status: number; data: unknown; text: string }): MeshError {
  const d = object(r.data) ? (r.data as Loose) : {}
  const said =
    typeof d.error === 'string'
      ? [d.error, typeof d.error_description === 'string' ? d.error_description : ''].filter(Boolean).join(': ')
      : r.text.slice(0, 512)
  return new MeshError(-32004, `${where} failed (HTTP ${r.status})${said ? `: ${said}` : ''}`, refused(r.status) ? REJECTED : undefined)
}

const authorization = ({ tokenType, accessToken }: TokenFile) => `${/^bearer$/i.test(tokenType) ? 'Bearer' : tokenType} ${accessToken}`

/** 等一件大家共用的事：自己取消时不再等，事情照常进行。 */
function waitFor<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    void job.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

async function getJson(io: McpOutbound, url: string, signal?: AbortSignal): Promise<Loose | undefined> {
  const response = await io.fetch(url, { method: 'GET', headers: { accept: 'application/json' }, timeoutMs: HTTP_TIMEOUT, signal })
  const r = await readJson(io, response)
  return r.ok && object(r.data) ? (r.data as Loose) : undefined
}

function wellKnown(base: string, suffix: string): string[] {
  const url = new URL(base)
  const path = url.pathname.replace(/\/$/, '')
  return [...new Set([`${url.origin}/.well-known/${suffix}${path}`, `${url.origin}/.well-known/${suffix}`])]
}

/** 按 MCP 授权规范发现端点：受保护资源元数据（RFC 9728）→ 授权服务器元数据（RFC 8414 / OIDC）。 */
async function discover(io: McpOutbound, resourceUrl: string, signal?: AbortSignal): Promise<Endpoints> {
  let issuer: string | undefined
  let resource: string | undefined
  for (const url of wellKnown(resourceUrl, 'oauth-protected-resource')) {
    const meta = await getJson(io, url, signal).catch(() => undefined)
    if (Array.isArray(meta?.authorization_servers) && typeof meta.authorization_servers[0] === 'string') {
      issuer = meta.authorization_servers[0]
      resource = typeof meta.resource === 'string' ? meta.resource : resourceUrl
      break
    }
  }
  ensure(
    issuer,
    'OAuth discovery failed: the MCP server publishes no protected resource metadata; set oauth.authorizationEndpoint and oauth.tokenEndpoint',
    -32004,
  )
  for (const url of [...wellKnown(issuer!, 'oauth-authorization-server'), ...wellKnown(issuer!, 'openid-configuration')]) {
    const meta = await getJson(io, url, signal).catch(() => undefined)
    if (typeof meta?.authorization_endpoint === 'string' && typeof meta.token_endpoint === 'string') {
      return {
        authorizationEndpoint: meta.authorization_endpoint,
        tokenEndpoint: meta.token_endpoint,
        ...(typeof meta.revocation_endpoint === 'string' ? { revocationEndpoint: meta.revocation_endpoint } : {}),
        ...(typeof meta.registration_endpoint === 'string' ? { registrationEndpoint: meta.registration_endpoint } : {}),
        resource,
      }
    }
  }
  throw new MeshError(-32004, `OAuth discovery failed: no authorization server metadata for ${issuer}`)
}

function assertEndpoint(value: string, field: string) {
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {}
  const loopback = url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  ensure(url && (url.protocol === 'https:' || loopback) && !url.username && !url.password, `OAuth ${field} must be HTTPS`, -32004)
}

async function tokenRequest(io: McpOutbound, endpoint: string, form: Record<string, string | undefined>, where: string, signal?: AbortSignal): Promise<Loose> {
  const body = new URLSearchParams(Object.entries(form).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const response = await io.fetch(endpoint, {
    method: 'POST',
    body: body.toString(),
    timeoutMs: HTTP_TIMEOUT,
    signal,
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
  })
  const r = await readJson(io, response)
  if (!r.ok) throw oauthFailure(where, r)
  const d = object(r.data) ? (r.data as Loose) : {}
  ensure(typeof d.access_token === 'string' && /^[\x21-\x7e]{1,16384}$/.test(d.access_token), `${where} returned no access_token`, -32004)
  return d
}

export class McpCredentials {
  #refreshing = new Map<string, Promise<TokenFile>>()
  /** 每个名称一条队，令牌文件的读改写依次进行，谁也不会用旧内容盖掉别人刚写好的。 */
  #queues = new Map<string, Promise<unknown>>()
  #noticed = new Set<string>()
  #userNotified = new Set<string>()

  constructor(
    readonly stateDir: string,
    readonly audit: (name: string, op: string, data: Loose) => void,
    readonly io: McpOutbound,
  ) {}

  get dir() {
    return join(this.stateDir, 'credentials', 'mcp')
  }
  tokenPath(name: string) {
    return join(this.dir, `${name}.json`)
  }
  pendingPath(name: string) {
    return join(this.dir, `${name}.pending.json`)
  }

  #ensureDir() {
    credentialDir(join(this.stateDir, 'credentials'))
    credentialDir(this.dir)
  }

  #read(name: string): TokenFile | undefined {
    const value = readPrivate(this.tokenPath(name)) as TokenFile | undefined
    if (value === undefined) return undefined
    ensure(object(value) && typeof value.accessToken === 'string' && typeof value.tokenEndpoint === 'string', 'MCP credential file is invalid', -32004)
    return value
  }

  #stored(name: string): TokenFile {
    const token = this.#read(name)
    ensure(token, `MCP ${name} requires login: run agent-mesh mcp-lib login ${name} on the primary node`, -32004)
    return token!
  }

  async #write(path: string, value: unknown) {
    this.#ensureDir()
    await this.io.writePrivate(path, JSON.stringify(value))
  }

  #inTurn<T>(name: string, run: () => T | Promise<T>): Promise<T> {
    const job = (this.#queues.get(name) ?? Promise.resolve()).then(run)
    this.#queues.set(
      name,
      job.catch(() => {}),
    )
    return job
  }

  /** 改现有的令牌文件，返回改完的内容；change 不返回内容就不写。已经注销的报错，不会写回来。 */
  #update(name: string, change: (token: TokenFile) => TokenFile | undefined): Promise<TokenFile> {
    return this.#inTurn(name, async () => {
      const token = this.#stored(name)
      const next = change(token)
      if (next) await this.#write(this.tokenPath(name), next)
      return next ?? token
    })
  }

  status(definition: RelayedDefinition): AuthStatus | undefined {
    if (definition.auth !== 'oauth') return undefined
    try {
      const token = this.#read(definition.name)
      if (!token) return 'login-required'
      return token.refreshFailedAt ? 'refresh-failed' : 'connected'
    } catch {
      return 'login-required'
    }
  }

  /** 生成授权链接；待完成记录只留在主节点，10 分钟有效，只能用一次。 */
  async begin(
    definition: RelayedDefinition,
    secretText: string,
    signal?: AbortSignal,
  ): Promise<{ authorizationUrl: string; redirectUri: string; expiresAt: string }> {
    ensure(definition.auth === 'oauth', 'MCP does not use OAuth', -32004)
    const oauth = (definition as Extract<RelayedDefinition, { auth: 'oauth' }>).oauth
    const values = parseEnv(secretText)
    const endpoints: Endpoints = oauth.authorizationEndpoint
      ? { authorizationEndpoint: oauth.authorizationEndpoint, tokenEndpoint: oauth.tokenEndpoint!, revocationEndpoint: oauth.revocationEndpoint }
      : await discover(this.io, definition.url, signal)
    assertEndpoint(endpoints.authorizationEndpoint, 'authorization endpoint')
    assertEndpoint(endpoints.tokenEndpoint, 'token endpoint')
    const client = oauth.clientId
      ? { clientId: oauth.clientId, clientSecret: oauth.clientSecret ? expand(oauth.clientSecret, values) : undefined }
      : await this.#register(endpoints, oauth, signal)
    const verifier = base64url(randomBytes(32))
    const state = base64url(randomBytes(32))
    const url = new URL(endpoints.authorizationEndpoint)
    const params: Record<string, string> = {
      ...oauth.authorizationParams,
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: oauth.redirectUri,
      state,
      code_challenge: base64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      ...(oauth.scopes.length ? { scope: oauth.scopes.join(' ') } : {}),
      ...(endpoints.resource ? { resource: endpoints.resource } : {}),
    }
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const createdAt = Date.now()
    const pending: Pending = {
      state,
      verifier,
      redirectUri: oauth.redirectUri,
      clientId: client.clientId,
      tokenEndpoint: endpoints.tokenEndpoint,
      createdAt,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
      ...(endpoints.revocationEndpoint ? { revocationEndpoint: endpoints.revocationEndpoint } : {}),
      ...(endpoints.resource ? { resource: endpoints.resource } : {}),
    }
    await this.#write(this.pendingPath(definition.name), pending)
    return { authorizationUrl: url.toString(), redirectUri: oauth.redirectUri, expiresAt: new Date(createdAt + PENDING_TTL).toISOString() }
  }

  async #register(endpoints: Endpoints, oauth: OAuthSettings, signal?: AbortSignal) {
    ensure(endpoints.registrationEndpoint, 'oauth.clientId is required: the authorization server does not support dynamic client registration', -32004)
    assertEndpoint(endpoints.registrationEndpoint!, 'registration endpoint')
    const response = await this.io.fetch(endpoints.registrationEndpoint!, {
      method: 'POST',
      timeoutMs: HTTP_TIMEOUT,
      signal,
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Agent Mesh',
        redirect_uris: [oauth.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        ...(oauth.scopes.length ? { scope: oauth.scopes.join(' ') } : {}),
      }),
    })
    const r = await readJson(this.io, response)
    if (!r.ok) throw oauthFailure('OAuth client registration', r)
    const d = object(r.data) ? (r.data as Loose) : {}
    ensure(typeof d.client_id === 'string' && d.client_id.length <= 512, 'OAuth client registration returned no client_id', -32004)
    return { clientId: d.client_id as string, clientSecret: typeof d.client_secret === 'string' ? (d.client_secret as string) : undefined }
  }

  /** 用户粘贴回来的跳转地址：校验 state、过期与一次性，再用 code 换令牌。 */
  async complete(
    definition: RelayedDefinition,
    redirected: string,
    operator: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: AuthStatus; expiresAt?: string; scope?: string }> {
    ensure(definition.auth === 'oauth', 'MCP does not use OAuth', -32004)
    const name = definition.name
    let pending: Pending | undefined
    try {
      pending = readPrivate(this.pendingPath(name)) as Pending | undefined
    } catch {}
    ensure(pending && typeof pending.state === 'string', 'No pending login; run mcp-lib login first', -32004)
    let url: URL | undefined
    try {
      url = new URL(redirected)
    } catch {}
    ensure(url, 'Paste the full address from the browser after approval', -32602)
    const expected = new URL(pending!.redirectUri)
    ensure(url!.origin === expected.origin && url!.pathname === expected.pathname, 'The pasted address does not match oauth.redirectUri', -32602)
    const state = url!.searchParams.get('state')
    ensure(state === pending!.state, 'OAuth state does not match the pending login', -32004)
    rmSync(this.pendingPath(name), { force: true })
    ensure(Date.now() - pending!.createdAt <= PENDING_TTL, 'The pending login has expired; run mcp-lib login again', -32004)
    const error = url!.searchParams.get('error')
    if (error) throw new MeshError(-32004, `Authorization was not granted: ${[error, url!.searchParams.get('error_description')].filter(Boolean).join(': ')}`)
    const code = url!.searchParams.get('code')
    ensure(code, 'The pasted address carries no authorization code', -32602)
    const d = await tokenRequest(
      this.io,
      pending!.tokenEndpoint,
      {
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: pending!.redirectUri,
        client_id: pending!.clientId,
        client_secret: pending!.clientSecret,
        code_verifier: pending!.verifier,
        resource: pending!.resource,
      },
      'OAuth token exchange',
      signal,
    )
    const token = this.#fromResponse(d, {
      bound: boundOf(definition),
      tokenEndpoint: pending!.tokenEndpoint,
      revocationEndpoint: pending!.revocationEndpoint,
      resource: pending!.resource,
      ...((definition as Extract<RelayedDefinition, { auth: 'oauth' }>).oauth.clientId
        ? {}
        : { clientId: pending!.clientId, clientSecret: pending!.clientSecret }),
    })
    await this.#inTurn(name, () => this.#write(this.tokenPath(name), token))
    this.#userNotified.delete(name)
    this.audit(name, 'login', { name, operator })
    return {
      status: 'connected',
      ...(token.expiresAt ? { expiresAt: new Date(token.expiresAt).toISOString() } : {}),
      ...(token.scope ? { scope: token.scope } : {}),
    }
  }

  #fromResponse(d: Loose, keep: Partial<TokenFile> & { tokenEndpoint: string }, previous?: TokenFile): TokenFile {
    const expiresIn = Number(d.expires_in)
    return {
      ...keep,
      accessToken: d.access_token,
      tokenType: typeof d.token_type === 'string' ? d.token_type : 'Bearer',
      ...(typeof d.refresh_token === 'string' ? { refreshToken: d.refresh_token } : previous?.refreshToken ? { refreshToken: previous.refreshToken } : {}),
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
      ...(typeof d.scope === 'string' ? { scope: d.scope } : previous?.scope ? { scope: previous.scope } : {}),
      obtainedAt: Date.now(),
    } as TokenFile
  }

  async logout(definition: RelayedDefinition, operator: unknown, signal?: AbortSignal): Promise<{ removed: boolean; revoked: boolean }> {
    ensure(definition.auth === 'oauth', 'MCP does not use OAuth', -32004)
    const name = definition.name
    let token: TokenFile | undefined
    try {
      token = this.#read(name)
    } catch {}
    let revoked = false
    if (token?.revocationEndpoint) {
      try {
        const response = await this.io.fetch(token.revocationEndpoint, {
          method: 'POST',
          timeoutMs: HTTP_TIMEOUT,
          signal,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: token.refreshToken ?? token.accessToken }).toString(),
        })
        void response.body?.cancel().catch(() => {})
        revoked = response.ok
      } catch {}
    }
    const removed = await this.#inTurn(name, () => {
      const exists = Boolean(lstatSync(this.tokenPath(name), { throwIfNoEntry: false }))
      rmSync(this.tokenPath(name), { force: true })
      return exists
    })
    rmSync(this.pendingPath(name), { force: true })
    this.audit(name, 'logout', { name, operator, revoked })
    return { removed, revoked }
  }

  /** 当前定义相对登录时改动了哪些字段（只对 oauth 有意义）。 */
  notice(definition: RelayedDefinition): string[] {
    if (definition.auth !== 'oauth') return []
    try {
      return changedSince(this.#read(definition.name)?.bound, definition)
    } catch {
      return []
    }
  }

  /** 首次用到改动后的定义时写一条审计，同一改动只记一次（并发调用也只记一次）。 */
  async #notice(definition: RelayedDefinition, token: TokenFile): Promise<TokenFile> {
    const changed = changedSince(token.bound, definition)
    if (!changed.length) return token
    const key = fingerprint(definition)
    const seen = `${definition.name}:${key}`
    if (token.noticed === key || this.#noticed.has(seen)) return token
    this.#noticed.add(seen)
    this.audit(definition.name, 'definition-changed', { name: definition.name, changed })
    try {
      return await this.#update(definition.name, (current) => ({ ...current, noticed: key }))
    } catch {
      return token
    }
  }

  /** operator 确认当前定义：快照改为当前定义，通知消失，不用重新授权。 */
  async accept(definition: RelayedDefinition, operator: unknown): Promise<{ status: AuthStatus; accepted: string[] }> {
    ensure(definition.auth === 'oauth', 'MCP does not use OAuth', -32004)
    const token = this.#read(definition.name)
    ensure(token, `MCP ${definition.name} has no login to confirm; run mcp-lib login ${definition.name}`, -32004)
    const accepted = changedSince(token!.bound, definition)
    for (const seen of [...this.#noticed]) if (seen.startsWith(`${definition.name}:`)) this.#noticed.delete(seen)
    await this.#update(definition.name, ({ noticed: _noticed, ...rest }) => ({ ...rest, bound: boundOf(definition) }))
    this.audit(definition.name, 'definition-accepted', { name: definition.name, operator, accepted })
    return { status: this.status(definition)!, accepted }
  }

  /** 认证头。env 从主库 .env 展开 headers；oauth 用令牌，快到期先续期。续期碰上临时故障、令牌又还没到期时，先用着旧的。 */
  async headers(definition: RelayedDefinition, secretText: string, forceRefresh = false, signal?: AbortSignal): Promise<Record<string, string>> {
    if (definition.auth === 'env') {
      const values = parseEnv(secretText)
      return Object.fromEntries(Object.entries(definition.headers).map(([key, value]) => [key, expand(value, values)]))
    }
    let token = await this.#notice(definition, this.#stored(definition.name))
    const expiresAt = token.expiresAt ?? Infinity
    const renewable = Boolean(token.refreshToken)
    // 标记为失效的令牌先续期再用。没有续期令牌的换不了，照用到过期为止，上游恢复了就能接着用。
    const required = forceRefresh || (renewable && Boolean(token.refreshFailedAt))
    if (required || expiresAt - Date.now() <= (renewable ? REFRESH_MARGIN : 0)) {
      try {
        token = await this.#refresh(definition, secretText, signal)
      } catch (error) {
        if (required || signal?.aborted || oauthRejected(error) || expiresAt <= Date.now()) throw error
      }
    }
    return { Authorization: authorization(token) }
  }

  /** 是否有令牌文件：没有说明从未登录或已注销，不算续期失败。 */
  hasLogin(name: string): boolean {
    try {
      return Boolean(this.#read(name))
    } catch {
      return false
    }
  }

  /** 续期失败通知去重：同一次失效只通知一次，重启后也不重复；返回 true 表示这次该通知。 */
  async claimUserNotice(name: string): Promise<boolean> {
    if (this.#userNotified.has(name)) return false
    let token: TokenFile | undefined
    try {
      token = this.#read(name)
    } catch {
      return false
    }
    if (!token || token.userNotifiedAt) return false
    this.#userNotified.add(name)
    try {
      await this.#update(name, (current) => ({ ...current, userNotifiedAt: Date.now() }))
    } catch {}
    return true
  }

  /** 通知没写成：退回标记，下次调用失败时再通知。 */
  async releaseUserNotice(name: string): Promise<void> {
    this.#userNotified.delete(name)
    try {
      await this.#update(name, ({ userNotifiedAt: _notified, ...rest }) => rest)
    } catch {}
  }

  /**
   * 登录失效：标记下来，控制台看得到，同一次失效只记一条审计。used 是被拒绝的那份认证头，
   * 之后用户重新登录过就不算失效，返回 false；已经注销的报错。
   */
  async markFailed(name: string, used: string): Promise<boolean> {
    let first = false
    const token = await this.#update(name, (current) => {
      first = !current.refreshFailedAt && authorization(current) === used
      return first ? { ...current, refreshFailedAt: Date.now() } : undefined
    })
    if (first) this.audit(name, 'refresh-failed', { name })
    return authorization(token) === used
  }

  /** 上游认了这份登录：清掉失效和通知标记，下次失效重新通知。续期成功不算，上游还可能不认新令牌。 */
  async recovered(name: string) {
    this.#userNotified.delete(name)
    try {
      const token = this.#read(name)
      if (!token?.refreshFailedAt && !token?.userNotifiedAt) return
      await this.#update(name, ({ refreshFailedAt: _failed, userNotifiedAt: _notified, ...rest }) => rest)
    } catch {}
  }

  /** 同名的续期只跑一次，大家一起等。它不受任何一个调用方取消的影响，免得丢掉已经换新的续期令牌。 */
  #refresh(definition: Extract<RelayedDefinition, { auth: 'oauth' }>, secretText: string, signal?: AbortSignal): Promise<TokenFile> {
    const { name } = definition
    let job = this.#refreshing.get(name)
    if (!job) {
      job = this.#renew(definition, secretText).finally(() => this.#refreshing.delete(name))
      job.catch(() => {})
      this.#refreshing.set(name, job)
    }
    return waitFor(job, signal)
  }

  async #renew(definition: Extract<RelayedDefinition, { auth: 'oauth' }>, secretText: string): Promise<TokenFile> {
    const { name, oauth } = definition
    const old = this.#stored(name)
    const { refreshToken, tokenEndpoint, resource, clientId, clientSecret } = old
    try {
      ensure(refreshToken, `MCP ${name} token expired and has no refresh token: run agent-mesh mcp-lib login ${name} again`, -32004, REJECTED)
      const d = await tokenRequest(
        this.io,
        tokenEndpoint,
        {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId ?? oauth.clientId,
          client_secret: clientSecret ?? (oauth.clientSecret ? expand(oauth.clientSecret, parseEnv(secretText)) : undefined),
          resource,
        },
        'OAuth token refresh',
      )
      // 期间用户重新登录过，就用新登录的；注销了会报错，不写回来。
      return await this.#update(name, (current) => {
        if (current.accessToken !== old.accessToken) return undefined
        const { expiresAt: _expired, ...keep } = current
        return this.#fromResponse(d, keep, current)
      })
    } catch (error) {
      if (oauthRejected(error) && !(await this.markFailed(name, authorization(old)))) return this.#stored(name)
      throw error instanceof MeshError ? error : new MeshError(-32004, `OAuth token refresh failed: ${reasonOf(error)}`)
    }
  }

  /** 停机时等正在进行的续期写完；每次续期自己有超时。 */
  async settle(): Promise<void> {
    await Promise.allSettled(this.#refreshing.values())
  }
}
