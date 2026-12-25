import { execFile } from 'node:child_process'
import { unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { ensure, object } from '@agent-mesh/kernel/errors'
import { checkDirectories, readPrivateJson, rotationLock } from './auth.ts'

const exec = promisify(execFile)
const LABEL = 'agent-mesh-usage-refresh'
const DEFAULT_TTL = '90d'
export const USAGE_RENEW_WINDOW_MS = 7 * 86_400_000
export const usageTokenPath = (stateDir: string) => join(stateDir, 'credentials', 't3', 'usage-refresh.json')
export const defaultT3Command = () => join(homedir(), '.local', 'bin', 't3')
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/.test(id)
const validToken = (token: unknown): token is string => typeof token === 'string' && /^[A-Za-z0-9._~+/=-]{1,16384}$/.test(token)
const validTime = (time: unknown): time is number => Number.isSafeInteger(time) && Number(time) > 0 && Number(time) <= 8.64e15

export type UsageToken = {
  token: string
  issuedAt: number
  expiresAt: number
  label: string
  sessionId: string | null
}

export function readUsageToken(stateDir: string): UsageToken | undefined {
  try {
    if (!checkDirectories(stateDir)) return
    const value = readPrivateJson(usageTokenPath(stateDir))
    if (value === undefined) return
    if (
      object(value) &&
      validToken(value.token) &&
      validTime(value.issuedAt) &&
      validTime(value.expiresAt) &&
      value.expiresAt > value.issuedAt &&
      (value.label === LABEL || value.label === `${LABEL}-dev`) &&
      (value.sessionId === null || validId(value.sessionId))
    )
      return value as UsageToken
  } catch {
    // Filesystem and JSON errors can include private data.
  }
  throw new Error('T3 额度刷新凭证文件无效或权限异常')
}

async function t3(command: string, args: string[], signal?: AbortSignal) {
  try {
    const { stdout } = await exec(command, ['auth', 'session', ...args, '--log-level', 'none'], {
      signal,
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })
    return stdout
  } catch {
    // execFile rejection contains stdout and stderr, including issued secrets.
    throw new Error(`T3 额度凭证命令执行失败（${args[0]}）`)
  }
}

function ttlMilliseconds(ttl: string) {
  const units = { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 } as const
  const match = /^([1-9]\d{0,8})(s|m|h|d)$/.exec(ttl)
  ensure(match, 'T3 凭证有效期应为正整数加 s、m、h 或 d，例如 90d')
  ensure(Number(match![1]) * units[match![2] as keyof typeof units] <= 8.64e15 - Date.now(), 'T3 凭证有效期过长')
  return Number(match![1]) * units[match![2] as keyof typeof units]
}

async function findSession(command: string, grant: Pick<UsageToken, 'issuedAt' | 'label'>, signal?: AbortSignal, previous?: UsageToken) {
  try {
    const list: unknown = JSON.parse(await t3(command, ['list', '--json'], signal))
    if (!Array.isArray(list)) return
    const candidates = list
      .flatMap((row) => {
        if (
          !object(row) ||
          !object(row.client) ||
          row.client.label !== grant.label ||
          row.method !== 'bearer-access-token' ||
          !validId(row.sessionId) ||
          row.sessionId === previous?.sessionId ||
          typeof row.issuedAt !== 'string' ||
          typeof row.expiresAt !== 'string'
        )
          return []
        const issuedAt = Date.parse(row.issuedAt)
        const expiresAt = Date.parse(row.expiresAt)
        if (
          issuedAt === previous?.issuedAt ||
          !validTime(issuedAt) ||
          !validTime(expiresAt) ||
          expiresAt <= issuedAt ||
          Math.abs(issuedAt - grant.issuedAt) > 20_000
        )
          return []
        return [{ issuedAt, expiresAt, sessionId: row.sessionId }]
      })
      .sort((a, b) => Math.abs(a.issuedAt - grant.issuedAt) - Math.abs(b.issuedAt - grant.issuedAt))
    const [first, next] = candidates
    if (first && (!next || Math.abs(first.issuedAt - grant.issuedAt) < Math.abs(next.issuedAt - grant.issuedAt))) return first
  } catch {
    // The token is usable even when session metadata is temporarily unavailable.
  }
}

async function revokeSession(command: string, grant: UsageToken, signal?: AbortSignal, replacement?: UsageToken) {
  const sessionId = grant.sessionId ?? (await findSession(command, grant, signal, replacement))?.sessionId
  if (!sessionId) {
    if (grant.expiresAt <= Date.now()) return
    throw new Error('找不到 T3 额度凭证的 session id，请在 T3 中核对会话')
  }
  await t3(command, ['revoke', sessionId], signal)
  return sessionId
}

type TokenOptions = { stateDir: string; command: string; signal?: AbortSignal }
type IssueOptions = TokenOptions & { ttl?: string; force?: boolean; renew?: boolean; dev?: boolean }

export async function issueUsageToken({ stateDir, command, signal, ttl = DEFAULT_TTL, force, renew, dev }: IssueOptions) {
  const lifetime = ttlMilliseconds(ttl)
  const lock = rotationLock(stateDir, 'usage')
  try {
    const old = readUsageToken(stateDir)
    const now = Date.now()
    if (renew && (!old || old.expiresAt - now >= USAGE_RENEW_WINDOW_MS)) return
    ensure(force || renew || !old || old.expiresAt <= now, '已有有效的 T3 额度刷新凭证，重签请使用 --force')
    const label = (dev ? `${LABEL}-dev` : undefined) ?? (renew ? old?.label : undefined) ?? LABEL
    signal?.throwIfAborted()
    const token = (await t3(command, ['issue', '--scope', 'orchestration:read', '--label', label, '--ttl', ttl, '--token-only'])).trim()
    if (!validToken(token)) throw new Error('T3 未返回有效的额度刷新凭证')
    const grant: UsageToken = { token, issuedAt: now, expiresAt: now + lifetime, label, sessionId: null }
    // After issuance, finish tracking the new session even if shutdown was requested.
    const session = await findSession(command, grant, undefined, old)
    if (session) Object.assign(grant, session)
    try {
      await atomicWrite(usageTokenPath(stateDir), `${JSON.stringify(grant)}\n`, { mode: 0o600 })
    } catch {
      await revokeSession(command, grant).catch(() => {})
      throw new Error('无法保存 T3 额度刷新凭证')
    }
    let oldRevoked = true
    if (old && (old.sessionId === null || old.sessionId !== grant.sessionId)) {
      try {
        await revokeSession(command, old, undefined, grant)
      } catch {
        oldRevoked = false
      }
    }
    return { grant, oldRevoked }
  } finally {
    lock.close()
  }
}

async function revokeUsageToken({ stateDir, command, signal }: TokenOptions) {
  if (!readUsageToken(stateDir)) return null
  const lock = rotationLock(stateDir, 'usage')
  try {
    const grant = readUsageToken(stateDir)
    if (!grant) return null
    const sessionId = await revokeSession(command, grant, signal)
    await unlink(usageTokenPath(stateDir))
    return { sessionId }
  } finally {
    lock.close()
  }
}

function summary(grant: UsageToken | null | undefined) {
  return { configured: Boolean(grant), expiresAt: grant ? new Date(grant.expiresAt).toISOString() : null, sessionId: grant?.sessionId ?? null }
}

export async function usageTokenCli(action: string, options: TokenOptions, flags: Record<string, unknown>) {
  const actions = ['issue', 'status', 'revoke']
  ensure(actions.includes(action), 'Use agent-mesh t3 usage-token issue|status|revoke --config FILE')
  const allowed = ['config', 'json', ...(action === 'issue' ? ['ttl', 'force', 'dev'] : [])]
  ensure(
    Object.keys(flags).every((key) => allowed.includes(key)),
    'Unexpected option for T3 usage-token',
  )
  if (action === 'status') {
    console.log(JSON.stringify(summary(readUsageToken(options.stateDir))))
  } else if (action === 'issue') {
    const result = await issueUsageToken({ ...options, ttl: flags.ttl as string | undefined, force: flags.force === true, dev: flags.dev === true })
    console.log(JSON.stringify({ issued: true, expiresAt: new Date(result!.grant.expiresAt).toISOString(), sessionId: result!.grant.sessionId }))
    if (!result!.oldRevoked) console.error('新凭证已生效，旧 T3 额度凭证撤销失败')
  } else {
    const grant = await revokeUsageToken(options)
    console.log(JSON.stringify({ revoked: Boolean(grant), sessionId: grant?.sessionId ?? null }))
  }
  return 0
}
