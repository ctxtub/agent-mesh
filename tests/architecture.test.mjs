/** 包结构检查：依赖方向、声明、公开面和插件写法。规则见 docs/02-核心设计/模块化架构设计.md。 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { channelDeclarations, pluginTree } from '@agent-mesh/base'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCOPE = '@agent-mesh/'
/** 没有插件入口的包。 */
const LIBRARIES = new Set(['kernel', 'contracts', 'store', 'infra', 'host', 'sdk', 'adapter-kit', 'transport-mcp', 'base'])
/** 可以按子路径取用的包。 */
const OPEN = new Set(['kernel', 'contracts', 'store', 'infra', 'host', 'sdk', 'adapter-kit'])
/** 其余包除 `.` 外的开口：独立进程入口，和控制台单独加载的配置段。 */
const ENTRIES = { library: ['./runner'], shell: ['./gate'] }
/** 只能引用同层或更低层的包；同层之间由“无循环”约束。 */
const LAYERS = { core: 0, adapter: 1, channel: 1, collab: 1, device: 1, assistant: 2, transport: 2, bundle: 3, apps: 4 }

const subdirs = (dir) =>
  readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
const sourcesIn = (dir) =>
  existsSync(join(ROOT, dir))
    ? readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(?:[jt]sx?|mjs)$/.test(entry.name))
        .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
        .map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }))
    : []

// 静态引用（含仅类型和 re-export）与动态 import()。
const IMPORTS = [
  /^import\s*['"]([^'"]+)['"]/gm,
  /^(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/gm,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  /^declare module ['"]([^'"]+)['"]/gm,
]
const importsOf = ({ path, text }) => IMPORTS.flatMap((re) => [...text.matchAll(re)].map((match) => ({ path, spec: match[1] })))
/** 去掉注释。 */
const codeOf = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
const packageOf = (spec) =>
  spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/')

const packages = [
  ...subdirs('packages').flatMap((group) => subdirs(`packages/${group}`).map((name) => ({ group, name, dir: `packages/${group}/${name}` }))),
  ...subdirs('apps').map((name) => ({ group: 'apps', name, dir: `apps/${name}` })),
].map((entry) => {
  const read = (file) => JSON.parse(readFileSync(join(ROOT, entry.dir, file), 'utf8'))
  const sources = [...sourcesIn(`${entry.dir}/src`), ...sourcesIn(`${entry.dir}/server`)]
  return { ...entry, manifest: read('package.json'), tsconfig: read('tsconfig.json'), sources, imports: sources.flatMap(importsOf) }
})
const byName = new Map(packages.map((pkg) => [pkg.name, pkg]))
const internal = ({ manifest }) =>
  Object.keys(manifest.dependencies ?? {})
    .filter((name) => name.startsWith(SCOPE))
    .map((name) => name.slice(SCOPE.length))
const none = (items, message) => assert.deepEqual(items, [], `${message}:\n${items.map((item) => `  ${item}`).join('\n')}`)

test('包清单：命名、公开面、说明文件与版本一致', () => {
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(byName.size, packages.length, '包名重复')
  for (const { name, group, dir, manifest } of packages) {
    assert.equal(manifest.name, SCOPE + name, dir)
    assert.equal(manifest.version, version, dir)
    assert.ok(manifest.description, `${dir} 缺少 description`)
    assert.ok(existsSync(join(ROOT, dir, 'README.md')), `${dir} 缺少 README.md`)
    for (const dependency of internal({ manifest })) assert.equal(manifest.dependencies[SCOPE + dependency], version, `${dir} -> ${dependency}`)
    if (OPEN.has(name) || group === 'apps') continue
    assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', ...(ENTRIES[name] ?? [])], `${dir} 的公开面`)
  }
})

test('单个源文件不超过 800 行', () => {
  const lines = (text) => text.split('\n').length - 1
  none(
    packages
      .flatMap(({ sources }) => sources)
      .filter(({ text }) => lines(text) > 800)
      .map(({ path, text }) => `${path} ${lines(text)} 行`),
    '文件过大，按职责拆开',
  )
})

test('导出的值都有别的文件在用', () => {
  const EXPORT = /^export\s+(?:abstract\s+|async\s+)*(?:function\*?|class|const|let|enum)\s+([\w$]+)/gm
  const files = [...packages.flatMap(({ sources }) => sources), ...['tests', 'scripts', 'examples', 'bin'].flatMap(sourcesIn)].map(({ path, text }) => {
    const code = codeOf(text)
    return { path, code, words: new Set(code.match(/[A-Za-z_$][\w$]*/g)) }
  })
  none(
    files
      .filter(({ path }) => /^(?:packages|apps)\//.test(path))
      .flatMap((file) =>
        [...file.code.matchAll(EXPORT)]
          .map(([, name]) => name)
          .filter((name) => !files.some((other) => other !== file && other.words.has(name)))
          .map((name) => `${file.path}: ${name}`),
      ),
    '只在本文件用到的不要导出，没人用的删掉',
  )
})

test('共用包里的模块至少有两处在用，只有一个包用的放进那个包', () => {
  // contracts 只有形状，按扩展点分文件，一个使用者也算数。
  const shared = packages.filter(({ name }) => OPEN.has(name) && name !== 'contracts')
  none(
    shared.flatMap(({ name, dir, sources }) =>
      sources
        .map(({ path }) => path.slice(`${dir}/src/`.length).replace(/(?:\/index)?\.ts$/, ''))
        .filter((sub) => sub !== 'index')
        .filter((sub) => {
          const inside = sources.some(({ path, text }) =>
            importsOf({ path, text }).some(({ spec }) => spec.startsWith('.') && resolve(ROOT, dirname(path), spec).startsWith(join(ROOT, dir, 'src', sub))),
          )
          const users = packages.filter(({ imports }) => imports.some(({ spec }) => spec === `${SCOPE}${name}/${sub}`))
          return !inside && users.length < 2
        })
        .map((sub) => `${name}/${sub}`),
    ),
    '放错了包',
  )
})

test('依赖：只引用已声明的包，跨包用包名', () => {
  const undeclared = []
  const crossing = []
  for (const { dir, manifest, imports } of packages) {
    const declared = new Set(Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.devDependencies }))
    for (const { path, spec } of imports) {
      if (spec.startsWith('.')) {
        if (!relative(ROOT, resolve(ROOT, dirname(path), spec)).startsWith(`${dir}/`)) crossing.push(`${path} -> ${spec}`)
      } else if (!spec.startsWith('@/') && !isBuiltin(spec) && packageOf(spec) !== manifest.name && !declared.has(packageOf(spec)))
        undeclared.push(`${path} -> ${spec}`)
    }
  }
  none(undeclared, '引用了没有声明的包')
  none(crossing, '用相对路径越出本包')
})

