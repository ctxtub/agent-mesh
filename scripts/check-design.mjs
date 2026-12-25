// 控制台是否照着设计规范写：docs/02-核心设计/控制台设计规范.md 第 6 节的规则都在这里查。

/** 任何一处都不写死样式，取值只在 tokens.css 里。 */
const SCRIPT_RULES = [
  [/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\((?!\$\{)/i, '颜色用设计变量'],
  [/\b(?:bg|text|ring|border|fill|stroke|from|to)-(?:white|black|(?:zinc|gray|slate|neutral|stone|red|green|blue|amber|indigo)-\d)/, '颜色用设计变量'],
  [/\btext-\[\d/, '字号用 text-ui-* 或 text-2xs'],
  [/\brounded(?:-[a-z]+)?-\[\d/, '圆角用设计变量'],
  [/\bshadow-\[0_\d/, '阴影用设计变量'],
]
const STYLE_RULES = [
  [/#[0-9a-f]{3,8}\b(?![^{}]*\{)|\b(?:rgb|hsl)a?\(/i, '颜色用设计变量'],
  [/font-size:\s*\d|font:[^;}]*?\d+px/, '字号用设计变量'],
  [/border-radius:[^;}]*?[1-9]\d*px/, '圆角用设计变量'],
]
const BUTTON = '按钮用 Button 或 RowButton'
const FORMAT = '日期和数字用 lib/format.js'
const FRAME = '外框用 components/surface.js 的 SURFACE'
/** shadcn 原件以外的代码：字号、间距、字重和宽度只用自己的刻度，控件只用共用组件。 */
const PAGE_RULES = [
  [/(?<![\w-])text-(?:xs|sm|base|lg|\d?xl)(?![\w-])/, '字号用 text-ui-* 或 text-2xs'],
  [/(?<![\w-])(?:gap|gap-[xy]|space-[xy]|[pm][trblxy]?)-(?:[2-9]\.5|\[\d)/, '间距用刻度：0.5、1、1.5、2、3、4…'],
  [/(?<![\w-])font-(?:thin|light|bold|extrabold|black)(?![\w-])/, '字重用 font-normal、font-medium 或 font-semibold'],
  [/(?<![\w-])w-\[(?:\w+\()?\d{3,}px/, '抽屉、面板和列表的宽度用 tokens.css 里的组件变量'],
  [/<(?:textarea|select)\b|<input\b(?![^>]*type="(?:file|range)")/, '表单用 components/ui 的控件'],
  [/<button\b/, BUTTON],
  [/\brounded-xl border border-line bg-card\b/, FRAME],
  [/\.toLocale(?:Date|Time)?String\(|\.getMinutes\(\)|Intl\./, FORMAT],
]
/** 自己就是那个共用实现，或需要拖动这类原生能力的文件。 */
const PAGE_EXCEPTIONS = {
  'lib/format.js': FORMAT,
  'components/RowButton.jsx': BUTTON,
  'components/surface.js': FRAME,
}
/** 各个功能页：详情、表格和抽屉都用共用组件拼。 */
const FEATURE_RULES = [
  [/<(?:dl|dt|dd|h[3-6])\b/, '详情用 components/DetailKit.jsx'],
  [/<(?:table|thead|tbody|tr|th|td)\b/, '表格用 DataTable 或 GroupedTable'],
  [/components\/ui\/sheet\b/, '抽屉用 components/Drawer.jsx'],
  [/<PropRow\b[^\n]*[|?:]\s*'—'/, '没有值的行不显示，不用“—”占位'],
]
const rulesFor = (file) => {
  if (file.endsWith('.css')) return STYLE_RULES
  if (file.startsWith('components/ui/')) return SCRIPT_RULES
  return [...SCRIPT_RULES, ...PAGE_RULES, ...(file.startsWith('features/') ? FEATURE_RULES : [])]
}

const uncomment = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')
const unique = (items) => [...new Set(items)]
const declared = (css) => unique([...css.matchAll(/(?<![\w-])(--[a-z][\w-]*)\s*:/g)].map(([, name]) => name))

/** tokens.css 里的三段：基础值、我们自己的语义和组件变量、登记成工具类的 @theme。 */
function tokensIn(css) {
  const [start, shadcn, theme] = ['/* ── 2.', '/* shadcn 组件的约定名称 */', '@theme'].map((mark) => {
    if (!css.includes(mark)) throw new Error(`tokens.css 里没有“${mark}”这一段的标记`)
    return css.indexOf(mark)
  })
  return {
    base: declared(uncomment(css.slice(0, start))),
    own: declared(uncomment(css.slice(start, shadcn))),
    vars: uncomment(css.slice(0, theme)),
    utilities: [...uncomment(css.slice(theme)).matchAll(/--(?:color|radius|shadow|text|spacing)-([\w-]+?)(?:--line-height)?\s*:\s*var\((--[\w-]+)\)/g)],
  }
}

/** 一个类名去掉前面几节后剩下的部分：hover:bg-ok-dot → ok-dot、dot。 */
const tails = (word) => [...word.matchAll(/-/g)].map(({ index }) => word.slice(index + 1))

/**
 * sources：apps/web/src 下的文件，路径 → 内容。spec：设计规范全文。exists(路径)：仓库里有没有这个文件。
 * 返回不符合规范的地方，每条一句话。
 */
export function checkDesign({ sources, spec, exists }) {
  const problems = []
  for (const [file, source] of Object.entries(sources)) {
    if (file === 'tokens.css') continue
    for (const [rule, message] of rulesFor(file)) {
      if (PAGE_EXCEPTIONS[file] === message) continue
      const found = rule.exec(source)
      if (found) problems.push(`${file}:${source.slice(0, found.index).split('\n').length} ${message}（现在是 ${found[0]}）`)
    }
    if (/--(?:palette|scale|value)-/.test(source)) problems.push(`${file} 引用了基础值，基础值只在 tokens.css 里用`)
  }

  const scripts = Object.entries(sources)
    .filter(([file]) => !file.endsWith('.css'))
    .map(([, source]) => source)
    .join('\n')
  const styles = uncomment(sources['styles.css'])
  const words = new Set(scripts.match(/[\w-]+/g))
  // 按编号拼出来的类名（node-color-3）前缀出现即可。
  for (const name of unique([...styles.matchAll(/\.([a-z][\w-]*)(?=[^;{}]*\{)/g)].map(([, name]) => name)))
    if (!words.has(name) && !words.has(name.replace(/\d+$/, ''))) problems.push(`styles.css 的 .${name} 没有人用`)

  const { base, own, vars, utilities } = tokensIn(sources['tokens.css'])
  const used = new Set(`${vars.match(/var\(--[\w-]+/g)}\n${styles}\n${scripts}`.match(/--[a-z][\w-]*/g))
  const classes = new Set([...words].flatMap(tails))
  for (const [, utility, name] of utilities) if (classes.has(utility)) used.add(name)
  for (const name of [...base, ...own]) if (!used.has(name)) problems.push(`tokens.css 的 ${name} 没有人用`)

  // 规范和代码互相对得上：写到的都存在，变量和组件都写到了。
  const written = unique([...spec.matchAll(/`([^`\n]+)`/g)].map(([, text]) => text))
  const names = written.filter((text) => /^--[a-z][\w-]*\*?$/.test(text))
  const covers = (text, name) => (text.endsWith('*') ? name.startsWith(text.slice(0, -1)) : name === text)
  const all = declared(uncomment(sources['tokens.css']))
  for (const text of names) if (!all.some((name) => covers(text, name))) problems.push(`规范写了 ${text}，tokens.css 里没有`)
  for (const name of own) if (!names.some((text) => covers(text, name))) problems.push(`tokens.css 的 ${name} 没有写进规范`)
  for (const text of written)
    if (/^[\w./-]+\.(?:[jt]sx?|mjs|css)$/.test(text) && !exists(text) && !Object.keys(sources).some((file) => file === text || file.endsWith(`/${text}`)))
      problems.push(`规范写了 ${text}，仓库里没有这个文件`)
  for (const file of Object.keys(sources))
    if (/^components\/(?:session\/)?[A-Z]\w*\.jsx$/.test(file) && !written.includes(file)) problems.push(`${file} 没有写进规范`)
  for (const [, name] of sources['components/DetailKit.jsx'].matchAll(/^export (?:function|const) (\w+)/gm))
    if (!written.includes(name)) problems.push(`DetailKit.jsx 的 ${name} 没有写进规范`)
  return problems
}
