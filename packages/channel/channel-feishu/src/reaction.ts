/**
 * 处理中的表情：收到本人消息就在那条消息上加一个「正在输入」，处理结束后去掉。
 *
 * 每条消息各管各的，加和删都在后台做，不影响收发消息。加之前先记进状态文件，
 * 重启或断线期间没去掉的，连上之后补删。
 */
import type { LogLevel } from '@agent-mesh/contracts/assistant-channel'
import { object } from '@agent-mesh/kernel/errors'
import type { FeishuApiResult, FeishuFailure } from './client.ts'

// 表情名见官方文档「表情文案说明」：https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce
const EMOJI = 'Typing'
/** 删除结果不确定或被限流时，隔多久再试。都试过仍不行，等下次连上再删。 */
const RETRY_MS = [2_000, 10_000, 60_000]
/** 关闭时最多等进行中的请求多久。 */
const CLOSE_WAIT_MS = 3_000
/** 触发限流；同一操作正在处理。 */
const TRY_AGAIN = new Set([99991400, 231015])
/** 消息已撤回或已不在，不用再删。 */
const GONE = new Set([230110, 231003])

/** 状态文件里的一项。没有 reactionId 表示不知道加上了没有。 */
export interface PendingReaction {
  messageId: string
  reactionId?: string
}
interface Mark extends PendingReaction {
  /** 还在处理，表情要留着。 */
  wanted: boolean
  /** 发出过添加请求。 */
  tried: boolean
  busy: boolean
}

export interface ReactionDeps {
  appId: string
  request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<FeishuApiResult>
  /** 把 pending() 写进状态文件。 */
  persist(): Promise<void>
  log(level: LogLevel, text: string): void
  setTimer: typeof globalThis.setTimeout
  clearTimer: typeof globalThis.clearTimeout
}

const again = ({ status, httpStatus, code }: FeishuFailure) => status === 'unknown' || httpStatus === 429 || (code !== undefined && TRY_AGAIN.has(code))

export class ProcessingReactions {
  readonly #d: ReactionDeps
  readonly #marks = new Map<string, Mark>()
  readonly #work = new Set<Promise<void>>()
  readonly #sleeping = new Set<() => void>()
  #closed = false

  constructor(deps: ReactionDeps) {
    this.#d = deps
  }

  /** 状态文件里记着的都是上次没去掉的。 */
  restore(saved: unknown): void {
    if (!Array.isArray(saved)) return
    for (const item of saved) {
      if (!object(item) || typeof item.messageId !== 'string' || !item.messageId) continue
      const reactionId = typeof item.reactionId === 'string' && item.reactionId ? item.reactionId : undefined
      this.#marks.set(item.messageId, { messageId: item.messageId, reactionId, wanted: false, tried: true, busy: false })
    }
  }
  pending(): PendingReaction[] {
    return [...this.#marks.values()].map(({ messageId, reactionId }) => ({ messageId, ...(reactionId ? { reactionId } : {}) }))
  }

  /** 开始处理这条消息。同一条重复送达时不重复加。 */
  begin(messageId: string): void {
    const mark = this.#marks.get(messageId) ?? { messageId, wanted: true, tried: false, busy: false }
    mark.wanted = true
    this.#marks.set(messageId, mark)
    this.#run(mark)
  }
  /** 这条消息处理完了，不论结果。 */
  end(messageId: string | undefined): void {
    const mark = messageId === undefined ? undefined : this.#marks.get(messageId)
    if (!mark) return
    mark.wanted = false
    this.#run(mark)
  }
  /** 连上之后补删没去掉的。 */
  sweep(): void {
    for (const mark of this.#marks.values()) if (!mark.wanted) this.#run(mark)
  }

  async close(): Promise<void> {
    this.#closed = true
    for (const wake of this.#sleeping) wake()
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    await Promise.race([
      Promise.allSettled([...this.#work]),
      new Promise<void>((resolve) => {
        timer = this.#d.setTimer(resolve, CLOSE_WAIT_MS)
      }),
    ])
    this.#d.clearTimer(timer)
  }

  #run(mark: Mark): void {
    if (mark.busy) return
    mark.busy = true
    const work = this.#settle(mark)
      .catch((error) => this.#d.log('warn', `处理中的表情出错：${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.#work.delete(work))
    this.#work.add(work)
  }

  /** 一条消息同时只有一个在跑：先加上，等处理完再去掉。加的请求没返回时，删要等它返回。 */
  async #settle(mark: Mark): Promise<void> {
    try {
      if (mark.wanted && !mark.tried) await this.#add(mark)
      for (let attempt = 0; !mark.wanted; attempt++) {
        if (!mark.tried || (await this.#remove(mark))) {
          this.#marks.delete(mark.messageId)
          await this.#d.persist()
          return
        }
        if (attempt === RETRY_MS.length) return
        await this.#sleep(RETRY_MS[attempt])
        if (this.#closed) return
      }
    } finally {
      // 和上面的判断在同一步里放开，这之后来的 end 才会重新起一个。
      mark.busy = false
    }
  }

  // https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
  async #add(mark: Mark): Promise<void> {
    await this.#d.persist()
    if (!mark.wanted || this.#closed) return
    mark.tried = true
    const result = await this.#d.request('POST', reactions(mark), { reaction_type: { emoji_type: EMOJI } })
    if (result.status === 'ok') {
      const id = object(result.body.data) ? result.body.data.reaction_id : undefined
      if (typeof id === 'string' && id) mark.reactionId = id
    } else {
      this.#d.log('warn', `处理中的表情没加上：${result.error}`)
      // 明确没加上，之后不用删。
      if (result.status === 'failed') mark.tried = false
    }
    if (mark.reactionId) await this.#d.persist()
  }

  /** 返回 true 表示已经没有了，或者再试也没用。 */
  async #remove(mark: Mark): Promise<boolean> {
    let result = mark.reactionId ? undefined : await this.#find(mark)
    // https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete
    if (mark.reactionId) result = await this.#d.request('DELETE', `${reactions(mark)}/${encodeURIComponent(mark.reactionId)}`)
    if (!result || result.status === 'ok') return true
    if (again(result)) return false
    if (!GONE.has(result.code ?? 0)) this.#d.log('warn', `处理中的表情没去掉：${result.error}`)
    return true
  }

  /** 不知道加上了没有时，查这条消息上本应用加的那一个。https://open.feishu.cn/document/server-docs/im-v1/message-reaction/list */
  async #find(mark: Mark): Promise<FeishuApiResult> {
    const result = await this.#d.request('GET', `${reactions(mark)}?reaction_type=${EMOJI}&page_size=50`)
    if (result.status === 'ok') {
      const items = object(result.body.data) && Array.isArray(result.body.data.items) ? result.body.data.items : []
      const own = items.find((item) => object(item) && object(item.operator) && item.operator.operator_id === this.#d.appId)
      if (typeof own?.reaction_id === 'string') mark.reactionId = own.reaction_id
    }
    return result
  }

  #sleep(ms: number): Promise<void> {
    if (this.#closed) return Promise.resolve()
    return new Promise((resolve) => {
      const wake = () => {
        this.#d.clearTimer(timer)
        this.#sleeping.delete(wake)
        resolve()
      }
      const timer = this.#d.setTimer(wake, ms)
      this.#sleeping.add(wake)
    })
  }
}

const reactions = ({ messageId }: PendingReaction) => `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`
