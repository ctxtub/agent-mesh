/**
 * 通知收件箱。同一 deliveryId 再次写入时，来源、标题、正文和紧急程度都相同就返回原条目，否则报冲突。
 * 助理先推的渠道也记在回执里，它或个人对话没送达时另记 pushError。
 */
import { isAbsolute } from 'node:path'
import type { NoticeChannels } from '@agent-mesh/contracts/commands'
import { digest, uid } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { clipError, INBOX, PUSH_ERROR_MAX } from './deliver.ts'
import type { Escalation } from './escalation.ts'

type Loose = Record<string, any>

export const NOTICES_BUCKET = 'automation-notices'
export const AUTOMATION_DISABLED_MESSAGE = 'Automation is not enabled on this node'
export const NOTICE_TITLE_MAX = 60
export const NOTICE_TEXT_MAX = 100_000
const NOTICE_FILES_MAX = 10

/** 随通知发出的文件：1 到 10 个绝对路径。 */
export const isNoticeFiles = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= NOTICE_FILES_MAX && value.every((path) => typeof path === 'string' && isAbsolute(path))

export type NoticeStatus = 'unread' | 'acked'

export interface Notice {
  id: string
  deliveryId: string
  source: string
  title: string
  urgency: 'normal' | 'urgent'
  text: string
  format: 'plain' | 'markdown'
  /** 随正文发到群里的文件，主节点上的绝对路径。 */
  files?: string[]
  jobId?: string
  runId?: string
  status: NoticeStatus
  channels: NoticeChannels
  /** 直推失败的原因（脱敏，≤200 字），只在有渠道记为 failed 时出现。 */
  pushError?: string
  /** 紧急通知送到个人对话的进度。 */
  escalation?: Escalation
  created: string
  updatedAt: string
}

/** 助理先推某个聊天渠道的结果：送达只记该渠道；失败时记原因并改发个人对话。 */
export type DirectPush = { channel: string } & ({ state: 'delivered' } | { state: 'failed'; error: string })

export const noticeId = (deliveryId: string): string => digest(['notice', deliveryId])

/** 标题截断到 60 字（按字符计）。 */
export function clipTitle(title: string): string {
  const chars = [...title.trim()]
  return chars.length > NOTICE_TITLE_MAX ? chars.slice(0, NOTICE_TITLE_MAX).join('') : chars.join('')
}

export interface NoticeInput {
  deliveryId: string
  source: string
  title: string
  urgency: 'normal' | 'urgent'
  text: string
  format: 'plain' | 'markdown'
  /** 随正文发到群里的文件，主节点上的绝对路径。 */
  files?: string[]
  jobId?: string
  runId?: string
  channels?: Notice['channels']
  /** 直推失败的原因（脱敏，≤200 字）；只在有渠道记为 failed 时允许。 */
  pushError?: string
}

const SUMMARY_KEYS = [
  'id',
  'deliveryId',
  'source',
  'title',
  'urgency',
  'format',
  'jobId',
  'runId',
  'status',
  'channels',
  'pushError',
  'created',
  'updatedAt',
] as const
const SUBMIT_KEYS = new Set(['source', 'title', 'text', 'urgency', 'format', 'files', 'deliveryId'])

export class Notices {
  readonly #store: Pick<Store, 'get' | 'put' | 'all' | 'withField'>
  readonly #now: () => number
  readonly #mark: (notice: Notice) => Notice

  /** mark 在写入新通知之前补上提级标记。 */
  constructor(store: Pick<Store, 'get' | 'put' | 'all' | 'withField'>, now: () => number = Date.now, mark: (notice: Notice) => Notice = (n) => n) {
    this.#store = store
    this.#now = now
    this.#mark = mark
  }

  get(id: string): Notice | undefined {
    return this.#store.get(NOTICES_BUCKET, id) as Notice | undefined
  }

