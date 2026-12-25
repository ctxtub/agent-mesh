/**
 * doctor 检查：给其他节点的每条 shell.grants，在对应用户的 sshd principals 文件里都要有 `mesh:<from>` 一行。
 * 缺的逐条列出并附修复命令；文件读不到或没启用时报 unverifiable，不当作通过。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type Loose = Record<string, any>

/** sshd AuthorizedPrincipalsFile 约定目录。 */
const PRINCIPALS_DIR = '/etc/ssh/mesh-shell/principals'

const POSIX_QUOTED = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * 校验本节点 shell 段（热加载后的生效值）与本机 principals 文件一一对应。
 * 返回 JSON 可序列化报告：
 * - status 'ok'          全部 grants 的 mesh:<from> 行都在对应文件中；
 * - status 'inconsistent' 有缺失行，users[].missing/fix 逐条列出；
 * - status 'unverifiable' 无法校验（shell 未启用、文件不可读），reason 必带原因。
 */
export function checkShellPrincipals(
  shell: Loose | undefined,
  opts: { nodeId?: string; principalsDir?: string; readFile?: (file: string) => string | null } = {},
): Loose {
  const dir = opts.principalsDir ?? PRINCIPALS_DIR
  const read =
    opts.readFile ??
    ((file: string): string | null => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    })
  if (!shell || shell.enabled !== true)
    return { status: 'unverifiable', reason: 'shell is not enabled on this node; no local grants to verify', principalsDir: dir, users: [] }
  // 本节点的命令不经过 sshd，不用写进名单。
  const grants = (Array.isArray(shell.grants) ? shell.grants : []).filter(
    (g: Loose) => typeof g?.unixUser === 'string' && typeof g?.from === 'string' && !g.from.startsWith(`${opts.nodeId}/`),
  )
  const byUser = new Map<string, Loose[]>()
  for (const g of grants) {
    const list = byUser.get(g.unixUser) ?? []
    list.push(g)
    byUser.set(g.unixUser, list)
  }
  const users = [...byUser.entries()].map(([unixUser, list]) => {
    const file = join(dir, unixUser)
    const wanted = [
      ...new Set(
        list.map((g) => {
          const from = String(g.from)
          return from.endsWith('/*') ? `mesh:${from.slice(0, -2)}` : `mesh:${from}`
        }),
      ),
    ]
    if (!existsSync(file))
      return {
        unixUser,
        file,
        status: 'missing-file',
        missing: wanted,
        fix: [`printf '%s\\n' ${wanted.map(POSIX_QUOTED).join(' ')} | sudo tee ${file}`, `sudo chmod 644 ${file}`],
      }
    const text = read(file)
    if (text === null)
      return {
        unixUser,
        file,
        status: 'unverifiable',
        reason: 'principals file exists but cannot be read (check permissions; must be 644 for sshd)',
        expected: wanted,
      }
    const lines = new Set(
      text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#')),
    )
    const missing = wanted.filter((w) => !lines.has(w))
    const entry: Loose = { unixUser, file, status: missing.length ? 'missing-lines' : 'ok', missing }
    // principals 里残留的 mesh: 行（grants 已撤销）：sshd 仍会放行对应证书，列作参考项。
    const stale = [...lines].filter((l) => l.startsWith('mesh:') && !wanted.includes(l))
    if (stale.length) entry.stale = stale
    if (missing.length) entry.fix = missing.map((line) => `printf '%s\\n' ${POSIX_QUOTED(line)} | sudo tee -a ${file}`)
    return entry
  })
  const status = users.some((u) => u.status === 'unverifiable') ? 'unverifiable' : users.some((u) => u.missing.length) ? 'inconsistent' : 'ok'
  return { status, principalsDir: dir, users }
}
