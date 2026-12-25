/** 委派记录对外的样子：结果归类，以及给工具和列表用的精简快照。 */
import { S } from '@agent-mesh/kernel/a2a'
import { object } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

export function delegationDisposition(record: Loose) {
  if (record.task?.metadata?.executionObservation === 'uncertain') return 'uncertain'
  switch (record.phase) {
    case 'uncertain':
      return 'uncertain'
    case 'error':
      return 'failed'
    case 'input-paused':
      return 'input-required'
    case 'auth-paused':
      return 'auth-required'
    case 'settled':
      if (record.task?.status?.state === S.COMPLETED || record.message) return 'completed'
      return record.task?.status?.state === S.CANCELED ? 'canceled' : 'failed'
    default:
      return 'pending'
  }
}

/** 对端和宿主消费的线上格式，字段与顺序不能改。 */
export function delegationEnvelope(r: Loose) {
  const lastActivityAt = r.lastActivityAt ?? r.created ?? null
  return {
    schemaVersion: 'mesh.command/2',
    disposition: delegationDisposition(r),
    delegationRef: `delegation:${r.id}`,
    taskRef: r.remoteTaskId ? `task:${r.id}` : null,
    source: r.source ?? null,
    target: r.target,
    conversation: r.conversation,
    task: r.task ?? null,
    message: r.message ?? null,
    delivery: { mode: r.deliveryMode, status: r.phase },
    progress: {
      lastActivityAt,
      lastActivityKind: r.lastActivityKind ?? null,
      silentForMs: typeof lastActivityAt === 'number' ? Date.now() - lastActivityAt : null,
    },
    ...(r.error ? { error: r.error } : {}),
    ...(r.reason ? { reason: r.reason, data: r.data } : {}),
    ...(r.schedulerDecision ? { schedulerDecision: r.schedulerDecision } : {}),
    ...(r.cancelError ? { cancelError: r.cancelError } : {}),
  }
}

function partsText(parts: unknown) {
  return Array.isArray(parts)
    ? parts
        .filter((part: Loose) => typeof part?.text === 'string')
        .map((part: Loose) => part.text)
        .join('\n')
    : ''
}

function messageText(message: unknown) {
  if (typeof message === 'string') return message
  if (!object(message)) return ''
  if (Array.isArray(message.parts)) return partsText(message.parts)
  return typeof message.text === 'string' ? message.text : ''
}

function summarizeText(text: string, max: number, ellipsis = '') {
  const truncated = text.length > max
  return { text: truncated ? text.slice(0, max) + ellipsis : text, truncated }
}

/**
 * 构造精简任务快照：移除 history 与 artifacts，status.message 纯文本化并截断到 2000 字符，
 * 仅保留 metadata 的 failureCode、approval、hostError 与 failureJudgement；最终回复以 task.reply（{text, truncated}，截 20000 字符）
 * 给出（取 artifacts[name=reply]，缺失时取最后一条 ROLE_AGENT history）。顶层 message 与其它元数据完整保留。
 */
export function compactEnvelope(env: Loose, { statusMessageMax = 2000, replyMax = 20000, ellipsis = '…' } = {}): Loose {
  if (!env || typeof env !== 'object') return env
  if (!env.task || typeof env.task !== 'object') return env
  const orig = env.task
  const status: Loose = {}
  if (orig.status && typeof orig.status === 'object') {
    if (orig.status.state !== undefined) status.state = orig.status.state
    if (orig.status.timestamp !== undefined) status.timestamp = orig.status.timestamp
    if (orig.status.message !== undefined && orig.status.message !== null) {
      status.message = summarizeText(messageText(orig.status.message), statusMessageMax, ellipsis)
    }
  }
  const compactTask: Loose = {
    id: orig.id,
    contextId: orig.contextId,
    status,
  }
  // 最终回复：优先 artifacts[name=reply]，缺失时取最后一条 ROLE_AGENT history。
  let replyText = Array.isArray(orig.artifacts) ? partsText(orig.artifacts.find((a: Loose) => a?.name === 'reply')?.parts) : ''
  if (!replyText && Array.isArray(orig.history)) {
    const last = [...orig.history].reverse().find((m: Loose) => m?.role === 'ROLE_AGENT')
    replyText = partsText(last?.parts)
  }
  if (!replyText && Array.isArray(orig.artifacts)) {
    const unnamed = orig.artifacts.filter((a: Loose) => !a?.name)
    if (unnamed.length === 1) {
      replyText = partsText(unnamed[0]?.parts)
    }
  }
  if (replyText) {
    compactTask.reply = summarizeText(replyText, replyMax, ellipsis)
  }
  if (orig.metadata && typeof orig.metadata === 'object') {
    const meta: Loose = {}
    if (orig.metadata.failureCode !== undefined) meta.failureCode = orig.metadata.failureCode
    if (orig.metadata.approval !== undefined) meta.approval = orig.metadata.approval
    if (orig.metadata.hostError !== undefined) meta.hostError = orig.metadata.hostError
    if (orig.metadata.failureJudgement !== undefined) meta.failureJudgement = orig.metadata.failureJudgement
    if (Object.keys(meta).length > 0) compactTask.metadata = meta
  }
  return {
    ...env,
    task: compactTask,
  }
}

/** 列表里的一条：正文进一步截短，元数据保留。 */
export function listEnvelope(env: Loose): Loose {
  const max = 500
  const item = { ...compactEnvelope(env, { statusMessageMax: max, replyMax: max, ellipsis: '' }) }
  if (env.message != null) {
    const text = typeof env.message.text === 'string' ? env.message.text : messageText(env.message)
    item.message = summarizeText(text, max)
  }
  if (!item.task) return item
  if (env.task.metadata !== undefined) item.task.metadata = env.task.metadata
  if (!item.task.reply && typeof env.task.reply?.text === 'string') {
    const reply = summarizeText(env.task.reply.text, max)
    item.task.reply = { ...reply, truncated: reply.truncated || env.task.reply.truncated === true }
  }
  return item
}
