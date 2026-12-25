import { appendFileSync, closeSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, copyFile, link, open, realpath } from 'node:fs/promises'
import { basename, extname, join, sep } from 'node:path'
import type { ChannelFile } from '@agent-mesh/contracts/assistant-channel'
import { privateDir } from '@agent-mesh/infra/private-dir'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import { imageExtension, safeFileName, withSniffedExtension } from '@agent-mesh/kernel/file-name'
import { givenName, type PublicFile, type TurnFile } from '../attachments.ts'

const beijingDay = (now: number) => new Date(now + 8 * 3600000).toISOString().slice(0, 10)
const mediaRoot = (stateDir: string) => join(stateDir, 'assistant', 'media')

/** 附件目录前缀（派单正文据此判断是否引用了主节点附件）与当天的回传目录。 */
export function assistantOutbox(stateDir: string, now: number) {
  privateDir(join(stateDir, 'assistant'))
  privateDir(mediaRoot(stateDir))
  return privateDir(join(privateDir(join(mediaRoot(stateDir), 'outbox')), beijingDay(now)))
}

export const UPLOAD_MAX_BYTES = 30 * 1024 * 1024
export const UPLOAD_CHUNK_BYTES = 256 * 1024
const UPLOAD_OPEN_MAX = 6
const UPLOAD_IDLE_MS = 600_000
/** 传完但一直没发出去的附件，编号保留一天；文件随媒体清理。 */
const UPLOAD_KEEP_MS = 86_400_000
interface Upload {
  id: string
  name: string
  size: number
  received: number
  at: number
  path: string
  image?: boolean
}

