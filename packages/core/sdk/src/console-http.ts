import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import {
  ASSISTANT_COMMANDS,
  ASSISTANT_LOG_LEVELS,
  ASSISTANT_OUTCOMES,
  ASSISTANT_RECORD_PANELS,
  ASSISTANT_VIEW_PANELS,
  type AssistantConsoleMethod,
  isAssistantConsoleMethod,
} from '@agent-mesh/contracts/assistant-commands'
import { ensure, MeshError, object } from '@agent-mesh/kernel/errors'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}
const BODY_LIMIT = 262144
/** 小于这个字节数的结果不压缩。 */
const GZIP_MIN_BYTES = 1024
const compress = promisify(gzip)
const OFFLINE = { error: 'Mesh daemon is not connected' }

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) {
    ensure(allowed.includes(key), `Unexpected field ${key} in ${label}`)
  }
}

function isCursor(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0 && value.length <= 128) || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

const isId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 128
const oneOf = (list: readonly string[], value: unknown) => list.includes(value as string)

function parseAnswers(answers: unknown): Record<string, unknown> {
  ensure(object(answers), 'answers must be an object')
  const entries = Object.entries(answers as Record<string, unknown>)
  ensure(entries.length >= 1 && entries.length <= 16, 'answers must have 1 to 16 entries')
  const cleaned: Record<string, unknown> = {}
  for (const [questionId, value] of entries) {
    ensure(questionId.length > 0 && questionId.length <= 128, 'Invalid questionId')
    if (typeof value === 'string') {
      ensure(value.length <= 16384, 'Answer text exceeds limit')
      cleaned[questionId] = value
    } else if (Array.isArray(value)) {
      ensure(value.length <= 32 && value.every((item) => typeof item === 'string' && item.length <= 512), 'Invalid multi-select answer')
      cleaned[questionId] = [...value]
    } else if (object(value)) {
      assertAllowedKeys(value, ['approve', 'reason'], 'approval answer')
      const { approve, reason } = value
      ensure(typeof approve === 'boolean', 'approve must be boolean')
      ensure(reason === undefined || (typeof reason === 'string' && reason.length <= 4096), 'Invalid reason')
      cleaned[questionId] = { approve, ...(reason !== undefined ? { reason } : {}) }
    } else {
      throw new MeshError(-32602, 'Invalid answer value')
    }
  }
  return cleaned
}

/** 编辑类命令只有文本字段，取值由守护校验，这里只限类型和长度。 */
const textFields = (method: AssistantConsoleMethod) => (args: Record<string, unknown>) => {
  ensure(
    Object.values(args).every((value) => typeof value === 'string' && value.length <= 4096),
    `Invalid ${method}`,
  )
  return { ...args }
}

/** 各命令的取值检查，返回要转发的参数。能传哪些参数由契约表决定，走到这里时已经核对过。 */
const ARGUMENT_CHECKS: Record<AssistantConsoleMethod, (args: Record<string, unknown>) => Record<string, unknown>> = {
  'assistant.view': (args) => {
    const { before, since, page, outcome, level, panel, id } = args
    ensure(before === undefined || isCursor(before), 'Invalid before cursor')
    ensure(since === undefined || isCursor(since), 'Invalid since cursor')
    ensure(page === undefined || (typeof page === 'number' && Number.isSafeInteger(page) && page >= 1 && page <= 10000), 'Invalid page')
    ensure(outcome === undefined || oneOf(ASSISTANT_OUTCOMES, outcome), 'Invalid outcome')
    ensure(level === undefined || (panel === 'logs' && oneOf(ASSISTANT_LOG_LEVELS, level)), 'Invalid level')
    ensure(panel === undefined || oneOf(ASSISTANT_VIEW_PANELS, panel), 'Invalid panel')
    ensure(id === undefined || oneOf(ASSISTANT_RECORD_PANELS, panel), 'id is only allowed with panel inbox or process')
    ensure(id !== undefined || panel !== 'process', 'id is required with panel process')
    ensure(id === undefined || isId(id), 'Invalid id')
    return { ...args }
  },
  'assistant.turn': ({ text, attachments }) => {
    const attached = Array.isArray(attachments) && attachments.length > 0
    ensure(
      attachments === undefined ||
        (Array.isArray(attachments) && attachments.length <= 6 && attachments.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)),
      'Invalid attachments',
    )
    ensure(typeof text === 'string' && (attached || text.trim().length > 0) && text.length <= 32768, 'text is required')
    return { text, ...(attached ? { attachments } : {}) }
  },
  'assistant.turn.stop': ({ turnId }) => {
    ensure(isId(turnId), 'turnId is required')
    return { turnId }
  },
  // 分块内容由守护校验；块大小受请求体上限约束。
  'assistant.upload': (args) => args,
  'assistant.file': ({ turnId, fileId, offset }) => {
    ensure(isId(turnId) && isId(fileId), 'turnId and fileId are required')
    ensure(offset === undefined || (Number.isSafeInteger(offset) && Number(offset) >= 0), 'Invalid offset')
    return { turnId, fileId, ...(offset === undefined ? {} : { offset }) }
  },
  'assistant.work.stop': ({ workId }) => {
    ensure(isId(workId), 'workId is required')
    return { workId }
  },
  'assistant.memo': textFields('assistant.memo'),
  'assistant.schedule': textFields('assistant.schedule'),
  'assistant.settings': ({ changes, restore }) => {
    if (restore !== undefined) {
      ensure(changes === undefined && typeof restore === 'string' && restore.length <= 64, 'Invalid restore')
      return { restore }
    }
    ensure(object(changes) && Object.keys(changes).length <= 16, 'changes must be an object')
    return { changes }
  },
  'assistant.answer': ({ actionId, answers }) => {
    ensure(isId(actionId), 'actionId is required')
    return { actionId, answers: parseAnswers(answers) }
  },
}

