/** 后台刷新调度：时钟可替换，失败仅诊断；close 取消所有待执行工作。 */
type Timer = ReturnType<typeof setTimeout>
export interface RefreshClock {
  now(): number
  set(fn: () => void, ms: number): Timer
  clear(timer: Timer): void
}
/** 不阻止进程退出的系统时钟。 */
export const systemClock: RefreshClock = {
  now: Date.now,
  set: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return timer
  },
  clear: clearTimeout,
}
export class ChannelRefresh {
  private timers = new Map<string, Timer>()
  private last = new Map<string, number>()
  private retries = new Map<string, number>()
  private generations = new Map<string, number>()
  private flights = new Map<string, Promise<void>>()
  private closed = false
  constructor(
    private diagnose: (error: unknown) => void,
    private time: RefreshClock = systemClock,
  ) {}
  private later(key: string, ms: number, fn: () => void) {
    if (this.closed || this.timers.has(key)) return
    this.timers.set(
      key,
      this.time.set(() => {
        this.timers.delete(key)
        if (!this.closed) fn()
      }, ms),
    )
  }
  /** 单 agent 模型同步单飞；初次失败后每 60 秒重试，最多三次。同步成功后撤销待重试。 */
  models(id: string, sync: () => Promise<unknown>): Promise<void> {
    if (this.closed) return Promise.resolve()
    const key = `models:${id}`
    const flight = this.flights.get(key)
    if (flight) return flight
    const generation = this.generations.get(key) ?? 0
    const run = Promise.resolve()
      .then(sync)
      .then(
        () => {
          this.generations.set(key, generation + 1)
          const timer = this.timers.get(key)
          if (timer) this.time.clear(timer)
          this.timers.delete(key)
          this.retries.delete(key)
        },
        (error) => {
          if ((this.generations.get(key) ?? 0) !== generation) return
          const attempts = this.retries.get(key) ?? 0
          // 宿主未就绪是启动期常态，与周期同步一样静默重试；
          // 三次重试仍失败才记一条诊断，避免每次启动都写诊断。
          if (attempts < 3)
            this.later(key, 60000, () => {
              this.retries.set(key, attempts + 1)
              void this.models(id, sync)
            })
          else this.diagnose(error)
        },
      )
      .finally(() => this.flights.delete(key))
    this.flights.set(key, run)
    return run
  }
  trigger(key: string, action: () => Promise<unknown>, delay = 0) {
    if (this.closed) return
    const wait = Math.max(delay, (this.last.get(key) ?? -Infinity) + 60000 - this.time.now())
    this.later(key, wait, () => {
      this.last.set(key, this.time.now())
      void Promise.resolve().then(action).catch(this.diagnose)
    })
  }
  close() {
    this.closed = true
    for (const timer of this.timers.values()) this.time.clear(timer)
    this.timers.clear()
  }
}
