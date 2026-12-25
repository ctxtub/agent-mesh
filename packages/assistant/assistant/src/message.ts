/** 本人发来的一条消息：校验文字、渠道和附件。 */
import { isAbsolute } from 'node:path'
import type { ChannelFile, ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import { recordFile } from './io/files.ts'
import type { AssistantPorts } from './ports.ts'

const MAX_ATTACHMENTS = 6

function channelRef(raw: unknown, registered: (kind: string) => unknown): ChannelRef {
  if (!object(raw) || typeof raw.kind !== 'string' || !registered(raw.kind)) throw new MeshError(-32602, '无效的渠道')
  const ref = str(raw.ref, 'channel.ref')
  ensure(ref.trim() && (raw.messageId === undefined || typeof raw.messageId === 'string'), '无效的渠道引用')
  return { kind: raw.kind, ref, ...(typeof raw.messageId === 'string' ? { messageId: raw.messageId } : {}) }
}
const isFile = (raw: unknown): raw is ChannelFile =>
  object(raw) && ['image', 'file', 'audio'].includes(String(raw.kind)) && typeof raw.name === 'string' && typeof raw.path === 'string' && isAbsolute(raw.path)

export function parseMessage(input: unknown, p: Pick<AssistantPorts, 'declarations' | 'uploads'>) {
  const raw = object(input) ? input : { text: input }
  const ids = raw.attachments === undefined ? [] : raw.attachments
  if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || !ids.every((id) => typeof id === 'string')) throw new MeshError(-32602, '无效的附件')
  const text = ids.length && !raw.text ? '' : str(raw.text, 'text')
  const channel = raw.channel === undefined ? undefined : channelRef(raw.channel, (kind) => p.declarations?.find((d) => d.id === kind))
  ensure(text.trim() || ids.length, '消息不能为空')
  ensure(!ids.length || p.uploads, '附件不可用')
  const received: unknown = raw.files ?? []
  if (!Array.isArray(received) || !received.every(isFile)) throw new MeshError(-32602, '无效的附件')
  const files = ids.length ? p.uploads!.resolve(ids) : received.map((file) => recordFile(file))
  const sentAt = typeof raw.sentAt === 'number' && Number.isFinite(raw.sentAt) ? raw.sentAt : undefined
  return { text, channel, files, sentAt }
}
