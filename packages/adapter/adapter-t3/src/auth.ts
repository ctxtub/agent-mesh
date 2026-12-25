import { createHash, randomBytes, randomInt } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { object } from '@agent-mesh/kernel/errors'
import { InstanceLock, openDatabase } from '@agent-mesh/store'
import { directRequest, type LoopbackRequestOptions, loopbackRequest, type RuntimeMode, runtimeModes, T3_ORIGIN, T3Error } from './mcp-client.ts'

const CALLBACK_PATH = '/agent-mesh/t3/callback'
const PENDING_TTL = 10 * 60_000
const ENVIRONMENT_PATH = '/.well-known/t3/environment'
const REVOKE_PATH = '/oauth/mcp/revoke'
const REQUEST_TIMEOUT = 5_000
const DAY_MS = 24 * 60 * 60_000
const OPERATE_SCOPES = ['orchestration:read', 'orchestration:operate']

type Grant = { token: string; expiresAt: number; generation: string; mode: RuntimeMode; authOrigin?: string }
type GrantFile = Grant & { retired?: Grant }
type PendingAuthorization = {
  origin: string
  clientId: string
  redirectUri: string
  state: string
  verifier: string
  resource: string
  createdAt: number
}
type AuthorizationOptions = {
  stateDir: string
  signal: AbortSignal
  /** Internal test injection. The CLI always uses the local T3 service and HTTPS authorization. */
  localOrigin?: string
  allowLoopbackHttp?: boolean
}

const pendingPath = (stateDir: string) => join(stateDir, 'credentials', 't3', 'pending.json')

export const credentialPath = (stateDir: string) => join(stateDir, 'credentials', 't3', 'oauth.json')

function owned(stat: { uid: number }) {
  return process.getuid?.() === undefined || stat.uid === process.getuid()
}

function privateDirectory(path: string, create: boolean, exact: boolean) {
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory() || !owned(stat) || (exact ? (stat.mode & 0o777) !== 0o700 : Boolean(stat.mode & 0o022)))
    throw new T3Error('credential', 'T3 credential directory must be private and owned by the current user')
  return true
}

export function checkDirectories(stateDir: string, create = false) {
  return [stateDir, join(stateDir, 'credentials'), join(stateDir, 'credentials', 't3')].every((path, index) => privateDirectory(path, create, index > 0))
}

function authorizationOrigin(value: unknown, allowLoopbackHttp = false): string {
  if (typeof value === 'string' && /^(https|http):\/\/[^/?#@\\\s]+\/?$/.test(value)) {
    const url = URL.parse(value)
    if (url?.protocol === 'https:' || (allowLoopbackHttp && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(value) && url?.protocol === 'http:' && url.port))
      return url.origin
  }
  throw new T3Error('credential', 'T3 authorization origin must be an HTTPS origin')
}

function storedOrigin(value: unknown): boolean {
  try {
    return authorizationOrigin(value, true) === value
  } catch {
    return false
  }
}

function grant(value: unknown): value is Grant {
  return (
    object(value) &&
    typeof value.token === 'string' &&
    /^[\x21-\x7e]{1,16384}$/.test(value.token) &&
    typeof value.expiresAt === 'number' &&
    Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt > 0 &&
    value.expiresAt <= 8.64e15 &&
    typeof value.generation === 'string' &&
    /^[a-f0-9]{32}$/.test(value.generation) &&
    runtimeModes.includes(value.mode as RuntimeMode) &&
    (value.authOrigin === undefined || storedOrigin(value.authOrigin))
  )
}

export function readPrivateJson(path: string): unknown {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isFile()) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || !owned(stat) || (stat.mode & 0o777) !== 0o600 || stat.size > 40_000) throw new Error()
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