/** 网页附件的分块接收。编号只在内存，守护重启后要重新选择文件。 */
export class AssistantUploads {
  #items = new Map<string, Upload>()
  constructor(
    private stateDir: string,
    private now: () => number,
  ) {}
  #root() {
    privateDir(join(this.stateDir, 'assistant'))
    privateDir(mediaRoot(this.stateDir))
    return privateDir(join(mediaRoot(this.stateDir), 'web'))
  }
  #prune() {
    const now = this.now()
    for (const u of this.#items.values()) {
      if (now - u.at < (u.image === undefined ? UPLOAD_IDLE_MS : UPLOAD_KEEP_MS)) continue
      if (u.image === undefined) rmSync(u.path, { force: true })
      this.#items.delete(u.id)
    }
  }
  /** 上次进程没传完的分块不可能再续。 */
  reset() {
    rmSync(join(mediaRoot(this.stateDir), 'web', '.partial'), { recursive: true, force: true })
  }
  chunk(args: Record<string, unknown>) {
    this.#prune()
    const encoded = str(args.data, 'data', Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4)
    ensure(/^[A-Za-z0-9+/]+={0,2}$/.test(encoded), '无效的附件分块')
    const data = Buffer.from(encoded, 'base64')
    const offset = integer(args.offset as number | undefined, 0, 0, UPLOAD_MAX_BYTES)
    let u: Upload
    if (args.uploadId === undefined) {
      ensure(offset === 0, '无效的附件分块')
      const size = Number(args.size)
      ensure(Number.isSafeInteger(size) && size > 0, '附件是空的')
      ensure(size <= UPLOAD_MAX_BYTES, '附件超过 30 MB')
      ensure([...this.#items.values()].filter((v) => v.image === undefined).length < UPLOAD_OPEN_MAX, '同时上传的附件太多，请稍后再试')
      const id = uid()
      const path = join(privateDir(join(this.#root(), '.partial')), id)
      u = { id, name: safeFileName(str(args.name, 'name', 1024)), size, received: 0, at: this.now(), path }
      ensure(data.length <= size, '附件大小不符')
      writeFileSync(path, '', { mode: 0o600, flag: 'wx' })
      this.#items.set(id, u)
    } else {
      const found = typeof args.uploadId === 'string' ? this.#items.get(args.uploadId) : undefined
      if (!found) throw new MeshError(-32004, '附件已过期，请重新选择')
      u = found
      // 回执丢失后的重发：已收过的分块不再写入，返回当前进度。
      if (offset < u.received) return this.#state(u)
      ensure(offset === u.received && u.image === undefined, '附件分块顺序不对')
      ensure(u.received + data.length <= u.size, '附件大小不符')
    }
    appendFileSync(u.path, data)
    u.received += data.length
    u.at = this.now()
    if (u.received === u.size) this.#complete(u)
    return this.#state(u)
  }
  #complete(u: Upload) {
    const head = Buffer.alloc(12)
    const fd = openSync(u.path, 'r')
    try {
      readSync(fd, head, 0, 12, 0)
    } finally {
      closeSync(fd)
    }
    const name = withSniffedExtension(u.name, head)
    const path = join(privateDir(join(this.#root(), beijingDay(this.now()))), `${u.id.slice(0, 8)}-${name}`)
    renameSync(u.path, path)
    Object.assign(u, { name, path, image: imageExtension(head) !== undefined })
  }
  #state(u: Upload) {
    return u.image === undefined ? { id: u.id, received: u.received } : { id: u.id, received: u.received, name: u.name, size: u.size, image: u.image }
  }
  resolve(ids: readonly string[]): TurnFile[] {
    this.#prune()
    return ids.map((id) => {
      const u = this.#items.get(id)
      if (!u || u.image === undefined || !lstatSync(u.path, { throwIfNoEntry: false })?.isFile()) throw new MeshError(-32004, '附件已过期，请重新选择')
      return { id, kind: u.image ? 'image' : 'file', name: u.name, size: u.size, path: u.path }
    })
  }
}

/** 路径可能是从回复里认出来的，不合法的当作文件不在。 */
const stored = (path: string) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}
/** 给渠道送来的附件编号，并记下大小。 */
export const recordFile = (file: ChannelFile, id = uid()): TurnFile => ({ id, ...file, size: stored(file.path)?.size })
/** 附件目录里的文件已经清理掉了。 */
export const mediaExpired = (stateDir: string, path: string) => path.startsWith(mediaRoot(stateDir) + sep) && !stored(path)
/** 助理发出的文件留一份给网页看，从发出这天算保留期：附件目录里的只加一个链接，不多占磁盘，别处的复制。 */
export async function keepSent(stateDir: string, now: number, path: string): Promise<TurnFile> {
  privateDir(join(stateDir, 'assistant'))
  const root = privateDir(mediaRoot(stateDir))
  const source = await realpath(path)
  const inside = source.startsWith((await realpath(root)) + sep)
  const name = inside ? givenName(source) : basename(source)
  const id = uid()
  const kept = join(privateDir(join(privateDir(join(root, 'sent')), beijingDay(now))), `${id.slice(0, 8)}-${safeFileName(name)}`)
  if (inside) await link(source, kept)
  else {
    await copyFile(source, kept)
    await chmod(kept, 0o600)
  }
  const image = /\.(png|jpe?g|gif|webp|bmp)$/i.test(name)
  return recordFile({ kind: image ? 'image' : extname(name).toLowerCase() === '.ogg' ? 'audio' : 'file', name, path: kept }, id)
}
/** 给页面的附件清单：去掉路径，文件已经清理的标出来。 */
export const publicFiles = (files: readonly TurnFile[]): PublicFile[] =>
  files.map(({ path, ...file }) => {
    const stat = stored(path)
    return stat?.isFile() ? { ...file, size: stat.size } : { ...file, expired: true }
  })

/** 浏览器能直接显示的类型，其余一律当作下载。 */
const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
}
const EXPIRED = '附件已过期'
/** 读附件的一段，最多 512 KiB。只读附件目录里的普通文件。 */
export async function readFilePiece(stateDir: string, file: TurnFile, offset: number) {
  const path = await realpath(file.path).catch(() => undefined)
  if (!path) throw new MeshError(-32001, EXPIRED)
  ensure(path.startsWith((await realpath(mediaRoot(stateDir))) + sep), '不是会话附件', -32001)
  const handle = await open(path, 'r').catch(() => undefined)
  if (!handle) throw new MeshError(-32001, EXPIRED)
  try {
    const stat = await handle.stat()
    ensure(stat.isFile(), EXPIRED, -32001)
    ensure(offset <= stat.size, '无效的读取位置')
    const data = Buffer.alloc(Math.min(512 * 1024, stat.size - offset))
    const { bytesRead } = await handle.read(data, 0, data.length, offset)
    const head = Buffer.alloc(12)
    await handle.read(head, 0, 12, 0)
    const type = TYPES[imageExtension(head) ?? extname(path).toLowerCase()] ?? 'application/octet-stream'
    return { name: file.name, type, size: stat.size, data: data.toString('base64', 0, bytesRead) }
  } finally {
    await handle.close()
  }
}

export function sweepAssistantMedia(stateDir: string, now: number, limit: number) {
  const media = join(stateDir, 'assistant', 'media')
  const cutoff = new Date(now + 8 * 3600000 - 30 * 86400000).toISOString().slice(0, 10)
  let count = 0
  if (!lstatSync(join(stateDir, 'assistant'), { throwIfNoEntry: false })?.isDirectory()) return count
  if (!lstatSync(media, { throwIfNoEntry: false })?.isDirectory()) return count
  // 按磁盘上的目录清理，停用或已移除渠道的历史媒体照样到期；链接不是目录，跳过。
  for (const channel of readdirSync(media, { withFileTypes: true })) {
    if (!channel.isDirectory()) continue
    const dir = join(media, channel.name)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (count >= limit) return count
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name) || entry.name >= cutoff) continue
      const day = Date.parse(entry.name)
      if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== entry.name) continue
      rmSync(join(dir, entry.name), { recursive: true, force: true })
      count++
    }
  }
  return count
}
