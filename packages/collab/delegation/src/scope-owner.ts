/** 委派与回执的归属：只有发起它的作用域能读写，operator 可以读取全部。 */
export function ownsRecord(scope: Record<string, any>, record: { scope?: unknown }): boolean {
  return Boolean(scope.operator) || record.scope === scope.id
}
