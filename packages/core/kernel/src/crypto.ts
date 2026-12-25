/**
 * ID 与时间、规范化序列化、SHA-256 摘要、HMAC 签名分页游标。
 * 边界：零 I/O；仅使用 node:crypto 与 node:timers/promises 的纯计算能力，kernel 内仅依赖 errors。
 */
import { Buffer } from 'node:buffer'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { ensure, MeshError, object, str } from './errors.ts'

/** 随机 UUID（v4）字符串。无副作用外暴露。 */
export const uid = (): string => randomUUID()

/** 当前时刻的 ISO-8601 字符串。无副作用。 */
export const now = (): string => new Date().toISOString()

/**
 * 可取消的定时等待。
 * 副作用：挂起一个定时器。失败方式：signal 触发后以 AbortError reject；不抛 MeshError。
 */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('This operation was aborted'))
    // 正常到期必须摘除 abort 监听：signal 常是守护生命周期级（ctx.stop.signal），不摘会逐次累积泄漏。
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('This operation was aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 规范化序列化：对象键按字典序排列并剔除 undefined 成员，产出对键序稳定的字符串。
 * 副作用：无。失败方式：循环引用或不可序列化值由 JSON.stringify 原样抛错（TypeError），不包 MeshError。
 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (object(value))
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`
  return JSON.stringify(value) as string
}

/**
 * SHA-256 十六进制摘要；非字符串输入先经 canonical 规范化，保证与键序无关。
 * 副作用：无。失败方式：不抛 MeshError；不可序列化输入由 JSON.stringify 抛 TypeError。
 */
export const digest = (value: unknown): string =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : canonical(value))
    .digest('hex')

/**
 * 常量时间字符串比较：先各自取摘要再比较，避免按长度或前缀提前返回泄密。
 * 副作用：无。失败方式：不抛错；任一入参非字符串即返回 false。
 */
export const equal = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && timingSafeEqual(Buffer.from(digest(a), 'hex'), Buffer.from(digest(b), 'hex'))

/**
 * 生成 HMAC 签名分页游标：`base64url(payload).hex-hmac-sha256(body)`。
 * 副作用：无。失败方式：payload 不可序列化时由 JSON.stringify 原样抛错。
 */
export function cursorEncode(secret: string, payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${createHmac('sha256', secret).update(body).digest('hex')}`
}

/**
 * 校验并解码分页游标：先验签名再核对 scope。
 * 副作用：无。失败方式：一切畸形、签名不符或 scope 不符统一
 *          throw MeshError(-32602, 'Invalid or mismatched pageToken')——
 *          不对外区分签名错误与 scope 错误，避免游标校验成为预言机。
 */
export function cursorDecode(secret: string, token: unknown, scope: string): Record<string, unknown> {
  try {
    str(token, 'pageToken', 4096)
    const [body, signature, extra] = (token as string).split('.')
    ensure(!extra && equal(signature, createHmac('sha256', secret).update(body).digest('hex')), 'Invalid cursor')
    const data: Record<string, unknown> = JSON.parse(Buffer.from(body, 'base64url').toString())
    ensure(data.scope === scope, 'Cursor does not match request')
    return data
  } catch {
    throw new MeshError(-32602, 'Invalid or mismatched pageToken')
  }
}
