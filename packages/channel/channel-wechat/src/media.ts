import { constants } from 'node:fs'
import { type FileHandle, open, unlink } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { privateDir } from '@agent-mesh/infra/private-dir'
import { safeFileName, withSniffedExtension } from '@agent-mesh/kernel/file-name'
import { type extractWeixinFiles, WEIXIN_MAX_DOWNLOAD_BYTES, WeixinApiError } from './api.ts'

type Attachment = ReturnType<typeof extractWeixinFiles>[number]
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const beijing = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })

export { safeFileName, withSniffedExtension }

function checkSize(size: number) {
  if (size > WEIXIN_MAX_DOWNLOAD_BYTES) throw new WeixinApiError('media-too-large', '微信附件超过 30 MB 上限。')
}

export async function saveAttachment(item: Attachment, mediaDir: string, now: number, id: string, signal: AbortSignal) {
  checkSize(item.size ?? 0)
  const data = await item.load({ signal })
  signal.throwIfAborted()
  checkSize(data.length)
  const dir = resolve(mediaDir, beijing.format(now))
  privateDir(mediaDir)
  privateDir(dir)
  const prefix = safeFileName(id, 80)
  const name = withSniffedExtension(safeFileName(item.name), data)
  // 同条消息可能携带多个同名附件。独占创建也防止覆盖已有文件或跟随符号链接。
  for (let n = 1; ; n++) {
    const path = join(dir, `${prefix}-${n === 1 ? '' : `${n}-`}${name}`)
    let handle: FileHandle
    try {
      handle = await open(path, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      await handle.writeFile(data, { signal })
      return { path, name }
    } catch (error) {
      await unlink(path).catch(() => {})
      throw error
    } finally {
      await handle.close()
    }
  }
}

export async function readAttachment(path: string, signal?: AbortSignal) {
  if (!isAbsolute(path)) throw new WeixinApiError('invalid-file-path', '微信发送文件需要绝对路径。')
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new WeixinApiError('invalid-file-path', '微信发送路径不是普通文件。')
    checkSize(stat.size)
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of handle.createReadStream({ signal, autoClose: false })) {
      total += chunk.length
      checkSize(total)
      chunks.push(chunk)
    }
    const file = { fileName: basename(path), bytes: Buffer.concat(chunks, total) }
    return { file, image: imageExtensions.has(extname(path).toLowerCase()) }
  } finally {
    await handle.close()
  }
}
