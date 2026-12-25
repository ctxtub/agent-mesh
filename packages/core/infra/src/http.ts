/** 出站 HTTP：合并超时与取消、禁止跟随跳转、限制响应大小。状态码怎么处理、报什么错由调用方决定。 */
export class HttpError extends Error {}

/** 响应体读取超出 maxBytes：maxBytes 留给调用方按各自语义映射。 */
export class BodyTooLargeError extends HttpError {
  readonly maxBytes: number
  constructor(maxBytes: number) {
    super('Response exceeds size limit')
    this.maxBytes = maxBytes
  }
}

/**
 * 出站请求信号：内部 deadline（timeoutMs）与调用方外部 signal 并联，任一触发
 * 即中止——内部超时不吞掉外部取消，外部取消也不放松内部 deadline。
 */
export function outboundSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
}

/** fetchOutbound 入参：signal/redirect 由本模块接管（外部 signal 仍可并联传入）。 */
export type OutboundInit = Omit<RequestInit, 'signal' | 'redirect'> & { timeoutMs: number; signal?: AbortSignal }

/**
 * 出站 fetch：固定 redirect:'error'（拒绝静默跟随跳转，防止凭据被带向未授权
 * 端点），信号取 outboundSignal(timeoutMs, signal)。
 * 副作用：发起一次 HTTP 请求。失败方式：返回原始 Response，状态码判定是调用方
 * 职责；fetch 原生异常（含超时/取消/重定向拒绝）原样抛出，不包装。
 */
export function fetchOutbound(url: string | URL, init: OutboundInit): Promise<Response> {
  const { timeoutMs, signal, ...rest } = init
  return fetch(url, { ...rest, redirect: 'error', signal: outboundSignal(timeoutMs, signal) })
}

/**
 * 带上限的响应体读取：逐块累计，超限立即抛 BodyTooLargeError 并在 finally 中
 * cancel reader；body 缺失（HEAD/204 等）返回空 Buffer，判空留给调用方。
 * 失败方式：超限 BodyTooLargeError；流读异常原样抛出。
 */
export async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const body = response.body
  if (!body) return Buffer.alloc(0)
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const r = await reader.read()
      if (r.done) break
      size += r.value.length
      if (size > maxBytes) throw new BodyTooLargeError(maxBytes)
      parts.push(r.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(parts)
}
