/** 发文件：先上传，再按返回的标识组成消息。助理和通知共用。 */
import { object } from '@agent-mesh/kernel/errors'
import type { FeishuApiResult, FeishuFailure } from './client.ts'
import { type OutboundFile, readOutbound } from './media.ts'

export const UPLOAD_TIMEOUT_MS = 60_000
type Upload = (path: string, form: FormData) => Promise<FeishuApiResult>

function upload(send: Upload, kind: 'image' | 'file', { name, data, fileType }: OutboundFile): Promise<FeishuApiResult> {
  const form = new FormData()
  if (kind === 'image') form.set('image_type', 'message')
  else {
    form.set('file_type', fileType)
    form.set('file_name', name)
  }
  form.set(kind, new Blob([new Uint8Array(data)]), name)
  return send(`/open-apis/im/v1/${kind}s`, form)
}

/** 上传一个文件，返回可以发送的消息。读不了文件时抛错。https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json */
export async function uploadFile(path: string, send: Upload): Promise<{ status: 'ok'; message: { msg_type: string; content: string } } | FeishuFailure> {
  const file = await readOutbound(path)
  let kind: 'image' | 'file' = file.image ? 'image' : 'file'
  let uploaded = await upload(send, kind, file)
  // 飞书不收这张图（分辨率超限等）时按文件发；结果不确定时不再传第二遍。
  if (kind === 'image' && uploaded.status === 'failed') {
    kind = 'file'
    uploaded = await upload(send, kind, file)
  }
  if (uploaded.status !== 'ok') return uploaded
  const { data } = uploaded.body
  const field = `${kind}_key`
  const key = object(data) ? data[field] : undefined
  if (typeof key !== 'string' || !key) throw new Error('飞书上传响应缺少文件标识')
  return { status: 'ok', message: { msg_type: kind, content: JSON.stringify({ [field]: key }) } }
}
