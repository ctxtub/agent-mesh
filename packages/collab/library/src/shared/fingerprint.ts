import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, type Stats } from 'node:fs'
import { join } from 'node:path'

interface PackageShape {
  main: string
  manifest: string
  maxFiles: number
  safeRel(path: string): string
}
type Fingerprint = { hash: string; complete: boolean }
/** 目录 → 上次的文件属性和指纹；属性没变就不重读内容。 */
export type FingerprintCache = Map<string, { stamp: string; value: Fingerprint }>

/** 清单里的一个文件：上级都是真实目录、本身是普通文件才算数。 */
function regularFile(dir: string, file: string, safeRel: PackageShape['safeRel']): { path: string; stat: Stats } | undefined {
  try {
    const parts = safeRel(file).split('/')
    const basename = parts.pop()!
    let path = dir
    for (const part of parts) {
      path = join(path, part)
      if (!lstatSync(path).isDirectory()) return undefined
    }
    path = join(path, basename)
    const stat = lstatSync(path)
    return stat.isFile() ? { path, stat } : undefined
  } catch {
    return undefined
  }
}

/** 对清单所列文件算指纹，路径和字节数作为文件边界；complete 表示所列文件都在。 */
export function packageFingerprint(
  dir: string,
  files: unknown,
  { main, manifest, maxFiles, safeRel }: PackageShape,
  cache?: FingerprintCache,
): Fingerprint | null {
  if (!Array.isArray(files) || files.length > maxFiles || !files.includes(main)) return null
  if (files.some((file) => typeof file !== 'string' || file === manifest)) return null
  const found = files.map((file: string) => ({ file, at: regularFile(dir, file, safeRel) }))
  const stamp = JSON.stringify(found.map(({ file, at }) => [file, at?.stat.size, at?.stat.mtimeMs, at?.stat.ctimeMs, at?.stat.ino]))
  const known = cache?.get(dir)
  if (known?.stamp === stamp) return known.value
  const hash = createHash('sha256')
  let complete = true
  for (const { file, at } of found) {
    let data: Buffer | undefined
    try {
      if (at) data = readFileSync(at.path)
    } catch {}
    hash.update(file).update('\0')
    if (data === undefined) {
      complete = false
      hash.update('-1\0')
    } else {
      hash.update(String(data.length)).update('\0').update(data)
    }
  }
  const value = { hash: hash.digest('hex'), complete }
  cache?.set(dir, { stamp, value })
  return value
}

export function packageDrifted(fingerprint: ReturnType<typeof packageFingerprint>, installedHash: string | undefined): boolean {
  return installedHash !== undefined && (!fingerprint?.complete || fingerprint.hash !== installedHash)
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, ordered(child)]),
    )
  }
  return value
}

export function entryFingerprint(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(ordered(value)))
    .digest('hex')
}
