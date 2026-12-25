// 清理测试临时目录泄漏（tests/helpers.mjs 的 mesh-test-* 根目录与各测试自建
// 的 mesh-dsh-*/mesh-cancel-*/mesh-boundary-* 等）。删除范围严格限定三重条件：
// 位于 os.tmpdir() 下一层、名称以 mesh- 开头、是真实目录（lstat 非符号链接）
// 且 mtime 早于 10 分钟——10 分钟窗口保护仍在运行的测试，仓库目录、用户目录
// 与其他前缀一律不触碰。
import { lstatSync, readdirSync, rmSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = tmpdir(),
  cutoff = Date.now() - 10 * 60 * 1000
const free = () => {
  const s = statfsSync(root)
  return s.bavail * s.bsize
}
const gib = (n) => `${(n / 1073741824).toFixed(1)}GiB`
const before = free()
let removed = 0,
  skipped = 0
for (const name of readdirSync(root)) {
  if (!name.startsWith('mesh-')) continue
  const path = join(root, name)
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.mtimeMs >= cutoff) {
      skipped++
      continue
    }
    rmSync(path, { recursive: true, force: true })
    removed++
  } catch {
    skipped++
  }
}
console.log(`clean:tmp removed=${removed} skipped=${skipped} freeBefore=${gib(before)} freeAfter=${gib(free())}`)
