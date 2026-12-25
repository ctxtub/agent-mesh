// 峰值超过这个值才算有声音；iOS 锁屏后麦克风会送全零
const LOUD_PEAK = 64
// 峰值超过这个值当作有人在说话，只用来量回复快慢
const SPEECH_PEAK = 1500

/** base64 的 16 位小端 PCM 的峰值（绝对值）。 */
function pcmPeak(b64: string) {
  const buf = Buffer.from(b64, 'base64')
  let peak = 0
  for (let i = 0; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)))
  return peak
}

/** 一通电话的快慢和收音统计，结束时写进日志。 */
export function createPace(now: () => number) {
  const stats = { upFrames: 0, upLoud: 0, interrupted: 0 }
  let dialedAt = 0
  let dialMs: number | null = null
  let spokeAt = 0
  const replies: number[] = []

  return {
    dialed() {
      dialedAt = now()
    },
    sinceDial: () => now() - dialedAt,
    heard(b64: string) {
      stats.upFrames++
      const peak = pcmPeak(b64)
      if (peak > LOUD_PEAK) stats.upLoud++
      if (peak > SPEECH_PEAK) spokeAt = now()
    },
    /** 接下来的回答不是用户说话引出来的，不计入。 */
    prompted() {
      spokeAt = 0
    },
    /** 模型这一轮第一次出声。 */
    replied() {
      dialMs ??= now() - dialedAt
      if (spokeAt) replies.push(now() - spokeAt)
      spokeAt = 0
    },
    interrupted() {
      stats.interrupted++
    },
    /** dialMs 从拨号到第一次出声；replyMs、replyMaxMs 是用户说完到模型出声的中位数和最长。 */
    report() {
      const sorted = replies.toSorted((a, b) => a - b)
      return { ...stats, dialMs, replyMs: sorted[sorted.length >> 1] ?? null, replyMaxMs: sorted.at(-1) ?? null }
    },
  }
}
