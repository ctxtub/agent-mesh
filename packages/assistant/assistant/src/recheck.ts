/** 隔时复查：解析执行方写在结果里的复查行。续派由台账完成。 */
export interface Recheck {
  at: number
  text: string
}
export const RECHECK_MIN_MINUTES = 1
export const RECHECK_MAX_MINUTES = 7 * 24 * 60
/** 同一任务连续复查的上限，超过后按正常结果回报。 */
export const RECHECK_LIMIT = 20
const LINE = /^\s*复查\s*[：:]\s*(\d{1,6})\s*(?:分钟)?\s*[｜|]\s*(\S.*?)\s*$/

export function parseRecheck(raw: string, now: number): Recheck | undefined {
  const line = raw.split(/\r?\n/).findLast((v) => /^\s*复查\s*[：:]/.test(v))
  const match = line?.match(LINE)
  if (!match) return
  const minutes = Number(match[1])
  if (minutes < RECHECK_MIN_MINUTES || minutes > RECHECK_MAX_MINUTES) return
  return { at: now + minutes * 60_000, text: match[2].slice(0, 2000) }
}
