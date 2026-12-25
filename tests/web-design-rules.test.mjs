/** 设计规范的检查要真能拦住：在现有代码上各加一处不合规范的写法，都得报出来，而且只报这一处。 */
import assert from 'node:assert/strict'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkDesign } from '../scripts/check-design.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const WEB = join(ROOT, 'apps/web/src')
const sources = Object.fromEntries(globSync('**/*.{js,jsx,css}', { cwd: WEB }).map((file) => [file, readFileSync(join(WEB, file), 'utf8')]))
const spec = readFileSync(join(ROOT, 'docs/02-核心设计/控制台设计规范.md'), 'utf8')
const check = (change = {}, text = spec) => checkDesign({ sources: { ...sources, ...change }, spec: text, exists: (path) => existsSync(join(ROOT, path)) })
const append = (file, line) => ({ [file]: `${sources[file]}\n${line}\n` })
const only = (found, expected) => {
  assert.equal(found.length, 1, found.join('\n') || '没有报出来')
  assert.match(found[0], expected)
}

test('现有代码符合规范', () => assert.deepEqual(check(), []))

const PAGE = 'features/records/Exec.jsx'
const SHARED = 'components/DataTable.jsx'
for (const [what, file, line, expected] of [
  ['写死颜色', PAGE, "const a = '#ff0000'", /颜色/],
  ['Tailwind 自带的颜色', PAGE, "const a = 'bg-zinc-100'", /颜色/],
  ['写死字号', PAGE, "const a = 'text-[13px]'", /字号/],
  ['Tailwind 自带的字号', PAGE, "const a = 'text-sm'", /字号/],
  ['半档间距', PAGE, "const a = 'gap-2.5'", /间距/],
  ['过粗的字重', PAGE, "const a = 'font-bold'", /字重/],
  ['写死圆角', PAGE, "const a = 'rounded-[10px]'", /圆角/],
  ['写死面板宽度', SHARED, "const a = 'w-[480px]'", /宽度/],
  ['写死面板宽度，带取小', PAGE, "const a = 'w-[min(480px,100%)]'", /宽度/],
  ['原生按钮', PAGE, 'const a = <button type="button" />', /按钮/],
  ['原生下拉', PAGE, 'const a = <select />', /表单/],
  ['自己拼外框', SHARED, "const a = 'rounded-xl border border-line bg-card'", /外框/],
  ['自己拼时间', PAGE, 'const a = new Date().toLocaleString()', /lib\/format/],
  ['详情自己排', PAGE, 'const a = <dl />', /DetailKit/],
  ['页面写原生表格', PAGE, 'const a = <table />', /DataTable/],
  ['页面直接用抽屉原件', PAGE, "import { Sheet } from '@/components/ui/sheet'", /Drawer/],
  ['空行占位', PAGE, 'const a = <PropRow label="版本" value={version || \'—\'} />', /占位/],
  ['页面引用基础值', PAGE, "const a = 'bg-(--palette-bg)'", /基础值/],
  ['样式表写死颜色', 'styles.css', '.drawer{color:#333}', /颜色/],
  ['样式表写死字号', 'styles.css', '.drawer{font-size:13px}', /字号/],
  ['样式表里没人用的类', 'styles.css', '.nobody-uses-this{color:var(--ink)}', /nobody-uses-this 没有人用/],
  ['详情组件没登记', 'components/DetailKit.jsx', 'export const NewRow = null', /NewRow 没有写进规范/],
])
  test(`拦住${what}`, () => only(check(append(file, line)), expected))

test('拦住没登记的共用组件', () => only(check({ 'components/NewCard.jsx': 'export default null' }), /NewCard\.jsx 没有写进规范/))

test('拦住没登记、没人用的设计变量', () => {
  const css = sources['tokens.css']
  const add = (line) => ({ 'tokens.css': css.replace('  --list-w:', `  ${line}\n  --list-w:`) })
  assert.deepEqual(check(add('--new-w: 1px;')), ['tokens.css 的 --new-w 没有人用', 'tokens.css 的 --new-w 没有写进规范'])
  only(check({ ...add('--new-w: 1px;'), ...append(PAGE, "const a = 'w-(--new-w)'") }), /--new-w 没有写进规范/)
})

test('拦住规范里写错的变量和文件', () => {
  only(check({}, `${spec}\n\`--no-such-token\``), /--no-such-token，tokens\.css 里没有/)
  only(check({}, `${spec}\n\`components/NoSuch.jsx\``), /NoSuch\.jsx，仓库里没有/)
})
