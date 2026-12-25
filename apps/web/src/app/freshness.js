// 顶栏胶囊：只表达控制台能否从守护同步数据——「实时」或「离线」；刷新节拍与上次更新时间放在悬停/点击说明里
import { fmtClock } from '../lib/format.js'

export const livePill = (up) => (up ? '实时' : '离线')
export function liveTip({ up, intervalMs, refreshedAt }) {
  const last = refreshedAt ? ` · 上次更新 ${fmtClock(refreshedAt)}` : ''
  return up ? `每 ${intervalMs / 1000} 秒自动刷新${last}` : `离线 · 连不上守护，数据暂停更新${last}`
}

// 浏览器取数完成时间只用于「N 秒前」，不作为节点数据过期的依据。
export function nodeFreshness({ info, channels, failures = 0, resumedAt = 0, now = Date.now() }) {
  if (failures >= 2) return { tone: 'bad', reason: '连续拉取失败' }
  if (resumedAt && now - resumedAt < 5000) return { tone: 'ok', reason: '' }
  if (info?.stale || info?.result?.stale || channels?.stale || channels?.result?.stale || Object.values(channels?.result?.quotas ?? {}).some((q) => q?.stale))
    return { tone: 'warn', reason: '数据过期' }
  if (info && !info.ok) return { tone: 'warn', reason: info.error || '拉取失败，等待重试' }
  return { tone: 'ok', reason: '' }
}
