/** 观察段的公共形状：归属与副本声明、按字节预算分页。 */
type Loose = Record<string, any>

export type ObservationRoute = {
  /** owned 属于各节点；shared 只有主节点有；merged 由主节点的共享内容与各节点的安装情况合成。 */
  ownership: 'owned' | 'shared' | 'merged'
  singleMesh?: boolean
  /** 主节点如何保存其他节点的这一段：store 随存储变更同步，对象为定时快照。 */
  replica?:
    | 'store'
    | {
        intervalMs: number
        /** 取快照时带的参数。 */
        params?: Loose
        /** 合成时读共享内容带的参数，用来略过会被快照替换的部分。 */
        shared?: Loose
        merge?: (shared: unknown, snapshot: unknown) => unknown
      }
}

/** 列表型观察段的单页字节预算（1.5 MiB，给 readJSON 的 2 MiB 上限留出包络）。 */
export const OBSERVE_BYTE_BUDGET = 1.5 * 1024 * 1024

/** 按字节预算顺序截取，至少保留 1 条。 */
export function pageByBytes<T>(items: readonly T[], budget = OBSERVE_BYTE_BUDGET): { items: T[]; truncated: boolean } {
  const page: T[] = []
  let bytes = 0
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8')
    if (page.length > 0 && bytes + size > budget) break
    page.push(item)
    bytes += size
  }
  return { items: page, truncated: page.length < items.length }
}

export function budgetMark(returned: number, budget = OBSERVE_BYTE_BUDGET): { reason: 'byte-budget'; budgetBytes: number; returned: number } {
  return { reason: 'byte-budget', budgetBytes: budget, returned }
}

/** 保留最新记录，输出仍为旧→新；不修改输入。 */
export function pageByBytesFromEnd<T>(items: readonly T[], budget = OBSERVE_BYTE_BUDGET): { items: T[]; truncated: boolean } {
  const page = pageByBytes([...items].reverse(), budget)
  return { items: page.items.reverse(), truncated: page.truncated }
}