test('依赖：声明的内部包都用到，且与编译引用一致', () => {
  for (const pkg of packages) {
    const used = new Set(pkg.imports.map(({ spec }) => packageOf(spec)))
    none(
      internal(pkg).filter((name) => !used.has(SCOPE + name)),
      `${pkg.dir} 声明了却没有用到`,
    )
    const references = (pkg.tsconfig.references ?? []).map(({ path }) => relative(ROOT, resolve(ROOT, pkg.dir, path)))
    assert.deepEqual(
      references.sort(),
      internal(pkg)
        .map((name) => byName.get(name).dir)
        .sort(),
      `${pkg.dir} 的 references`,
    )
  }
})

test('依赖方向：应用 → 清单 → 插件 → 底座，没有循环', () => {
  none(
    packages.flatMap((pkg) =>
      internal(pkg)
        .filter((name) => LAYERS[byName.get(name).group] > LAYERS[pkg.group])
        .map((name) => `${pkg.name} -> ${name}`),
    ),
    '引用了更高层的包',
  )
  none(
    packages.filter((pkg) => pkg.group !== 'apps' && internal(pkg).includes('base')).map(({ name }) => name),
    '只有应用能引用插件清单',
  )
  const done = new Set()
  const visit = (name, path) => {
    assert.ok(!path.includes(name), `循环依赖：${[...path, name].join(' -> ')}`)
    if (done.has(name)) return
    for (const next of internal(byName.get(name))) visit(next, [...path, name])
    done.add(name)
  }
  for (const { name } of packages) visit(name, [])
})

test('kernel 不依赖任何包，也不做 I/O', () => {
  const IO = /^node:(fs|net|http|https|child_process|sqlite|worker_threads)\b/
  none(
    byName
      .get('kernel')
      .imports.filter(({ spec }) => IO.test(spec) || !/^(\.\/|node:)/.test(spec))
      .map(({ path, spec }) => `${path} -> ${spec}`),
    'kernel 越界',
  )
})

test('插件包的默认导出是 Cordis 插件，并全部进入清单', async () => {
  const tree = pluginTree()
  const plugins = packages.filter(({ name, group }) => group !== 'apps' && !LIBRARIES.has(name))
  for (const { name, manifest } of plugins) {
    const { default: plugin } = await import(manifest.name)
    assert.match(plugin.name, /^mesh-/, name)
    assert.equal(typeof plugin.apply, 'function', name)
    assert.ok(plugin.inject.includes('mesh'), name)
    assert.ok(tree.includes(plugin), `${name} 不在默认清单里`)
    for (const service of plugin.provide) assert.match(service, /^mesh[A-Z]/, `${name} 的服务名`)
    assert.ok(manifest.peerDependencies?.['@deepseek-ai/cordis'], `${name} 应把 cordis 写在 peerDependencies`)
  }
  assert.equal(tree.length, plugins.length)
  // 每个插件只依赖排在它前面的插件提供的服务。
  const provided = new Set(['mesh'])
  for (const { name, inject, provide } of tree) {
    none(
      inject.filter((service) => !provided.has(service)),
      `${name} 依赖的服务还没有提供`,
    )
    for (const service of provide) provided.add(service)
  }
})

