import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import { checkDesign } from './check-design.mjs'
import { installedDepsMatch } from './deploy.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
// 各包根目录下的 lib/ 是本地构建产物；apps/web/dist 是入库的 Vite 产物，仍计入文档死链检查。
function walk(dir) {
  const built = existsSync(join(dir, 'package.json')) ? 'lib' : undefined
  return readdirSync(dir)
    .filter((x) => !['.git', 'node_modules', built].includes(x))
    .flatMap((x) => {
      const p = join(dir, x)
      return statSync(p).isDirectory() ? walk(p) : [p]
    })
}
const files = walk(root)
/** 标题在 GitHub 上的锚点：去掉标点，空格换成连字符。 */
const anchorOf = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replaceAll(' ', '-')
const anchorsIn = (path) => {
  const text = readFileSync(path, 'utf8').replace(/^```[\s\S]*?^```/gm, '')
  return [...text.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => anchorOf(heading))
}
for (const path of files) {
  const rel = relative(root, path)
  if (path.endsWith('.json')) JSON.parse(readFileSync(path, 'utf8'))
  if (path.endsWith('.md'))
    for (const [, link] of readFileSync(path, 'utf8').matchAll(/\]\(([^)]+)\)/g)) {
      const [target, anchor] = link.split('#')
      if (/^[a-z]+:/i.test(link)) continue
      const file = target ? resolve(dirname(path), target) : path
      assert.ok(existsSync(file), `Broken relative link: ${rel} -> ${target}`)
      if (anchor && file.endsWith('.md')) assert.ok(anchorsIn(file).includes(decodeURIComponent(anchor)), `Broken anchor: ${rel} -> ${link}`)
    }
}
// 注释里点名的源文件也要存在；带许可声明的行指向上游项目，不查。
const names = files.map((path) => relative(root, path))
const MENTION = /(?<![\w@$*{<.-])((?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?|css|py|sh))\b/g
for (const [index, file] of names.entries()) {
  if (!/^(?:packages|apps|scripts|bin|tests|examples)\/.*\.(?:[cm]?[jt]sx?|css)$/.test(file) || /\/dist\/|\/fixtures\/real\//.test(file)) continue
  for (const line of readFileSync(files[index], 'utf8').split('\n')) {
    const comment = /(?:^|\s)(?:\/\/|\/?\*+)\s(.*)$/.exec(line)?.[1]
    if (!comment || /\bfrom '|MIT License/.test(comment)) continue
    for (const [, name] of comment.matchAll(MENTION))
      assert.ok(/^(?:Node|Next)\.js$/.test(name) || names.some((x) => x === name || x.endsWith(`/${name}`)), `Comment names a missing file: ${file} -> ${name}`)
  }
}
const quickTests = readFileSync(join(root, 'tests/quick.list'), 'utf8').trim().split(/\r?\n/)
assert.equal(new Set(quickTests).size, quickTests.length, 'Duplicate quick test')
for (const test of quickTests) {
  assert.match(test, /^tests\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.test\.mjs$/, `Invalid quick test path: ${test}`)
  assert.ok(files.includes(join(root, test)), `Missing quick test: ${test}`)
}
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
assert.equal(PRODUCT_VERSION, version, 'Runtime and package versions must match')
assert.equal(lock.version, version, 'Lockfile version must match')
assert.equal(lock.packages[''].version, version, 'Lockfile root package version must match')
// 升版本号时容易连带改到恰好同号的第三方包，部署时就装不上依赖。
const installed = join(root, 'node_modules/.package-lock.json')
assert.ok(
  installedDepsMatch(JSON.stringify(lock), existsSync(installed) ? readFileSync(installed, 'utf8') : ''),
  'Third-party packages in package-lock.json must match node_modules; fix the lockfile or run npm ci',
)
assert.ok(statSync(join(root, 'bin/agent-mesh.mjs')).mode & 0o111, 'Agent Mesh CLI must be executable')
// The shipped agent-mesh skill tracks the product: every release reviews it and carries the same version.
const skillVersion = /^---\n[\s\S]*?^version:\s*(\S+)\s*$/m.exec(readFileSync(join(root, 'skills/agent-mesh/SKILL.md'), 'utf8'))?.[1]
assert.equal(skillVersion, PRODUCT_VERSION, 'skills/agent-mesh/SKILL.md version must equal PRODUCT_VERSION; review the skill for this release and bump it')
// tools.json 必须由 contracts/commands 生成。
execFileSync(process.execPath, [join(root, 'scripts/gen-tools.ts'), '--check'], { stdio: 'pipe' })
// Real recordings must remain sanitized; real fixture hosts declare their origin.
execFileSync(process.execPath, [join(root, 'scripts/inspect/capture-real.mjs'), '--check'], { stdio: 'pipe' })
for (const path of files.filter((path) => relative(root, path).startsWith('tests/fixtures/real/') && /\.(mjs|py|sh)$/.test(path))) {
  assert.match(
    readFileSync(path, 'utf8').split('\n').slice(0, 5).join('\n'),
    /provenance: (real .+|synthetic.+)/,
    `Missing fixture provenance: ${relative(root, path)}`,
  )
}
// 控制台照着设计规范写。
const WEB = 'apps/web/src/'
const web = files.filter((path) => relative(root, path).startsWith(WEB) && /\.(?:jsx?|css)$/.test(path))
const design = checkDesign({
  sources: Object.fromEntries(web.map((path) => [relative(join(root, WEB), path), readFileSync(path, 'utf8')])),
  spec: readFileSync(join(root, 'docs/02-核心设计/控制台设计规范.md'), 'utf8'),
  exists: (path) => existsSync(join(root, path)),
})
if (design.length) {
  console.error(`控制台不符合 docs/02-核心设计/控制台设计规范.md：\n${design.map((line) => `  ${line}`).join('\n')}`)
  process.exit(1)
}
// Biome 的退出码不覆盖信息级诊断。用报告计数判断，失败时用默认报告器展示原文。
const biome = join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome')
const biomeArgs = [biome, 'check']
const biomeReport = spawnSync(process.execPath, [...biomeArgs, '--reporter=json', '--max-diagnostics=1'], { cwd: root, encoding: 'utf8' })
if (biomeReport.error) throw biomeReport.error
if (biomeReport.status !== 0 || JSON.parse(biomeReport.stdout).diagnostics.length > 0) {
  const result = spawnSync(process.execPath, [...biomeArgs, '--max-diagnostics=none'], { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  process.exit(1)
}
// modules 统计 .mjs/.ts；.mjs 的语法错误由 npm test 实际 import 时暴露，.ts 的语法与类型检查由 tsc 承担。
console.log(JSON.stringify({ ok: true, files: files.length, modules: files.filter((p) => /\.(mjs|ts)$/.test(p)).length }))
