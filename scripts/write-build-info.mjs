// 记下本次构建的提交号；没有 git 的源码包里两项为 null。
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
let commit = null
let dirty = null
try {
  commit = git('rev-parse', 'HEAD')
  dirty = git('status', '--porcelain', '--untracked-files=no') !== ''
} catch {
  commit = null
}
writeFileSync(`${root}apps/cli/lib/build-info.json`, `${JSON.stringify({ commit, dirty, builtAt: new Date().toISOString() })}\n`)