export function readCredential(stateDir: string): GrantFile | undefined {
  try {
    if (!checkDirectories(stateDir)) return
    const value = readPrivateJson(credentialPath(stateDir))
    if (value === undefined) return
    if (!grant(value)) throw new Error()
    const retired = (value as GrantFile).retired
    if (retired !== undefined && (!grant(retired) || retired.generation === value.generation)) throw new Error()
    return value
  } catch {
    throw new T3Error('credential', 'T3 credential file is invalid or has unsafe permissions')
  }
}

export function credentialFileStatus(stateDir: string): 'ok' | 'missing' | 'too-open' {
  try {
    return readCredential(stateDir) ? 'ok' : 'missing'
  } catch {
    return 'too-open'
  }
}

export function credentialSummary(value: Grant) {
  const remaining = value.expiresAt - Date.now()
  return {
    mode: value.mode,
    authOrigin: value.authOrigin ?? null,
    expiresAt: new Date(value.expiresAt).toISOString(),
    daysRemaining: Math.max(0, Math.ceil(remaining / DAY_MS)),
    ...(remaining > 0 && remaining <= 7 * DAY_MS ? { warning: 'T3 authorization expires within 7 days' } : {}),
  }
}

async function http(url: string, options: LoopbackRequestOptions, signal?: AbortSignal, origin?: string) {
  const requestOptions = {
    ...options,
    signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT), ...(signal ? [signal] : [])]),
  }
  try {
    if (!origin) return await loopbackRequest(url, requestOptions)
    const target = new URL(endpoint(origin, url))
    return await directRequest(target, requestOptions)
  } catch {
    throw new T3Error('credential', 'T3 authorization endpoint unavailable')
  }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  if (response.ok) {
    try {
      const result: unknown = await response.json()
      if (object(result)) return result
    } catch {
      // Upstream diagnostics can contain confidential material.
    }
  } else {
    await response.body?.cancel()
  }
  throw new T3Error('credential', 'T3 authorization endpoint returned an invalid response')
}

function endpoint(origin: string, value: unknown): string {
  if (typeof value === 'string') {
    try {
      const url = new URL(value)
      if (url.protocol === new URL(origin).protocol && url.origin === origin && !url.username && !url.password && !url.search && !url.hash) return url.href
    } catch {
      // Report a fixed diagnostic without echoing the endpoint.
    }
  }
  throw new T3Error('credential', 'T3 authorization endpoints must use the same authorization origin')
}

async function verifyEnvironment(origin: string, localOrigin: string, signal?: AbortSignal) {
  const [remote, local] = await Promise.all([
    http(origin + ENVIRONMENT_PATH, {}, signal, origin).then(json),
    http(localOrigin + ENVIRONMENT_PATH, {}, signal).then(json),
  ])
  if (typeof local.environmentId !== 'string' || !local.environmentId || remote.environmentId !== local.environmentId)
    throw new T3Error('credential', 'T3 Connect environmentId does not match local T3')
}

async function metadata(origin: string, signal: AbortSignal) {
  const meta = await json(await http(`${origin}/.well-known/oauth-authorization-server`, {}, signal, origin))
  if (
    meta.issuer !== origin ||
    meta.authorization_response_iss_parameter_supported !== true ||
    !Array.isArray(meta.code_challenge_methods_supported) ||
    !meta.code_challenge_methods_supported.includes('S256')
  )
    throw new T3Error('credential', 'T3 issuer or PKCE metadata is incompatible')
  return {
    authorization: endpoint(origin, meta.authorization_endpoint),
    registration: endpoint(origin, meta.registration_endpoint),
    token: endpoint(origin, meta.token_endpoint),
  }
}

