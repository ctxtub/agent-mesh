/**
 * 会话附件：每个轮次带一份清单，收到的和助理发出的写法相同，见 docs/02-核心设计/助理设计.md 的「附件」。
 * 页面只拿到编号、类型、文件名和大小，按「轮次编号 + 附件编号」取内容，路径不出守护。
 */
import { basename } from 'node:path'
import { type ChannelFile, type ChannelRef, fileLine } from '@agent-mesh/contracts/assistant-channel'

export interface TurnFile extends ChannelFile {
  id: string
  /** 字节数；记录时文件已经不在的没有。 */
  size?: number
}
/** 页面看到的附件。expired 表示文件已经清理，只剩这条记录。 */
export type PublicFile = Omit<TurnFile, 'path'> & { expired?: true }
/** 早先的记录：网页附件只标是不是图片，渠道附件只写在正文里。 */
type OldFile = Omit<TurnFile, 'kind' | 'id'> & { id?: string; image: boolean }
interface Attached {
  input: string
  reply?: string
  channel?: ChannelRef
  files?: (TurnFile | OldFile)[]
  sent?: TurnFile[]
}

const LINE = /^\[(图片|文件)\] (?:(.*?) )?(\/.*\/assistant\/media\/.+)$/gm
const PATH = /\/[^\s`"'“”「」（）()，。；：、*|]*\/assistant\/media\/[^\s`"'“”「」（）()，。；：、*|]+/g
/** 附件目录里的文件名前面有消息编号或上传编号。 */
export const givenName = (path: string) => basename(path).replace(/^(?:om_[^-]+|[0-9a-f]{8})-/, '')
const isImage = (path: string) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(path)

/** 用户发来的附件。 */
export function turnFiles({ input, channel, files }: Attached): TurnFile[] {
  if (files)
    return files.map((file, i) => ('kind' in file ? file : { id: file.id ?? `in-${i}`, kind: file.image ? 'image' : 'file', name: file.name, path: file.path }))
  if (!channel) return []
  return [...input.matchAll(LINE)].map(([, label, name, path], i) => ({
    id: `in-${i}`,
    kind: label === '图片' ? 'image' : 'file',
    name: name ?? givenName(path),
    path,
  }))
}
/** 助理发给用户的附件。没有清单的轮次从回复里提到的附件路径认，认得出不等于文件还在。 */
export function sentFiles({ reply = '', sent }: Attached): TurnFile[] {
  if (sent) return sent
  return [...new Set(reply.match(PATH))].map((path, i) => ({ id: `out-${i}`, kind: isImage(path) ? 'image' : 'file', name: givenName(path), path }))
}

/** 交给模型的附件说明，正文里已经写着的不重复。语音只有转写的文字。 */
export const fileLines = (turn: Attached) =>
  turnFiles(turn)
    .filter((file) => file.kind !== 'audio' && !turn.input.includes(file.path))
    .map(fileLine)

/** 给页面看的正文：附件另外显示，不写路径。 */
export function shownInput(turn: Attached) {
  let text = turn.input
  for (const file of turnFiles(turn)) {
    const line = fileLine(file)
    for (const part of [`${line}\n`, `\n${line}`, line]) if (text.includes(part)) text = text.replace(part, () => '')
  }
  return text
}
/** 回复里提到的附件路径换成文件名，用户打不开服务器上的路径。 */
export const hidePaths = (text: string) => text.replace(PATH, givenName)
