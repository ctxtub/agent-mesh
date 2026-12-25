/**
 * 秘密脱敏与 UTF-8 安全截断。
 * 边界：零 I/O；kernel 内仅依赖 errors。秘密集合由调用方注入，本层不感知来源。
 */
import { Buffer } from 'node:buffer'
import { ensure, object } from './errors.ts'

/**
 * 对单段文本脱敏：先按长度降序替换已登记秘密（短于 8 字符的秘密不参与，防误伤），
 * 再按通用形态遮蔽 sk-* 与 Bearer 令牌。
 * 副作用：无。失败方式：不抛错；非字符串输入经 String() 转换后处理。
 */
export function sanitize(value: unknown, secrets: string[] = []): string {
  let text = String(value ?? '')
  for (const secret of secrets.filter((s) => typeof s === 'string' && s.length >= 8).sort((a, b) => b.length - a.length))
    text = text.split(secret).join('[REDACTED]')
  return text.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/-]{16,})/g, '[REDACTED]')
}

/**
 * 递归脱敏嵌套结构：字符串经 safe 处理；对象与数组受深度(6)/宽度(64)配额限制，
 * 超限子树替换为省略标记而非原样返回（原样返回会把未脱敏的秘密泄漏给转录）。
 * 副作用：无。失败方式：不抛错。
 */
export function deepSanitize(value: unknown, safe: (text: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return safe(value)
  if (depth >= 6) return '[omitted: depth]'
  if (Array.isArray(value)) return value.slice(0, 64).map((v) => deepSanitize(v, safe, depth + 1))
  if (object(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value).slice(0, 64)) out[k] = deepSanitize(v, safe, depth + 1)
    return out
  }
  return value
}

/**
 * 按字节上限截断 UTF-8 字符串：从截点回退到最近一个前导字节，
 * 保证多字节字符（含星外码位）不被劈开且结果不超过上限。
 * 副作用：无。失败方式：text 非字符串或 maxBytes 非正整数 throw MeshError(-32602)。
 */
export function truncateUtf8(text: unknown, maxBytes: unknown): { text: string; truncated: boolean } {
  ensure(typeof text === 'string', 'text must be a string')
  ensure(Number.isSafeInteger(maxBytes) && (maxBytes as number) > 0, 'maxBytes must be positive')
  const t = text as string
  const max = maxBytes as number
  const buf = Buffer.from(t, 'utf8')
  if (buf.length <= max) return { text: t, truncated: false }
  let end = max
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end-- // 0b10xxxxxx continuation byte → move left
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true }
}
