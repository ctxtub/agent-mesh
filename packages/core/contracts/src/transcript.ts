/** Standard envelope and host-independent display contract. */
import { createHash } from 'node:crypto'
import { object } from '@agent-mesh/kernel/errors'
import { deepSanitize, sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'
import { type Static, type TProperties, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

export { truncateUtf8 }
export const TRANSCRIPT_SCHEMA = 'mesh.transcript/2'
const ID_REQUIRED_TYPES = ['assistant/message', 'tool/call', 'tool/result']
const BoundedMessageId = Type.String({ minLength: 1, maxLength: 256 })
const nullableText = Type.Union([Type.String(), Type.Null()])
const parts = Type.Array(Type.Object({ kind: Type.Union([Type.Literal('text'), Type.Literal('reasoning')]), text: Type.String() }))
const display = <C extends string, F extends TProperties>(cat: C, fields: F) =>
  Type.Object({ cat: Type.Literal(cat), ...fields }, { additionalProperties: false })
export const DisplaySchema = Type.Union([
  display('user', { text: Type.String() }),
  display('turn-start', { model: Type.Union([Type.String(), Type.Object({}), Type.Null()]) }),
  display('turn-end', { reason: Type.String(), final: Type.Optional(Type.Array(Type.String())) }),
  display('assistant', { text: Type.String(), parts, final: Type.Optional(Type.Boolean()) }),
  display('reasoning', { text: Type.String(), parts }),
  display('tool-call', {
    name: Type.String(),
    title: Type.String(),
    kind: Type.Union(['command', 'read', 'edit', 'search', 'fetch', 'delegate', 'other', 'think'].map((k) => Type.Literal(k))),
    arg: nullableText,
    rawInput: Type.Optional(Type.Unknown()),
    delegate: Type.Optional(Type.Object({ to: nullableText, text: nullableText })),
  }),
  display('tool-result', {
    status: Type.Union([Type.Literal('running'), Type.Literal('done'), Type.Literal('failed')]),
    output: nullableText,
    exitCode: Type.Union([Type.Number(), Type.Null()]),
    changes: Type.Union([
      Type.Array(Type.Object({ path: Type.String(), kind: Type.Optional(Type.Unknown()), diff: Type.Optional(Type.String()) })),
      Type.Null(),
    ]),
    isError: Type.Boolean(),
    outputTruncated: Type.Optional(Type.Boolean()),
  }),
  display('plan', { entries: Type.Array(Type.Object({ content: Type.String(), status: Type.String(), priority: Type.Optional(Type.Unknown()) })) }),
  display('error', { code: Type.Unknown(), message: Type.String() }),
])
const TranscriptEventSchema = Type.Object({
  type: Type.String(),
  ts: Type.Number(),
  turn: Type.Optional(Type.Integer()),
  id: Type.Optional(BoundedMessageId),
  nativeType: Type.Optional(Type.String()),
  data: Type.Optional(Type.Unknown()),
  display: Type.Optional(DisplaySchema),
})
export type TranscriptEvent = Static<typeof TranscriptEventSchema>
/** 转录的配额和合并节奏。 */
export const TRANSCRIPT_DEFAULTS = Object.freeze({
  textBytes: 16384,
  eventBytes: 32768,
  maxEvents: 5000,
  idleMs: 300,
  maxMs: 5000,
})
export type TranscriptCaps = { [K in keyof typeof TRANSCRIPT_DEFAULTS]: number }
const byteLength = (value: unknown) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value ?? null))
type Loose = Record<string, unknown>

/** Replace binary payloads after redaction and before the native byte budget.
 * Metadata describes decoded content; repeating normalization is idempotent. */
export function omitTranscriptBinary(value: unknown): unknown {
  const describe = (base64: string) => {
    const decoded = Buffer.from(base64, 'base64')
    return { bytes: decoded.length, sha256: createHash('sha256').update(decoded).digest('hex') }
  }
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') {
      return item.replace(/data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([a-z0-9+/]*={0,2})/gi, (_url, mime: string, base64: string) => {
        const { bytes, sha256 } = describe(base64)
        return `[omitted ${mime} ${bytes} bytes sha256:${sha256.slice(0, 12)}]`
      })
    }
    if (Array.isArray(item)) return item.map(visit)
    if (!object(item)) return item
    const binaryKey =
      ['image', 'audio'].includes(String(item.type)) && typeof item.data === 'string'
        ? 'data'
        : typeof item.blob === 'string' && typeof item.mimeType === 'string'
          ? 'blob'
          : null
    const out = Object.fromEntries(
      Object.entries(item)
        .filter(([key]) => key !== binaryKey)
        .map(([key, child]) => [key, visit(child)]),
    )
    if (binaryKey) return { ...out, mimeType: item.mimeType ?? 'application/octet-stream', ...describe(item[binaryKey] as string), omitted: true }
    return out
  }
  return visit(value)
}

