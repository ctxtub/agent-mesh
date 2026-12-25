/**
 * 统一错误类型与入参校验。
 * 边界：零 I/O、零仓库内依赖；本文件只定义类型与纯函数，不触碰进程、网络、存储。
 */

/**
 * Mesh 统一错误：code 为 JSON-RPC 错误码，reason 为 google.rpc.ErrorInfo 原因码。
 * 副作用：无。失败方式：本类即错误载体，由调用方抛出。
 */
export class MeshError extends Error {
  code: number
  reason: string | undefined
  metadata?: Record<string, string>
  constructor(code: number, message: string, reason?: string, metadata?: Record<string, string>) {
    super(message)
    this.code = code
    this.reason = reason
    this.metadata = metadata
  }
  /** 序列化为 JSON-RPC error 对象；有 reason 时附带 ErrorInfo detail。 */
  json() {
    const hasMeta = this.metadata && Object.keys(this.metadata).length > 0
    return {
      code: this.code,
      message: this.message,
      ...(this.reason
        ? {
            data: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                domain: 'agent-mesh',
                reason: this.reason,
                ...(hasMeta ? { metadata: this.metadata } : {}),
              },
            ],
          }
        : {}),
    }
  }
}

/**
 * 断言守卫：value 为假即抛错，为真时原样返回供链式使用。
 * 副作用：无。失败方式：throw MeshError(code, message, reason)，code 默认 -32602。
 */
export function ensure<T>(value: T, message: string, code = -32602, reason?: string): T {
  if (!value) throw new MeshError(code, message, reason)
  return value
}

/** 判定为普通对象（非 null、非数组）。无副作用。 */
export const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 有限数字，排除 NaN 与无穷。 */
export const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** 捕获到的任意值 → 一句错误文字。 */
export const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 校验非空有界字符串并原样返回。
 * 副作用：无。失败方式：throw MeshError(-32602, `${name}: invalid string`)。
 */
export function str(value: unknown, name = 'value', max = 131072): string {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= max, `${name}: invalid string`)
  return value as string
}

/**
 * 可选整数入参：value 为 undefined 时取 fallback，否则要求 min..max 内的安全整数。
 * 副作用：无。失败方式：throw MeshError(-32602, `integer must be ${min}..${max}`)。
 */
export function integer(value: number | undefined, fallback: number, min = 0, max = 1000): number {
  if (value === undefined) return fallback
  ensure(Number.isSafeInteger(value) && value >= min && value <= max, `integer must be ${min}..${max}`)
  return value
}

/**
 * 校验并解析 URL：仅放行 http/https，拒绝内嵌凭据与 fragment。
 * 副作用：无。失败方式：不可解析或非字符串 throw MeshError(-32602, 'Invalid URL')；
 *          协议/凭据/fragment 不合规 throw MeshError(-32602, 'Unsafe URL')。
 */
export function url(value: unknown): URL {
  let result: URL
  try {
    result = new URL(str(value, 'url', 4096))
  } catch {
    throw new MeshError(-32602, 'Invalid URL')
  }
  ensure(['http:', 'https:'].includes(result.protocol) && !result.username && !result.password && !result.hash, 'Unsafe URL')
  return result
}