export async function beginLogin(options: AuthorizationOptions & { origin: string }): Promise<string> {
  const { stateDir, signal, localOrigin = T3_ORIGIN } = options
  // The local T3 service itself is an acceptable issuer; other plain-HTTP origins stay test-only.
  const origin = authorizationOrigin(options.origin, options.allowLoopbackHttp || options.origin.replace(/\/$/, '') === localOrigin)
  await verifyEnvironment(origin, localOrigin, signal)
  const meta = await metadata(origin, signal)
  const redirectUri = `http://127.0.0.1:${randomInt(49152, 65536)}${CALLBACK_PATH}`
  const client = await json(
    await http(
      meta.registration,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Agent Mesh', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      },
      signal,
      origin,
    ),
  )
  if (
    typeof client.client_id !== 'string' ||
    !client.client_id ||
    client.token_endpoint_auth_method !== 'none' ||
    !Array.isArray(client.redirect_uris) ||
    !client.redirect_uris.includes(redirectUri)
  )
    throw new T3Error('credential', 'T3 client registration did not confirm the callback URI')

  const { client_id: clientId } = client
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const resource = `${origin}/mcp`
  const pending: PendingAuthorization = { origin, clientId, redirectUri, state, verifier, resource, createdAt: Date.now() }
  const lock = rotationLock(stateDir)
  try {
    const path = pendingPath(stateDir)
    await atomicWrite(path, `${JSON.stringify(pending)}\n`, {
      mode: 0o600,
      beforeRename() {
        signal.throwIfAborted()
        readPendingFile(path)
      },
    })
  } finally {
    lock.close()
  }

  const authorization = new URL(meta.authorization)
  authorization.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    resource,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString()
  return authorization.href
}

function readPendingFile(path: string): unknown {
  try {
    return readPrivateJson(path)
  } catch {
    throw new T3Error('credential', 'T3 pending authorization file is invalid or has unsafe permissions')
  }
}

function consumePending(stateDir: string, allowLoopbackHttp?: boolean, localOrigin = T3_ORIGIN): PendingAuthorization {
  const path = pendingPath(stateDir)
  let value: unknown
  try {
    value = readPendingFile(path)
  } finally {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new T3Error('credential', 'Could not remove T3 pending authorization')
    }
  }
  if (value === undefined) throw new T3Error('credential', 'T3 pending authorization is missing. Start login with --origin')
  const nonce = /^[A-Za-z0-9_-]{43}$/
  if (
    !object(value) ||
    typeof value.origin !== 'string' ||
    typeof value.clientId !== 'string' ||
    !value.clientId ||
    typeof value.redirectUri !== 'string' ||
    !/^http:\/\/127\.0\.0\.1:\d+\/agent-mesh\/t3\/callback$/.test(value.redirectUri) ||
    typeof value.state !== 'string' ||
    !nonce.test(value.state) ||
    typeof value.verifier !== 'string' ||
    !nonce.test(value.verifier) ||
    value.resource !== `${value.origin}/mcp` ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt)
  )
    throw new T3Error('credential', 'T3 pending authorization file is invalid')
  if (value.createdAt > Date.now() || Date.now() - value.createdAt >= PENDING_TTL)
    throw new T3Error('credential', 'T3 pending authorization expired. Start login with --origin')
  const origin = authorizationOrigin(value.origin, allowLoopbackHttp || value.origin === localOrigin)
  if (origin !== value.origin) throw new T3Error('credential', 'T3 pending authorization origin is invalid')
  return {
    origin,
    clientId: value.clientId,
    redirectUri: value.redirectUri,
    state: value.state,
    verifier: value.verifier,
    resource: value.resource,
    createdAt: value.createdAt,
  }
}

function callbackCode(callback: string, pending: PendingAuthorization): string {
  const url = URL.parse(callback)
  if (!url || url.username || url.password || url.hash || url.origin + url.pathname !== pending.redirectUri)
    throw new T3Error('credential', 'T3 callback URI mismatch')
  const query = url.searchParams
  const single = (key: string) => (query.getAll(key).length === 1 ? query.get(key) : null)
  if (single('state') !== pending.state) throw new T3Error('credential', 'T3 callback state mismatch')
  if (single('iss') !== pending.origin) throw new T3Error('credential', 'T3 callback issuer mismatch')
  const code = single('code')
  if (query.has('error') || !code) throw new T3Error('credential', 'T3 authorization was denied or the code is missing or repeated')
  return code
}

