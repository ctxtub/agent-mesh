// 额度按天算，用完的密钥隔这么久再当首选试
const SPENT_MS = 60 * 60_000
const QUOTA_ERROR = /quota|exhausted/i

/** 多把密钥轮着用：记住哪些刚用完额度，下一通把它们排到最后。 */
export function createKeyRing(now: () => number) {
  const spentUntil = new Map<string, number>()
  const isSpent = (key: string) => (spentUntil.get(key) ?? 0) > now()
  return {
    order: (keys: string[]) => [...keys.filter((key) => !isSpent(key)), ...keys.filter(isSpent)],
    /** 断开原因是额度用完时记下这把密钥，返回是不是。 */
    checkQuota(key: string, reason: string) {
      const quota = QUOTA_ERROR.test(reason)
      if (quota) spentUntil.set(key, now() + SPENT_MS)
      return quota
    },
  }
}