  /** 全部通知含正文，不排序；urgent 只取紧急的，不解析其余记录。 */
  records({ urgent = false } = {}): Notice[] {
    return (urgent ? this.#store.withField(NOTICES_BUCKET, 'urgency', 'urgent') : this.#store.all(NOTICES_BUCKET)) as Notice[]
  }

  /** 写入一条通知；同 deliveryId 内容相同返回原条目，不同抛 -32602 delivery-id conflict。 */
  post(input: NoticeInput): Notice {
    const deliveryId = str(input.deliveryId, 'deliveryId', 512)
    const source = str(input.source, 'source', 200)
    const title = clipTitle(str(input.title, 'title', 10_000)) || '（无标题）'
    ensure(input.urgency === 'normal' || input.urgency === 'urgent', 'urgency must be normal or urgent')
    ensure(input.format === 'plain' || input.format === 'markdown', 'format must be plain or markdown')
    ensure(typeof input.text === 'string' && input.text.length <= NOTICE_TEXT_MAX, `text must be a string of at most ${NOTICE_TEXT_MAX}`)
    ensure(input.files === undefined || isNoticeFiles(input.files), `files must be 1..${NOTICE_FILES_MAX} absolute paths`)
    if (input.pushError !== undefined) {
      ensure(Object.values(input.channels ?? {}).includes('failed'), 'pushError is only allowed when a channel failed')
      ensure(
        typeof input.pushError === 'string' && input.pushError.length > 0 && [...input.pushError].length <= PUSH_ERROR_MAX,
        `pushError must be a string of 1..${PUSH_ERROR_MAX} characters`,
      )
    }
    const id = noticeId(deliveryId)
    const existing = this.get(id)
    if (existing) {
      const sameFiles = JSON.stringify(existing.files) === JSON.stringify(input.files)
      if (existing.source === source && existing.title === title && existing.text === input.text && existing.urgency === input.urgency && sameFiles)
        return existing
      throw new MeshError(-32602, 'delivery-id conflict')
    }
    const at = new Date(this.#now()).toISOString()
    const notice = this.#mark({
      id,
      deliveryId,
      source,
      title,
      urgency: input.urgency,
      text: input.text,
      format: input.format,
      ...(input.files ? { files: input.files } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      status: 'unread',
      channels: input.channels ?? {},
      ...(input.pushError !== undefined ? { pushError: input.pushError } : {}),
      created: at,
      updatedAt: at,
    })
    this.#store.put(NOTICES_BUCKET, id, notice)
    return notice
  }

  /** 按 notice.post 的参数写入，channels 是已校验的渠道；返回 id、deliveryId、created 与各渠道的初始回执。 */
  submit(params: Loose = {}, channels: readonly string[] = [INBOX]): { id: string; deliveryId: string; created: boolean; channels: Notice['channels'] } {
    ensure(object(params), 'Command arguments must be an object')
    for (const key of Object.keys(params)) ensure(SUBMIT_KEYS.has(key), `Unknown argument ${key}`)
    const source = str(params.source, 'source', 200)
    const title = str(params.title, 'title', 200)
    const text = str(params.text, 'text', NOTICE_TEXT_MAX)
    const urgency = params.urgency === undefined ? 'normal' : params.urgency
    const format = params.format === undefined ? 'plain' : params.format
    const deliveryId = params.deliveryId === undefined ? `post:${uid()}` : str(params.deliveryId, 'deliveryId', 512)
    ensure(urgency === 'normal' || urgency === 'urgent', 'urgency must be normal or urgent')
    ensure(format === 'plain' || format === 'markdown', 'format must be plain or markdown')
    const initial: NoticeChannels = {
      ...Object.fromEntries(channels.map((id) => [id, 'unknown'])),
      [INBOX]: channels.includes(INBOX) ? 'delivered' : 'not_requested',
    }
    const existed = this.get(noticeId(deliveryId)) !== undefined
    const notice = this.post({ deliveryId, source, title, text, urgency, format, files: params.files, channels: initial })
    return { id: notice.id, deliveryId: notice.deliveryId, created: !existed, channels: notice.channels }
  }

  /** 回写投递结果。先后两处都推送失败时，两个原因都留下。 */
  setChannels(id: string, channels: Notice['channels'], pushError?: string): Notice | undefined {
    const n = this.get(id)
    if (!n) return undefined
    const half = (text: string) => [...text].slice(0, PUSH_ERROR_MAX / 2 - 1).join('')
    const reason = n.pushError && pushError ? `${half(n.pushError)}；${half(pushError)}` : (pushError ?? n.pushError)
    const next = {
      ...n,
      channels: { ...n.channels, ...channels },
      ...(reason ? { pushError: reason } : {}),
      updatedAt: new Date(this.#now()).toISOString(),
    }
    this.#store.put(NOTICES_BUCKET, id, next)
    return next
  }

  /** 更新提级进度；channels 是兜底在个人对话里的发送结果，error 是没送达的原因。 */
  progress(id: string, escalation: Escalation, channels?: NoticeChannels, error?: string) {
    const n = this.get(id)
    if (!n) return
    const { pushError, ...rest } = n
    const reason = channels ? error && (clipError(error, PUSH_ERROR_MAX) || '发送失败') : pushError
    this.#store.put(NOTICES_BUCKET, id, {
      ...rest,
      escalation,
      channels: { ...n.channels, ...channels },
      ...(reason ? { pushError: reason } : {}),
      updatedAt: new Date(this.#now()).toISOString(),
    })
  }

  /** 标题级列表：新到旧；before 为上一页返回的 nextBefore 游标。 */
  list(params: Loose = {}): Loose {
    const status = params.status === undefined ? undefined : str(params.status, 'status', 16)
    ensure(status === undefined || ['unread', 'acked'].includes(status), 'status must be unread or acked')
    const source = params.source === undefined ? undefined : str(params.source, 'source', 200)
    const since = params.since === undefined ? undefined : Date.parse(str(params.since, 'since', 64))
    ensure(since === undefined || Number.isFinite(since), 'since must be an ISO time')
    const limit = integer(params.limit, 20, 1, 100)
    const before = params.before === undefined ? undefined : str(params.before, 'before', 200)
    const key = (n: Notice) => `${n.created}|${n.id}`
    const all = this.records()
      .filter(
        (n) =>
          (status === undefined || n.status === status) &&
          (source === undefined || n.source === source) &&
          (since === undefined || Date.parse(n.created) >= since) &&
          (before === undefined || key(n) < before),
      )
      .sort((a, b) => (key(a) < key(b) ? 1 : -1))
    const page = all.slice(0, limit)
    const items = page.map((n) => Object.fromEntries(SUMMARY_KEYS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]])))
    return { items, ...(all.length > limit ? { nextBefore: key(page.at(-1) as Notice) } : {}) }
  }

  /** 读取一条：operator 带正文，宿主身份不带 text；读取不改状态。 */
  read(id: unknown, options: { operator: boolean }): Loose {
    const n = this.get(str(id, 'id', 128))
    if (!n) throw new MeshError(-32001, 'Notice not found')
    if (options.operator) return n
    const { text: _text, files: _files, ...rest } = n
    return rest
  }

  /** 确认：幂等。 */
  ack(id: unknown): Notice {
    const n = this.get(str(id, 'id', 128))
    if (!n) throw new MeshError(-32001, 'Notice not found')
    if (n.status === 'acked') return n
    const next: Notice = { ...n, status: 'acked', updatedAt: new Date(this.#now()).toISOString() }
    this.#store.put(NOTICES_BUCKET, n.id, next)
    return next
  }
}