async function exchange(pending: PendingAuthorization, code: string, options: AuthorizationOptions) {
  const { origin, clientId, redirectUri, verifier, resource } = pending
  const { localOrigin = T3_ORIGIN, signal } = options
  await verifyEnvironment(origin, localOrigin, signal)
  const { token: tokenEndpoint } = await metadata(origin, signal)
  const issuedAt = Date.now()
  const response = await http(
    tokenEndpoint,
    {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource,
      }),
    },
    signal,
    origin,
  )
  if (response.status === 400) {
    await response.body?.cancel()
    throw new T3Error('credential', 'T3 authorization code was rejected or expired')
  }
  const token = await json(response)
  const expiresAt = issuedAt + (typeof token.expires_in === 'number' ? token.expires_in * 1000 : NaN)
  if (typeof token.access_token !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(token.access_token))
    throw new T3Error('credential', 'T3 issued an invalid access token')
  return {
    token: token.access_token,
    tokenType: token.token_type,
    expiresAt,
    generation: randomBytes(16).toString('hex'),
    authOrigin: origin,
    scopes: typeof token.scope === 'string' ? token.scope.split(/\s+/) : [],
  }
}

async function revokeCredential(localOrigin: string, grant: Pick<Grant, 'token' | 'authOrigin'>, signal?: AbortSignal, allowLoopbackHttp = false) {
  const body = new URLSearchParams({ token: grant.token, token_type_hint: 'access_token' })
  const local = await http(localOrigin + REVOKE_PATH, { method: 'POST', body }, signal)
  await local.body?.cancel()
  if (local.ok) return
  if (grant.authOrigin && grant.authOrigin !== localOrigin) {
    const origin = authorizationOrigin(grant.authOrigin, allowLoopbackHttp)
    await verifyEnvironment(origin, localOrigin, signal)
    const remote = await http(origin + REVOKE_PATH, { method: 'POST', body }, signal, origin)
    await remote.body?.cancel()
    if (remote.ok) return
  }
  throw new T3Error('credential', 'T3 did not confirm credential revocation')
}

export function rotationLock(stateDir: string, scope: 'authorization' | 'usage' = 'authorization') {
  checkDirectories(stateDir, true)
  const path = scope === 'usage' ? join(stateDir, 'credentials', 't3', 'usage-refresh.lock') : join(stateDir, 'credentials', 't3', 'rotation.lock')
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || !owned(entry) || (entry.mode & 0o777) !== 0o600)) throw new T3Error('credential', 'T3 rotation lock has unsafe permissions')
  try {
    return new InstanceLock(path)
  } catch {
    throw new T3Error('credential', 'T3 authorization rotation is in progress')
  }
}

// Reads only the dispatch references needed for rotation. The rotation lock
// excludes concurrent registration against the old grant.
export function pendingRuns(stateDir: string, generation: string): unknown[] {
  const path = join(stateDir, 'mesh.sqlite')
  if (!existsSync(path)) return []
  try {
    const db = openDatabase(path, { readonly: true })
    try {
      return db
        .prepare(`SELECT tasks.agent, json_extract(kv.value, '$.receipt') AS receipt
        FROM kv LEFT JOIN tasks ON tasks.id = json_extract(kv.value, '$.taskId')
        WHERE bucket = 'attempts'
          AND json_extract(kv.value, '$.operation.credentialGeneration') = ?
          AND json_extract(kv.value, '$.phase') IN ('starting', 'running', 'unknown')`)
        .all(generation)
        .map((row) => (object(row) ? { agent: row.agent, receipt: typeof row.receipt === 'string' ? JSON.parse(row.receipt) : undefined } : undefined))
    } finally {
      db.close()
    }
  } catch {
    throw new T3Error('credential', 'Could not verify pending dispatches during authorization rotation')
  }
}

export function canRetire(stateDir: string, generation: string): boolean {
  try {
    return pendingRuns(stateDir, generation).length === 0
  } catch {
    return false
  }
}

