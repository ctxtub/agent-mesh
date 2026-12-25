// tsc 不会删除已搬走或已删除源文件的旧产物。按 src → lib 的对应关系清掉多余文件。
import { existsSync, globSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const keep = new Set([join(root, 'apps/cli/lib/build-info.json')])
let pruned = 0
for (const manifest of globSync(['packages/*/*/package.json', 'apps/*/package.json'], { cwd: root })) {
  const dir = join(root, dirname(manifest))
  const lib = join(dir, 'lib')
  if (!existsSync(lib)) continue
  const src = join(dir, existsSync(join(dir, 'server')) ? 'server' : 'src')
  for (const file of globSync('**/*.ts', { cwd: src })) {
    const name = file.slice(0, -3)
    for (const out of [`${name}.js`, `${name}.js.map`, join('types', `${name}.d.ts`)]) keep.add(join(lib, out))
  }
  for (const entry of readdirSync(lib, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (entry.isDirectory() || entry.name === '.tsbuildinfo' || keep.has(path)) continue
    rmSync(path)
    pruned++
    for (let up = dirname(path); relative(lib, up) && !relative(lib, up).startsWith(`..${sep}`) && !readdirSync(up).length; up = dirname(up)) rmdirSync(up)
  }
}
console.log(JSON.stringify({ ok: true, pruned }))