/** 校验并裁剪浏览器发来的助理命令：只放行契约表里开放给控制台的命令及其登记过的参数。 */
export function parseAssistantCommand(body: Record<string, unknown>): { method: AssistantConsoleMethod; args: Record<string, unknown> } {
  assertAllowedKeys(body, ['method', 'args'], 'assistant request')
  const { method, args = {} } = body
  if (!isAssistantConsoleMethod(method)) throw new MeshError(-32602, 'Unknown assistant method')
  if (!object(args)) throw new MeshError(-32602, 'args must be an object')
  assertAllowedKeys(args, ASSISTANT_COMMANDS[method].args, method)
  return { method, args: ARGUMENT_CHECKS[method](args) }
}

/** 校验独立控制台的助理命令并转发，保留 MeshError.code。 */
export async function handleAssistantHttp(
  req: IncomingMessage,
  res: ServerResponse,
  getForwarder: () => ((method: AssistantConsoleMethod, args: Record<string, unknown>) => Promise<unknown>) | undefined,
): Promise<void> {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    req.resume()
    return consoleJson(res, 415, { error: 'Content-Type must be application/json' })
  }
  try {
    const body = await queryBody(req)
    const { method, args } = parseAssistantCommand(body)
    const forward = getForwarder()
    if (!forward) return consoleJson(res, 400, OFFLINE)
    try {
      return await consoleResult(req, res, await forward(method, args))
    } catch (error) {
      if ((error as MeshError | null)?.reason === 'CONNECTION_LOST') return consoleJson(res, 503, OFFLINE)
      throw error
    }
  } catch (error) {
    if (error instanceof MeshError) return consoleJson(res, 400, { error: String(error.message), code: error.code })
    consoleError(res, error)
  }
}

interface FilePiece {
  name: string
  type: string
  size: number
  data: string
}
/** 直接在页面里打开也不会执行脚本的类型。 */
const INLINE = /^(image\/(png|jpeg|gif|webp|bmp)|audio\/|application\/pdf|text\/plain)/

/** 解析单段 Range；没有或看不懂时给整个文件，超出范围返回空。 */
function rangeOf(header: string | undefined, size: number): { start: number; end: number; partial: boolean } | undefined {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? []
  if (!from && !to) return { start: 0, end: size - 1, partial: false }
  const start = from ? Number(from) : Math.max(0, size - Number(to))
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1
  return start <= end && start < size ? { start, end, partial: true } : undefined
}

/** 附件和页面数据共用一条到守护的连接，一次最多取 4 段，免得一屏大图把它堵住。 */
const PIECES = 4
let reading = 0
const waiting: (() => void)[] = []
async function takeTurn<T>(work: () => Promise<T>): Promise<T> {
  if (reading < PIECES) reading++
  else await new Promise<void>((next) => waiting.push(next))
  try {
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else reading--
  }
}

/**
 * 会话附件：`?turn=轮次编号&file=附件编号`，向守护一段一段取，边取边发。支持 Range，手机播放语音要用。
 * 只有浏览器里打开也安全的类型直接显示，其余一律下载。
 */
