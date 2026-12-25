/** 飞书附件：收到的文件怎么命名、限多大，发出的文件走哪个接口。 */
import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { chmod, mkdir, open } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve, sep } from 'node:path'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { ensure } from '@agent-mesh/kernel/errors'

const MB = 1024 * 1024
/** 收发共用。上传文件接口的上限也是 30 MB：https://open.feishu.cn/document/server-docs/im-v1/file/create */
export const MAX_MEDIA_BYTES = 30 * MB
/** https://open.feishu.cn/document/server-docs/im-v1/image/create */
const MAX_IMAGE_BYTES = 10 * MB

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
}

function sanitizeMessageIdForFile(messageId: string): string {
  return messageId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'msg'
}

export function sanitizeFileName(raw: string | undefined, fallback: string): string {
  const base = (raw ?? '').split(/[/\\]/).pop() ?? ''
  let cleaned = base
    .replace(/[\p{Cc}<>:"/\\|?*]/gu, '_')
    .replace(/^\.+/, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  if (cleaned.length > 120) {
    const dot = cleaned.lastIndexOf('.')
    if (dot > 0 && cleaned.length - dot <= 16) {
      const ext = cleaned.slice(dot)
      cleaned = cleaned.slice(0, 120 - ext.length) + ext
    } else {
      cleaned = cleaned.slice(0, 120)
    }
  }
  return cleaned
}

export function sanitizeDisplayName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/\p{Cc}/gu, ' ').trim()
  return cleaned || fallback
}

export function filenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (star) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      return star[1].trim()
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  return plain ? plain[1].trim() : undefined
}

export function imageFileName(contentDisposition: string | null, contentType: string | null): string {
  const fromHeader = filenameFromContentDisposition(contentDisposition)
  if (fromHeader) return sanitizeFileName(fromHeader, 'image.bin')
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase()
  const ext = IMAGE_EXT_BY_MIME[mime] ?? '.bin'
  return `image${ext}`
}

function beijingDate(ms: number): string {
  const date = new Date(ms + 8 * 3_600_000)
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 存到 `<mediaDir>/<北京日期>/<消息编号>-<文件名>`，返回路径。 */
export async function saveMedia(mediaDir: string, now: number, messageId: string, name: string, data: Buffer): Promise<string> {
  const mediaRoot = resolve(mediaDir)
  const dayDir = resolve(mediaRoot, beijingDate(now))
  const path = resolve(dayDir, `${sanitizeMessageIdForFile(messageId)}-${name}`)
  ensure(path.startsWith(dayDir + sep), '飞书附件路径非法')
  await mkdir(mediaRoot, { recursive: true, mode: 0o700 })
  await chmod(mediaRoot, 0o700)
  await mkdir(dayDir, { recursive: true, mode: 0o700 })
  await chmod(dayDir, 0o700)
  await atomicWrite(path, data, { mode: 0o600 })
  return path
}

export async function readResponseWithLimit(response: Response, maxBytes: number): Promise<{ tooLarge: true } | { tooLarge: false; data: Buffer }> {
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      return { tooLarge: true }
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            return { tooLarge: true }
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    return { tooLarge: false, data: Buffer.concat(chunks) }
  }

  const ab = await response.arrayBuffer()
  if (ab.byteLength > maxBytes) return { tooLarge: true }
  return { tooLarge: false, data: Buffer.from(ab) }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
/** 视频和 Opus 也用 stream：用各自的类型上传后只能发成视频或语音消息，不能发成文件。 */
const FILE_TYPES: Record<string, string> = { '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt' }

export interface OutboundFile {
  name: string
  data: Buffer
  /** 上传文件接口的 file_type。 */
  fileType: string
  /** 能发成图片消息。 */
  image: boolean
}

/** 读取要发出的文件；多读一个字节，读的途中变大也不会超限。 */
export async function readOutbound(path: string): Promise<OutboundFile> {
  ensure(isAbsolute(path), '文件路径须为绝对路径')
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === 'ENOENT' ? '文件不存在' : `文件打不开（${error.code}）`)
  })
  try {
    const stat = await handle.stat()
    ensure(stat.isFile(), '只能发送普通文件')
    ensure(stat.size > 0, '文件是空的，飞书不收')
    ensure(stat.size <= MAX_MEDIA_BYTES, '文件超过 30 MB 上限')
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length)
      if (!bytesRead) break
      length += bytesRead
    }
    ensure(length === stat.size, '文件正在变化，请稍后再发')
    const ext = extname(path).toLowerCase()
    return {
      name: basename(path),
      data: buffer.subarray(0, length),
      fileType: FILE_TYPES[ext] ?? 'stream',
      image: IMAGE_EXTS.has(ext) && length <= MAX_IMAGE_BYTES,
    }
  } finally {
    await handle.close()
  }
}