test('浏览器代码不引用工作区包和 Node 模块', () => {
  none(
    byName
      .get('web')
      .imports.filter(({ path, spec }) => path.startsWith('apps/web/src/') && (spec.startsWith(SCOPE) || isBuiltin(spec)))
      .map(({ path, spec }) => `${path} -> ${spec}`),
    '浏览器代码引用了服务端模块',
  )
})

// 控制台前端的分层：靠左的可以引用靠右的，反过来不行；各功能之间互不引用。
const WEB_LAYERS = ['app', 'features', 'components', 'hooks', 'model', 'lib']
const WEB_SRC = 'apps/web/src/'

test('控制台前端：分层单向引用，功能之间互不引用，源文件都归入某一层', () => {
  const web = byName.get('web')
  const place = (path) => {
    const [layer, feature] = path.slice(WEB_SRC.length).split('/')
    return { rank: WEB_LAYERS.indexOf(layer), feature: layer === 'features' ? feature : null }
  }
  const files = web.sources.filter(({ path }) => path.startsWith(WEB_SRC))
  none(
    files.map(({ path }) => path).filter((path) => place(path).rank < 0 && !['main.jsx', 'sw.js'].includes(path.slice(WEB_SRC.length))),
    '源文件没有归入分层目录',
  )
  none(
    web.imports.flatMap(({ path, spec }) => {
      if (!path.startsWith(WEB_SRC) || place(path).rank < 0 || !/^(\.|@\/)/.test(spec)) return []
      const target = spec.startsWith('@/') ? WEB_SRC + spec.slice(2) : join(dirname(path), spec)
      const [from, to] = [place(path), place(target)]
      if (to.rank < 0 || (to.rank >= from.rank && (!from.feature || !to.feature || from.feature === to.feature))) return []
      return `${path} -> ${spec}`
    }),
    '前端分层引用方向不对',
  )
})

// 渠道包以外只认登记的能力，不点名某个渠道，注释也算。
const CHANNEL_TERMS = channelDeclarations.flatMap(({ id, name }) => [id, name.toLowerCase()])
const channelMentions = (sources) =>
  sources.flatMap(({ path, text }) =>
    text
      .split('\n')
      .filter((line) => CHANNEL_TERMS.some((term) => line.toLowerCase().includes(term)))
      .map((line) => `${path}: ${line.trim()}`),
  )

// 宿主名可以出现在注释里举例，代码里不能按它分支。助理大脑本身由 DSH 组件搭成，不算。
const HOST_NAMES = /\b(?:claude|antigravity|agy|codex|dsh|t3)\b/i
test('宿主名只出现在适配包里', () => {
  const free = packages.filter(({ group, name }) => !['adapter', 'bundle'].includes(group) && !['brain', 'web'].includes(name))
  none(
    free.flatMap(({ sources }) =>
      sources.flatMap(({ path, text }) =>
        codeOf(text)
          .split('\n')
          .filter((line) => HOST_NAMES.test(line))
          .map((line) => `${path}: ${line.trim()}`),
      ),
    ),
    '出现具体宿主（改为由适配包声明）',
  )
})

test('渠道名只出现在渠道自己的包里', () => {
  const free = packages.filter(({ group, name }) => !['channel', 'bundle'].includes(group) && name !== 'web')
  none(
    free.flatMap(({ sources }) => channelMentions(sources)),
    '出现具体渠道（改为按登记的能力判断）',
  )
  for (const { id, name } of channelDeclarations) {
    assert.equal(channelMentions([{ path: 'x', text: `if (kind === '${id}') return` }]).length, 1)
    assert.equal(channelMentions([{ path: 'x', text: `// 只给${name}用` }]).length, 1)
  }
})

// 个人对话只有助理能发，例外是通知包里的兜底；规则见定时任务与通知收件箱设计的「发到哪里」。
test('别的模块拿不到往个人对话发消息的入口', () => {
  const uses = (pattern, allowed) =>
    packages.flatMap(({ sources }) =>
      sources.filter(({ path, text }) => !allowed.some((prefix) => path.startsWith(prefix)) && pattern.test(codeOf(text))).map(({ path }) => path),
    )
  none(
    uses(/\bopenDirect\b/, ['packages/channel/', 'packages/collab/notify/', 'packages/core/host/src/plugin.ts']),
    '直接打开了个人对话的发送入口（改用 notify.tell 或 notify.publish）',
  )
  none(uses(/\.speak\(/, ['packages/collab/notify/', 'packages/assistant/assistant/src/']), '以助理的身份发了个人对话（改用 notify.tell 或 notify.publish）')
})
