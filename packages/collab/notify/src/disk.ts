/** 磁盘余量检查：低于阈值时通知用户一次，恢复到安全余量后重新计。 */
import { statfs } from 'node:fs/promises'
import type { Store } from '@agent-mesh/store'

const GIB = 1024 ** 3
export const DISK_CHECK_MS = 600_000
export const DISK_LOW_BYTES = 5 * GIB
/** 比阈值高 1 GiB，避免余量在阈值附近来回时反复通知。 */
export const DISK_SAFE_BYTES = 6 * GIB
const LOW_KEY = 'notify.diskLowSince'

export const freeBytes = async (path: string): Promise<number> => {
  const { bavail, bsize } = await statfs(path)
  return bavail * bsize
}

export interface DiskWatchPorts {
  store: Store
  node: string
  free(): Promise<number>
  send(args: { title: string; text: string; urgency: 'urgent' }): Promise<unknown>
  now?: () => number
}

/** 发送成功后才记下，主节点暂时连不上时下一轮再发。 */
export async function checkDisk({ store, node, free, send, now = Date.now }: DiskWatchPorts): Promise<void> {
  const bytes = await free()
  const low = store.get('system', LOW_KEY) !== undefined
  if (low && bytes >= DISK_SAFE_BYTES) store.del('system', LOW_KEY)
  if (low || bytes >= DISK_LOW_BYTES) return
  await send({
    title: `${node} 磁盘空间不足`,
    text: `只剩 ${(bytes / GIB).toFixed(1)} GiB。写满后任务和记录都无法保存，请尽快清理。`,
    urgency: 'urgent',
  })
  store.put('system', LOW_KEY, now())
}