function writeCredential(stateDir: string, value: GrantFile) {
  return atomicWrite(credentialPath(stateDir), `${JSON.stringify(value)}\n`, {
    mode: 0o600,
    beforeRename() {
      readCredential(stateDir)
    },
  })
}

export async function retirePrevious(stateDir: string, origin: string, generation: string, signal: AbortSignal) {
  const lock = rotationLock(stateDir)
  try {
    const current = readCredential(stateDir)
    if (!current?.retired || current.generation !== generation || !canRetire(stateDir, current.retired.generation)) return
    if (current.retired.expiresAt > Date.now()) await revokeCredential(origin, current.retired, signal)
    const { retired: _retired, ...active } = current
    await writeCredential(stateDir, active)
  } finally {
    lock.close()
  }
}

/**
 * Publish only after candidate health succeeds. The caller owns the admission pause and
 * supplies evidence that older runs remain reachable/cancelable or have settled.
 */
export async function finishLogin(
  options: AuthorizationOptions & {
    callback: string
    probe: (candidate: Omit<Grant, 'mode'>, signal: AbortSignal) => Promise<RuntimeMode>
    canRetire: (old: Grant, next: Grant, signal: AbortSignal) => Promise<boolean>
  },
) {
  const { stateDir, signal, localOrigin = T3_ORIGIN, allowLoopbackHttp } = options
  const lock = rotationLock(stateDir)
  const revoke = (grant: Pick<Grant, 'token' | 'authOrigin'>, abort?: AbortSignal) => revokeCredential(localOrigin, grant, abort, allowLoopbackHttp)
  const write = (value: GrantFile) => writeCredential(stateDir, value)
  let candidate: Awaited<ReturnType<typeof exchange>> | undefined
  let published = false
  try {
    const pending = consumePending(stateDir, allowLoopbackHttp, localOrigin)
    const code = callbackCode(options.callback, pending)
    const current = readCredential(stateDir)
    if (current?.retired && !(await options.canRetire(current.retired, current, signal)))
      throw new T3Error('credential', 'Previous T3 authorization is still needed for active runs')
    if (current?.retired) {
      await revoke(current.retired, signal)
      const { retired: _retired, ...active } = current
      await write(active)
    }
    const issued = await exchange(pending, code, options)
    candidate = issued
    const { scopes, tokenType, ...next } = issued
    if (tokenType !== 'Bearer') throw new T3Error('credential', 'T3 issued an invalid access token')
    if (
      !Number.isSafeInteger(next.expiresAt) ||
      next.expiresAt > 8.64e15 ||
      next.expiresAt <= Date.now() ||
      !OPERATE_SCOPES.every((scope) => scopes.includes(scope))
    )
      throw new T3Error('credential', 'T3 issued authorization without usable expiry or orchestration permissions')
    const mode = await options.probe(next, signal)
    if (!runtimeModes.includes(mode) || (mode === 'full-access' && !['settings:write', 'source-control:write'].every((scope) => scopes.includes(scope))))
      throw new T3Error('credential', 'T3 approved runtime mode does not match the issued permissions')
    signal.throwIfAborted()
    const active = { ...next, mode }
    const retired = current && {
      token: current.token,
      expiresAt: current.expiresAt,
      generation: current.generation,
      mode: current.mode,
      authOrigin: current.authOrigin,
    }
    const safeToRevoke = retired ? await options.canRetire(retired, active, signal).catch(() => false) : false
    signal.throwIfAborted()
    await write({ ...active, ...(retired ? { retired } : {}) })
    published = true
    let previousAuthorization = retired ? 'retained' : 'none'
    if (retired) {
      try {
        if (safeToRevoke) {
          await revoke(retired, signal)
          await write(active)
          previousAuthorization = 'revoked'
        }
      } catch {
        // The published grant remains usable. Preserve the old grant for a safe retry.
      }
    }
    return { ...credentialSummary(active), previousAuthorization }
  } finally {
    if (candidate && !published) await revoke(candidate).catch(() => {})
    lock.close()
  }
}
