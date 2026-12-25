/** L0 附件文件名：清理与按内容补图片扩展名，渠道附件与网页上传共用。 */
import { basename, extname } from 'node:path'

export function imageExtension(data: Buffer) {
  const head = data.toString('latin1', 0, 12)
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return '.webp'
  if (head.startsWith('\x89PNG')) return '.png'
  if (head.startsWith('\xff\xd8\xff')) return '.jpg'
  if (head.startsWith('GIF8')) return '.gif'
  if (head.startsWith('BM')) return '.bmp'
  return undefined
}

export function withSniffedExtension(name: string, data: Buffer) {
  return extname(name) ? name : name + (imageExtension(data) ?? '')
}

// 文件系统按字节限制文件名，给消息 ID、冲突序号和补上的图片扩展名留空间。
export function safeFileName(name: string, maxBytes = 150) {
  const base = basename(name)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\/:*?"<>|]/gu, '_')
    .replace(/^\.+/, '')
  let result = ''
  for (const ch of base) {
    if (Buffer.byteLength(result) + Buffer.byteLength(ch) > maxBytes) break
    result += ch
  }
  return result || 'file'
}