export async function serveAssistantFile(
  req: IncomingMessage,
  res: ServerResponse,
  forward: ((method: AssistantConsoleMethod, args: Record<string, unknown>) => Promise<unknown>) | undefined,
): Promise<void> {
  if (!forward) return consoleJson(res, 503, OFFLINE)
  const query = new URL(req.url!, 'http://localhost').searchParams
  const { method, args } = parseAssistantCommand({ method: 'assistant.file', args: { turnId: query.get('turn'), fileId: query.get('file') } })
  const read = async (offset: number) => (await takeTurn(() => forward(method, { ...args, offset }))) as FilePiece
  let first: FilePiece
  try {
    first = await read(0)
  } catch (error) {
    if ((error as MeshError | null)?.reason === 'CONNECTION_LOST') return consoleJson(res, 503, OFFLINE)
    if (error instanceof MeshError && error.code === -32001) return consoleJson(res, 404, { error: error.message })
    throw error
  }
  const { name, type, size } = first
  const range = rangeOf(req.headers.range, size)
  if (!range) {
    res.writeHead(416, { 'content-range': `bytes */${size}`, 'cache-control': 'no-store' })
    return void res.end()
  }
  const { start, end, partial } = range
  res.writeHead(partial ? 206 : 200, {
    'content-type': type,
    'content-length': end - start + 1,
    'content-disposition': `${INLINE.test(type) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(Buffer.from(name).toString()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    'accept-ranges': 'bytes',
    ...(partial ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    'cache-control': 'private, max-age=2592000, immutable',
    'x-content-type-options': 'nosniff',
  })
  async function* body() {
    for (let at = start; at <= end; ) {
      const piece = Buffer.from((at === 0 ? first : await read(at)).data, 'base64').subarray(0, end - at + 1)
      ensure(piece.length > 0, '附件读到一半就没有了')
      at += piece.length
      yield piece
    }
  }
  // 响应头已经发出，中途出错只能断开，浏览器据此知道没收全；对方先断开也不算错。
  await pipeline(body(), res).catch(() => {})
}

export function consoleJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/**
 * 查询结果：响应头 x-result 是内容的指纹，页面下次带着它（x-known-result）来问。
 * 内容没变时只回 {unchanged: true}，变了才发全文。
 */
async function consoleResult(req: IncomingMessage, res: ServerResponse, value: unknown): Promise<void> {
  const body = Buffer.from(JSON.stringify(value ?? null))
  const tag = createHash('sha1').update(body).digest('base64url')
  if (req.headers['x-known-result'] === tag) return consoleJson(res, 200, { unchanged: true })
  const zipped = body.length >= GZIP_MIN_BYTES && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) ? await compress(body) : undefined
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-result': tag,
    ...(zipped ? { 'content-encoding': 'gzip' } : {}),
  })
  res.end(zipped ?? body)
}

export function consoleError(res: ServerResponse, error: unknown): void {
  const message = (error as { message?: unknown } | null)?.message ?? 'Request failed'
  consoleJson(res, error instanceof MeshError ? 400 : 500, { error: String(message) })
}

function queryBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        chunks.length = 0
        reject(new MeshError(-32600, 'Request body exceeds size limit'))
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      if (size > BODY_LIMIT) return
      let value: unknown
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        value = undefined
      }
      if (object(value)) resolveBody(value as Record<string, unknown>)
      else reject(new MeshError(-32600, 'Invalid JSON body'))
    })
    req.once('error', reject)
  })
}

export async function consoleQuery(
  req: IncomingMessage,
  res: ServerResponse,
  getQuery: () => ((args: Record<string, unknown>) => Promise<unknown>) | undefined,
): Promise<void> {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    req.resume()
    return consoleJson(res, 415, { error: 'Content-Type must be application/json' })
  }
  try {
    const args = await queryBody(req)
    const query = getQuery()
    if (!query) return consoleJson(res, 400, OFFLINE)
    try {
      return await consoleResult(req, res, await query(args))
    } catch (error) {
      if ((error as MeshError | null)?.reason === 'CONNECTION_LOST') return consoleJson(res, 503, OFFLINE)
      throw error
    }
  } catch (error) {
    consoleError(res, error)
  }
}

export async function serveConsoleFile(root: string, pathname: string, res: ServerResponse): Promise<void> {
  try {
    let name = 'index.html'
    if (pathname !== '/') {
      name = decodeURIComponent(pathname.slice(1))
    }
    if (
      !pathname.startsWith('/') ||
      isAbsolute(name) ||
      name.includes('\\') ||
      name.includes('\0') ||
      name.split('/').some((part) => part === '..' || part === '.')
    )
      return consoleJson(res, 404, { error: 'Not found' })
    const extension = extname(resolve(root, name))
    const mime = MIME[extension]
    if (!mime) return consoleJson(res, 404, { error: 'Not found' })
    const dir = await realpath(root)
    const file = await realpath(resolve(dir, name))
    const within = relative(dir, file)
    if (!within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return consoleJson(res, 404, { error: 'Not found' })
    const data = await readFile(file)
    const hashed = /^assets\/(?:.*\/)?[^/]+-[\w-]{8,}\.[\w.]+$/.test(name)
    res.writeHead(200, {
      'content-type': mime,
      'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    res.end(data)
  } catch {
    consoleJson(res, 404, { error: 'Not found' })
  }
}
