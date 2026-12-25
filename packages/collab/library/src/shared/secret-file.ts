/** 知识库包的密钥文件权限与字面凭据校验。 */
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export const SECRET_FILE = '.env'

/** 包内文件落盘的唯一入口：文件名为 .env 时权限一律 0600（覆盖已有文件也是），其余文件行为不变。 */
export function writePackageFile(to: string, data: string | Uint8Array): void {
  const secret = basename(to) === SECRET_FILE
  if (secret) rmSync(to, { force: true }) // 先删再写：已存在的 644 文件不会带着旧权限被写入
  writeFileSync(to, data, secret ? { mode: 0o600 } : undefined)
  if (secret) chmodSync(to, 0o600) // 兜底（umask 不会加位，这里只为幂等明确）
}

/** 遍历目录树（不跟符号链接，深度上限由调用方指定），把权限不是 0600 的 .env 改成 0600；返回改了几个。不改内容、不写审计。目录不存在返回 0。 */
export function repairSecretFiles(dir: string, maxDepth: number): number {
  if (!existsSync(dir)) return 0
  let fixed = 0
  const walk = (rel: string, depth: number): void => {
    if (depth > maxDepth) return
    let entries: string[]
    try {
      entries = readdirSync(join(dir, rel))
    } catch {
      return
    }
    for (const entry of entries) {
      const child = rel ? join(rel, entry) : entry,
        path = join(dir, child)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(path)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(child, depth + 1)
        continue
      }
      if (!st.isFile() || entry !== SECRET_FILE || (st.mode & 0o777) === 0o600) continue
      try {
        chmodSync(path, 0o600)
        fixed++
      } catch {}
    }
  }
  walk('', 0)
  return fixed
}

const SECRET_NAME = /(?:token|secret|password|api[_-]?key|authorization)/i
const TOKEN_FORMAT =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/
const PLACEHOLDER = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g

export function hasLiteralToken(value: string, name?: string): boolean {
  const literal = value.replace(PLACEHOLDER, '').trim()
  if (name === undefined) return TOKEN_FORMAT.test(literal)
  return (
    TOKEN_FORMAT.test(literal) ||
    (SECRET_NAME.test(name) && /[A-Za-z0-9_-]{8,}/.test(literal)) ||
    /\bBearer\s+[A-Za-z0-9_.-]{8,}/i.test(literal) ||
    /(?:^|[?&\s-])(?:access[_-]?token|token|password|api[_-]?key|secret)=[^\s&]{8,}/i.test(literal)
  )
}
