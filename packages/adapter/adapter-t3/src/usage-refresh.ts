import { channel } from 'node:diagnostics_channel'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentConfig } from '@agent-mesh/adapter-kit'
import { object } from '@agent-mesh/kernel/errors'
import { loopbackOrigin, loopbackRequest, T3_ORIGIN } from './mcp-client.ts'
import { cachedUsageCheckedAt } from './models.ts'

type Failure = 'credential' | 'transport' | 'timeout' | 'protocol' | 'rate-limited' | 'cache'
const failureMessages: Record<Failure, string> = {
  credential: 'T3 额度刷新授权失败',
  transport: 'T3 额度刷新连接失败',
  timeout: 'T3 额度刷新连接超时',
  protocol: 'T3 额度刷新 RPC 响应异常',
  'rate-limited': 'T3 额度刷新 HTTP 429',
  cache: 'T3 额度缓存更新时间未前进',
}

export class UsageRefreshError extends Error {
  constructor(readonly kind: Failure) {
    super(failureMessages[kind])
  }
}

function httpFailure(status: number) {
  return new UsageRefreshError(status === 401 || status === 403 ? 'credential' : status === 429 ? 'rate-limited' : 'transport')
}

async function ticket(origin: string, token: string, signal: AbortSignal): Promise<string> {
  const result = await loopbackRequest(`${origin}/api/auth/websocket-ticket/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal,
  })
  if (!result.ok) {
    await result.body?.cancel()
    throw httpFailure(result.status)
  }
  const value: unknown = await result.json().catch(() => {
    signal.throwIfAborted()
    throw new UsageRefreshError('protocol')
  })
  if (!object(value) || typeof value.ticket !== 'string' || !/^[A-Za-z0-9._~+/=-]{1,16384}$/.test(value.ticket)) throw new UsageRefreshError('protocol')
  return value.ticket
}

function exitFailure(exit: Record<string, unknown>) {
  const cause = object(exit.cause) ? exit.cause.reasons : exit.cause
  const reasons = Array.isArray(cause) ? cause : []
  for (const reason of reasons) {
    if (!object(reason) || !object(reason.error)) continue
    if (reason.error._tag === 'EnvironmentAuthorizationError' || reason.error.status === 401 || reason.error.status === 403)
      return new UsageRefreshError('credential')
    if (reason.error.status === 429) return new UsageRefreshError('rate-limited')
  }
  return new UsageRefreshError('protocol')
}

async function refreshRpc(url: URL, signal: AbortSignal, instanceId?: string): Promise<'Exit'> {
  signal.throwIfAborted()
  const id = 0
  let status = 0
  // The WebSocket API hides rejected upgrade status codes. Node's Undici
  // response channel lets us classify this request without logging its URL.
  const upgradeHeaders = channel('undici:request:headers')
  const observeUpgrade = (event: unknown) => {
    if (!object(event) || !object(event.request) || !object(event.response)) return
    if (event.request.origin === `http://${url.host}` && event.request.path === url.pathname + url.search && typeof event.response.statusCode === 'number')
      status = event.response.statusCode
  }
  upgradeHeaders.subscribe(observeUpgrade)
  try {
    return await new Promise<'Exit'>((resolve, reject) => {
      const socket = new WebSocket(url)
      const stop = () => finish(new UsageRefreshError('timeout'))
      const failed = () => finish(httpFailure(status))
      const send = (frame: object) => {
        try {
          socket.send(JSON.stringify(frame))
        } catch {
          failed()
        }
      }
      let ping: NodeJS.Timeout | undefined
      const open = () => {
        send({
          _tag: 'Request',
          id,
          tag: 'server.refreshProviders',
          payload: { limitsOnly: true, fresh: true, ...(instanceId === undefined ? {} : { instanceId }) },
          headers: [],
        })
        if (socket.readyState === WebSocket.OPEN) ping = setInterval(() => send({ _tag: 'Ping' }), 5000).unref()
      }
      const message = ({ data }: MessageEvent) => {
        try {
          if (typeof data !== 'string' || data.length > 1024 * 1024) throw new UsageRefreshError('protocol')
          const decoded: unknown = JSON.parse(data)
          const frames: unknown[] = Array.isArray(decoded) ? decoded : [decoded]
          for (const frame of frames) {
            if (!object(frame)) throw new UsageRefreshError('protocol')
            if (frame._tag === 'Pong') continue
            if (frame._tag === 'Ping') {
              send({ _tag: 'Pong' })
              continue
            }
            if (frame._tag !== 'Exit' || frame.requestId !== id || !object(frame.exit)) throw new UsageRefreshError('protocol')
            if (frame.exit._tag === 'Failure') throw exitFailure(frame.exit)
            if (frame.exit._tag !== 'Success') throw new UsageRefreshError('protocol')
            finish()
            return
          }
          if (frames.length === 0) throw new UsageRefreshError('protocol')
        } catch (error) {
          finish(error instanceof UsageRefreshError ? error : new UsageRefreshError('protocol'))
        }
      }
      function finish(error?: UsageRefreshError) {
        clearInterval(ping)
        signal.removeEventListener('abort', stop)
        socket.removeEventListener('open', open)
        socket.removeEventListener('message', message)
        socket.removeEventListener('error', failed)
        socket.removeEventListener('close', failed)
        socket.close()
        if (error) reject(error)
        else resolve('Exit')
      }
      signal.addEventListener('abort', stop, { once: true })
      socket.addEventListener('open', open)
      socket.addEventListener('message', message)
      socket.addEventListener('error', failed)
      socket.addEventListener('close', failed)
    })
  } finally {
    upgradeHeaders.unsubscribe(observeUpgrade)
  }
}

export async function refreshUsage({
  token,
  instanceId,
  origin = T3_ORIGIN,
  signal,
  timeoutMs = 60_000,
}: {
  token: string
  instanceId?: string
  origin?: string
  signal?: AbortSignal
  timeoutMs?: number
}) {
  const deadline = AbortSignal.timeout(timeoutMs)
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    const safeOrigin = loopbackOrigin(origin)
    const ws = new URL(`${safeOrigin.replace('http:', 'ws:')}/ws`)
    ws.searchParams.set('orchestrationProtocol', '2')
    ws.searchParams.set('wsTicket', await ticket(safeOrigin, token, bounded))
    return await refreshRpc(ws, bounded, instanceId)
  } catch (error) {
    if (error instanceof UsageRefreshError) throw error
    throw new UsageRefreshError(bounded.aborted ? 'timeout' : 'transport')
  }
}

export async function waitForUsageCaches(
  targets: ReadonlyMap<string, AgentConfig>,
  before: ReadonlyMap<string, number>,
  signal?: AbortSignal,
  timeoutMs = 20_000,
  pollMs = 500,
) {
  const deadline = AbortSignal.timeout(timeoutMs)
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
  const left = new Map(targets)
  const advanced: string[] = []
  while (left.size && !bounded.aborted) {
    const checks = await Promise.all([...left].map(async ([ref, agent]) => [ref, await cachedUsageCheckedAt(agent)] as const))
    for (const [ref, checkedAt] of checks) {
      if (checkedAt > (before.get(ref) ?? -Infinity)) {
        advanced.push(ref)
        left.delete(ref)
      }
    }
    if (left.size && !bounded.aborted) await sleep(pollMs, undefined, { signal: bounded }).catch(() => {})
  }
  return advanced
}
