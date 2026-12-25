// 模型开口先来约 0.4 秒声音，隔最多约 0.6 秒才接上
const HOLD_MS = 300

/** 每轮开头的声音压住一小会儿再放，免得刚开口就断。 */
export function createOpening({
  play,
  setTimeout,
  clearTimeout,
}: {
  play: (data: string) => void
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
}) {
  /** 压着的声音，null 表示直接放。 */
  let held: string[] | null = null
  let timer: NodeJS.Timeout | null = null

  /** 不再压着；被打断或通话结束时直接丢掉。 */
  function release({ drop = false } = {}) {
    if (timer !== null) clearTimeout(timer)
    timer = null
    const ready = held ?? []
    held = null
    if (!drop) for (const data of ready) play(data)
  }

  return {
    begin() {
      held = []
      timer = setTimeout(release, HOLD_MS)
    },
    push(data: string) {
      if (held) held.push(data)
      else play(data)
    },
    release,
  }
}
