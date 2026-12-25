// 助理前端请求层：统一经 POST /api/assistant 转发 assistant.* 命令。
import { pollJson, postJson, RequestError } from '../../lib/request.js'
import { UPLOAD_CHUNK_BYTES } from './assistant-chat-model.js'

// 入口 404 或守护返回 -32004（节点未启用助理）时视为助理不可用。
export function isAssistantUnavailable(error) {
  return Boolean(error && (error.status === 404 || error.code === -32004))
}

const send = (post, method, args, fetchImpl) => post('/api/assistant', { method, args }, { headers: { 'x-agent-mesh-console': 'assistant' }, fetchImpl })

export const assistantRequest = (method, args = {}, fetchImpl = fetch) => send(postJson, method, args, fetchImpl)

/** 视图和面板会反复查询，内容没变时不重传，返回的是上一次的同一个对象。 */
export const fetchAssistantView = (args = {}, fetchImpl = fetch) => send(pollJson, 'assistant.view', args, fetchImpl)

export const fetchAssistantPanel = (panel, args = {}, fetchImpl = fetch) => {
  const payload = { panel }
  if (args?.page !== undefined) payload.page = args.page
  if (args?.id !== undefined) payload.id = args.id
  if (args?.level !== undefined) payload.level = args.level
  return fetchAssistantView(payload, fetchImpl)
}

export const sendAssistantTurn = (text, attachments = [], fetchImpl = fetch) =>
  assistantRequest('assistant.turn', { text, ...(attachments.length ? { attachments } : {}) }, fetchImpl)

export const stopAssistantTurn = (turnId, fetchImpl = fetch) => assistantRequest('assistant.turn.stop', { turnId }, fetchImpl)

function toBase64(bytes) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

// 按块顺序上传一个附件，完成时返回 {id, name, size, image}。signal 中止后不再发送后续分块。
export async function uploadAssistantFile(file, { onProgress, signal, chunkSize = UPLOAD_CHUNK_BYTES, fetchImpl = fetch } = {}) {
  let uploadId
  for (let offset = 0; offset < file.size; ) {
    signal?.throwIfAborted()
    const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer())
    signal?.throwIfAborted()
    const result = await assistantRequest(
      'assistant.upload',
      { ...(uploadId ? { uploadId } : { name: file.name, size: file.size }), offset, data: toBase64(bytes) },
      fetchImpl,
    )
    uploadId = result.id
    offset += bytes.length
    onProgress?.(offset / file.size)
    if (offset >= file.size) return result
  }
  throw new RequestError('文件是空的')
}

export const submitAssistantAnswer = (actionId, answers, fetchImpl = fetch) => assistantRequest('assistant.answer', { actionId, answers }, fetchImpl)

export const stopAssistantWork = (workId, fetchImpl = fetch) => assistantRequest('assistant.work.stop', { workId }, fetchImpl)

// 编辑：待办与便签、定时、设置各一条命令，取值由守护校验。
export const saveAssistantMemo = (args, fetchImpl = fetch) => assistantRequest('assistant.memo', args, fetchImpl)
export const editAssistantSchedule = (args, fetchImpl = fetch) => assistantRequest('assistant.schedule', args, fetchImpl)
export const changeAssistantSettings = (changes, fetchImpl = fetch) => assistantRequest('assistant.settings', { changes }, fetchImpl)
export const restoreAssistantSettings = (id, fetchImpl = fetch) => assistantRequest('assistant.settings', { restore: id }, fetchImpl)
