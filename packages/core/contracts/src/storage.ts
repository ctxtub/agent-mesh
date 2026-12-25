/** 持久化资产登记：每个资产只有一个登记方，写明归属、保留期与清理依据。路径相对 stateDir。 */
export type StorageKind = '表' | 'KV 桶' | '文件' | '目录'
export interface StorageEntry {
  name: string
  kind: StorageKind
  /** 自有、共享（主节点权威）、缓存或汇总（主节点的副本）。 */
  ownership: string
  owner: string
  retention: string
  basis: string
}
/** 模块声明用的行；owner 由登记方填入。 */
export type StorageRow = readonly [name: string, kind: StorageKind, ownership: string, retention: string, basis: string]

export const storageEntries = (owner: string, rows: readonly StorageRow[] = []): StorageEntry[] =>
  rows.map(([name, kind, ownership, retention, basis]) => ({ name, kind, ownership, owner, retention, basis }))

/** 合并各方登记；同名资产直接报错。 */
export function storageTable(...groups: readonly (readonly StorageEntry[])[]): StorageEntry[] {
  const all = groups.flat()
  const names = new Set<string>()
  for (const { name } of all) {
    if (names.has(name)) throw new Error(`Duplicate storage registration: ${name}`)
    names.add(name)
  }
  return all
}
