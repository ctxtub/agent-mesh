/** A2A 协议形状：任务状态、消息构造与校验、JSON-RPC 请求断言。零 I/O。 */
import { Buffer } from 'node:buffer'
import { uid } from './crypto.ts'
import { ensure, integer, object, str } from './errors.ts'

// A2A wire 版本号（major.minor），与产品版本号无关。
export const A2A_VERSION = '1.0'

/** 任务状态全集：短名到 wire 形态 TASK_STATE_* 的映射。 */
export const S: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    ['SUBMITTED', 'WORKING', 'INPUT_REQUIRED', 'AUTH_REQUIRED', 'COMPLETED', 'FAILED', 'CANCELED', 'REJECTED'].map((key) => [key, `TASK_STATE_${key}`]),
  ),
)

/** 终态：到达后任务状态不再变化。 */
export const terminal = (state: unknown): boolean => [S.COMPLETED, S.FAILED, S.CANCELED, S.REJECTED].includes(state as string)

/** 已停下：终态，或在等外部输入。 */
export const settled = (state: unknown): boolean => terminal(state) || [S.INPUT_REQUIRED, S.AUTH_REQUIRED].includes(state as string)

/** 任务列表的筛选项。 */
export const TASK_BUCKETS = ['needsMe', 'working', 'completed', 'failed'] as const
export type TaskBucket = (typeof TASK_BUCKETS)[number]

/**
 * 状态归到哪个筛选项。接受 TASK_STATE_*、小写短名和委派的 disposition；空值按进行中。
 * 已取消、结果未知和不认识的状态不属于任何筛选项，返回 null。
 */
export const stateBucket = (state: unknown): TaskBucket | null => {
  const s = state
    ? String(state)
        .toLowerCase()
        .replace(/^task_state_/, '')
        .replace(/_/g, '-')
    : 'working'
  if (s === 'input-required' || s === 'auth-required') return 'needsMe'
  if (s === 'working' || s === 'pending' || s === 'submitted') return 'working'
  if (s === 'completed') return 'completed'
  if (s === 'failed' || s === 'rejected') return 'failed'
  return null
}

/** 某个筛选项对应的全部任务状态，给 SQL 查询用。 */
export const bucketStates = (bucket: TaskBucket): string[] => Object.values(S).filter((state) => stateBucket(state) === bucket)

/** 不区分大小写子串匹配：needle 须已小写；fields 任一（非空）包含即命中。无副作用。 */
export const containsAny = (needle: string, fields: readonly unknown[]): boolean => fields.some((f) => f != null && String(f).toLowerCase().includes(needle))

type Part = { text?: unknown; [key: string]: unknown }
type WithParts = { parts?: Part[] } | null | undefined

/**
 * 构造一条 ROLE_AGENT 文本消息；contextId/taskId 缺省时对应字段不写入。
 * 副作用：调用 uid() 生成 messageId。失败方式：不抛错。
 */
export function message(text: string, contextId?: string, taskId?: string) {
  return {
    messageId: uid(),
    role: 'ROLE_AGENT',
    parts: [{ text }],
    ...(contextId ? { contextId } : {}),
    ...(taskId ? { taskId } : {}),
  }
}

