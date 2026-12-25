/** 轮次队列：一次只跑一条，本人的消息排在后台轮次前面。 */
import type { Blocker } from './turns.ts'

interface Job {
  fn: () => Promise<void>
  kind: Blocker
}

export class TurnQueue {
  readonly #foreground: Job[] = []
  readonly #background: Job[] = []
  #tail: Promise<void> = Promise.resolve()
  #pending = 0
  #running?: Blocker

  constructor(private readonly report: (error: unknown) => void) {}

  /** 有任务在跑或在排队。 */
  get busy() {
    return this.#pending > 0
  }
  /** 正在跑的任务种类。 */
  get running() {
    return this.#running
  }
  /** 任务开始后才知道实际来源时改记种类；没有任务在跑则不记。 */
  relabel(kind: Blocker) {
    if (this.#running) this.#running = kind
  }

  add(fn: () => Promise<void>, foreground = false, kind: Blocker = 'other') {
    ;(foreground ? this.#foreground : this.#background).push({ fn, kind })
    this.#pending++
    this.#tail = this.#tail
      .then(() => {
        const job = (this.#foreground.shift() ?? this.#background.shift())!
        this.#running = job.kind
        return job.fn()
      })
      .catch((e) => this.report(e))
      .finally(() => {
        this.#running = undefined
        this.#pending--
      })
  }

  async idle() {
    while (this.busy) await this.#tail
  }
}