export function normalizeTranscriptEvent(
  input: unknown,
  { caps = TRANSCRIPT_DEFAULTS, safe = sanitize }: { caps?: TranscriptCaps; safe?: (text: string) => string } = {},
): Record<string, unknown> | null {
  if (!object(input)) return null
  const raw = input as Loose
  const { type } = raw
  if (typeof type !== 'string' || !type || type.length > 128) return null
  if (raw.seq !== undefined && !(Number.isSafeInteger(raw.seq) && (raw.seq as number) >= 1)) return null
  if (raw.ts !== undefined && (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))) return null
  if (raw.turn !== undefined && !(Number.isSafeInteger(raw.turn) && (raw.turn as number) >= 0)) return null
  if (raw.id !== undefined && !Value.Check(BoundedMessageId, raw.id)) return null
  if (ID_REQUIRED_TYPES.includes(type) && raw.id === undefined) return null
  if (raw.nativeType !== undefined && (typeof raw.nativeType !== 'string' || !raw.nativeType || raw.nativeType.length > 256)) return null
  const data = raw.data === undefined ? {} : raw.data
  const sanitized = omitTranscriptBinary(deepSanitize(data, safe))
  let dataJson: string | undefined
  try {
    dataJson = JSON.stringify(sanitized)
  } catch {
    return null
  }
  if (dataJson === undefined) return null
  const out: Record<string, unknown> = {
    ...(raw.seq !== undefined ? { seq: raw.seq } : {}),
    ts: (raw.ts as number | undefined) ?? Date.now(),
    turn: (raw.turn as number | undefined) ?? 0,
    type,
    ...(raw.id !== undefined ? { id: raw.id } : {}),
    ...(raw.nativeType !== undefined ? { nativeType: raw.nativeType } : {}),
    ...(raw.display !== undefined ? { display: omitTranscriptBinary(deepSanitize(raw.display, safe)) } : {}),
    data: sanitized,
  }
  if (raw.truncated === true) out.truncated = true
  const nativeBytes = (event: Loose) => {
    const { display: _display, ...native } = event
    return byteLength(native)
  }
  if (nativeBytes(out) <= caps.eventBytes) return out
  out.truncated = true
  // Sanitize first; mutate only the sanitized tree. Stable traversal order breaks
  // ties between equally long leaves deterministically.
  const leaves: { parent: Loose; key: string; text: string; bytes: number; order: number }[] = []
  const collect = (parent: Loose, key: string) => {
    const value = parent[key]
    if (typeof value === 'string') leaves.push({ parent, key, text: value, bytes: Buffer.byteLength(value), order: leaves.length })
    else if (value && typeof value === 'object') {
      for (const child of Object.keys(value)) collect(value as Loose, child)
    }
  }
  collect(out, 'data')
  const marker = '…[truncated]'
  const markerBytes = Buffer.byteLength(marker)
  // Keep more than the display's 8 KiB output prefix whenever the budget allows.
  // Only lower that floor if structure plus these prefixes cannot fit.
  for (const floor of [8192 + markerBytes + 4, markerBytes]) {
    for (;;) {
      leaves.sort((a, b) => b.bytes - a.bytes || a.order - b.order)
      const leaf = leaves[0]
      if (!leaf || leaf.bytes <= floor) break
      const target = Math.max(floor, leaves.find((item) => item.bytes < leaf.bytes)?.bytes ?? floor)
      const lowBytes = target
      const set = (bytes: number) => {
        leaf.parent[leaf.key] = (bytes > markerBytes ? truncateUtf8(leaf.text, bytes - markerBytes).text : '') + marker
      }
      set(lowBytes)
      if (nativeBytes(out) <= caps.eventBytes) {
        // JSON escaping makes byte savings non-linear; find the largest prefix
        // that fits using the actual serialized native envelope.
        let low = lowBytes,
          high = leaf.bytes - 1
        while (low < high) {
          const mid = Math.ceil((low + high) / 2)
          set(mid)
          if (nativeBytes(out) <= caps.eventBytes) low = mid
          else high = mid - 1
        }
        set(low)
        return out
      }
      leaf.bytes = Buffer.byteLength(leaf.parent[leaf.key] as string)
    }
  }
  // A huge number of keys/non-string values can exceed the cap by itself.
  const serial = typeof sanitized === 'string' ? sanitized : dataJson
  let low = 0,
    high = Math.max(0, caps.eventBytes - nativeBytes({ ...out, data: '' }))
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    out.data = truncateUtf8(serial, mid).text
    if (nativeBytes(out) <= caps.eventBytes) low = mid
    else high = mid - 1
  }
  out.data = low > 0 ? truncateUtf8(serial, low).text : ''
  return out
}

/** 只有最终回复的宿主：把回复写成一条标准的正文事件。 */
export function finalReplyEvent(id: string, text: string, final = false) {
  return {
    type: 'assistant/message',
    id,
    display: { cat: 'assistant', text, parts: [{ kind: 'text', text }], ...(final ? { final } : {}) },
    data: { role: 'assistant', content: [{ type: 'text', text }], ...(final ? { final } : {}) },
  }
}