/** 取 parts 中全部 text 段并以换行拼接；无 text 段返回空串。无副作用。 */
export const textOf = (value: WithParts): string =>
  (value?.parts ?? [])
    .filter((p): p is { text: string } => typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')

/** 任务说明：去掉助理的执行规则，只留交办的内容。给的文字被截断时，从任务历史的原文里取。 */
export function dispatchTaskSummary(text: string, history?: unknown): string {
  const marker = '[助手交办]'
  const at = text.indexOf(marker)
  if (at < 0) return text
  let source = text
  if (Array.isArray(history)) {
    const user = history.find((item) => item?.role === 'ROLE_USER' || item?.role === 'user')
    const original = Array.isArray(user?.parts) ? textOf(user) : user?.text
    if (typeof original === 'string' && original.startsWith(text)) source = original
  }
  return source.slice(at + marker.length).trim() || text
}

const TASK_SUMMARY_CHARS = 200

export const taskSummary = (text: string): string | null => text.slice(0, TASK_SUMMARY_CHARS) || null

/** 任务历史里第一条用户消息的前 200 字，助理派出的不含执行规则；没有时返回 null。 */
export const promptOf = (history: unknown): string | null => {
  if (!Array.isArray(history)) return null
  const u = history.find((h) => h && typeof h === 'object' && 'role' in h && (h.role === 'ROLE_USER' || h.role === 'user')) as
    | { role?: string; text?: unknown; parts?: Part[] }
    | undefined
  return userPrompt(u)
}

export const userPrompt = (message?: { parts?: Part[]; text?: unknown }): string | null => {
  if (!message) return null
  const text = Array.isArray(message.parts) ? textOf(message) : typeof message.text === 'string' ? message.text : ''
  return taskSummary(dispatchTaskSummary(text.trim()))
}

/** 任务回复文本：优先 artifacts 拼接，回落 status.message，再回落 task 自身。无副作用。 */
export const replyOf = (task: { artifacts?: WithParts[]; status?: { message?: WithParts }; parts?: Part[] } | null | undefined): string =>
  (task?.artifacts ?? []).map(textOf).filter(Boolean).join('\n') || textOf(task?.status?.message) || textOf(task)

const MESSAGE_BYTES_MAX = 256 * 1024

/**
 * 校验并规范化一条 A2A 消息：角色、1..64 个恰好一种内容形态的 part、字段上限与总大小上限。
 * 副作用：无（返回 structuredClone 副本，不改原值）。
 * 失败方式：任一形状违规 throw MeshError(-32602)。
 */
export function validateMessage(value: unknown): unknown {
  ensure(object(value), 'message is required')
  const msg = value as Record<string, unknown>
  str(msg.messageId, 'messageId', 256)
  ensure(['ROLE_USER', 'ROLE_AGENT'].includes(msg.role as string), 'Invalid message role')
  ensure(Array.isArray(msg.parts) && msg.parts.length > 0 && msg.parts.length <= 64, '1..64 parts required')
  for (const rawPart of msg.parts as unknown[]) {
    ensure(object(rawPart), 'Invalid part')
    const part = rawPart as Record<string, unknown>
    const kinds = ['text', 'raw', 'url', 'data'].filter((key) => part[key] !== undefined)
    ensure(kinds.length === 1, 'A Part must contain exactly one content member')
    if (kinds[0] === 'data') ensure(object(part.data), 'Part.data must be an object')
    else ensure(typeof part[kinds[0]] === 'string', 'Invalid part content')
    if (part.mediaType !== undefined) str(part.mediaType, 'mediaType', 256)
  }
  for (const key of ['taskId', 'contextId']) if (msg[key] !== undefined) str(msg[key], key, 256)
  if (msg.metadata !== undefined) ensure(object(msg.metadata), 'Invalid message metadata')
  ensure(Buffer.byteLength(JSON.stringify(value)) <= MESSAGE_BYTES_MAX, 'Message exceeds size limit')
  return structuredClone(value)
}

/**
 * 任务视图裁剪：history 保留末尾 historyLength 条（0 删除整段），artifacts=false 时剔除工件。
 * 副作用：无（先 structuredClone 再裁剪，不改原任务）。
 * 失败方式：historyLength 越界 throw MeshError(-32602, `integer must be 0..1000`)。
 */
export function taskView(task: unknown, historyLength?: number, artifacts = true): { history?: unknown[]; artifacts?: unknown } {
  const result = structuredClone(task) as { history?: unknown[]; artifacts?: unknown }
  const count = integer(historyLength, 100, 0, 1000)
  if (count === 0) delete result.history
  else result.history = (result.history ?? []).slice(-count)
  if (!artifacts) delete result.artifacts
  return result
}

/**
 * JSON-RPC 2.0 请求形状断言：jsonrpc 字段、字符串 method、string/int id、可选 object params。
 * 副作用：无。失败方式：形状违规 throw MeshError(-32600, 'Invalid JSON-RPC request')，
 *          params 非对象 throw MeshError(-32602, 'Invalid params')。
 */
export function assertRpc(request: unknown): Record<string, unknown> {
  ensure(
    object(request) && request.jsonrpc === '2.0' && typeof request.method === 'string' && (typeof request.id === 'string' || Number.isSafeInteger(request.id)),
    'Invalid JSON-RPC request',
    -32600,
  )
  const req = request as Record<string, unknown>
  ensure(req.params === undefined || object(req.params), 'Invalid params')
  return req
}

export interface ModelSelection {
  id: string
  provider?: string
  effort?: string
}

/**
 * 模型选择扩展载荷校验：id 必填，provider 与 effort 可选。
 * 副作用：无（返回新对象）。失败方式：形状违规 throw MeshError(-32602)；value 为 undefined 时返回 undefined。
 */
export function modelSelection(value: unknown): ModelSelection | undefined {
  if (value === undefined) return undefined
  ensure(object(value), 'model must be an object')
  const model = value as Record<string, unknown>
  ensure(
    Object.keys(model).every((k) => ['id', 'provider', 'effort'].includes(k)),
    'Unknown model field',
  )
  return {
    id: str(model.id, 'model.id', 256),
    ...(model.provider !== undefined ? { provider: str(model.provider, 'model.provider', 256) } : {}),
    ...(model.effort !== undefined ? { effort: str(model.effort, 'model.effort', 64) } : {}),
  }
}

export const MODEL_EXTENSION = 'urn:agent-mesh:model-selection:v1'
