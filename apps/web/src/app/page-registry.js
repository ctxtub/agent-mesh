// 控制台页面登记表：导航、标题、快捷键、加载与传参都从这里取。加页面只加一项。
// group 是导航分组名（'' 为无标题组）；fill 表示页面占满视口、自己滚动；
// shortcuts 是 g 之后去这一页的键，keys 是在这一页上直接按的键和它的动作；
// props 从外壳上下文 { mesh, counts, tick, route } 里挑页面要用的。
import { Bot, History, ListChecks, MessageSquare, Plug, Route, Sparkles, SquareTerminal } from 'lucide-react'
import { chunkLoader } from '../lib/lazy-route.js'

// 左边是列表的页面：选下一条、上一条
const LIST_KEYS = { j: 'next', k: 'previous' }

const page = (key, title, load, options = {}) => ({ key, title, load: chunkLoader(load), props: ({ mesh }) => ({ mesh }), ...options })

export const PAGES = [
  // 助理由外壳单独传参；节点未启用助理时不显示，路由回落到 FALLBACK_PAGE
  page('assistant', '助理', () => import('../features/assistant/AssistantWorkspace.jsx'), { group: '', icon: MessageSquare, fill: true }),
  page('agents', 'Agent', () => import('../features/agents/Agents.jsx'), {
    group: '',
    icon: Bot,
    shortcuts: ['o', 'g'],
  }),
  page('tasks', '任务', () => import('../features/tasks/Tasks.jsx'), {
    group: '',
    icon: ListChecks,
    shortcuts: ['t'],
    keys: { ...LIST_KEYS, i: 'inspector' },
    fill: true,
    props: ({ mesh, route }) => ({ mesh, selectedId: route.parts[0] }),
  }),
  page('skills', '技能', () => import('../features/library/Skills.jsx'), {
    group: '',
    icon: Sparkles,
    shortcuts: ['k'],
    keys: LIST_KEYS,
    fill: true,
  }),
  page('mcps', 'MCP', () => import('../features/library/Mcps.jsx'), {
    group: '',
    icon: Plug,
    shortcuts: ['m'],
    keys: LIST_KEYS,
    fill: true,
    props: ({ mesh, counts, tick }) => ({ mesh, list: counts.mcpList, tick }),
  }),
  page('dispatch', '任务调度', () => import('../features/records/Dispatch.jsx'), { group: '记录', icon: Route, shortcuts: ['d'] }),
  page('exec', '远程执行', () => import('../features/records/Exec.jsx'), { group: '记录', icon: SquareTerminal, shortcuts: ['e'] }),
  page('changes', '技能变更', () => import('../features/records/Changes.jsx'), { group: '记录', icon: History, shortcuts: ['c'] }),
]

export const FALLBACK_PAGE = 'agents'
const BY_KEY = new Map(PAGES.map((item) => [item.key, item]))
export const pageOf = (key) => BY_KEY.get(key) ?? BY_KEY.get(FALLBACK_PAGE)

/** 导航分组：[[组名, 页面…]]，顺序即登记顺序。 */
export function navGroups({ assistant = false } = {}) {
  const groups = new Map()
  for (const item of PAGES) {
    if (item.key === 'assistant' && !assistant) continue
    groups.set(item.group, [...(groups.get(item.group) ?? []), item])
  }
  return [...groups]
}

/** g 之后按的键 → 页面。 */
export const PAGE_SHORTCUTS = Object.fromEntries(PAGES.flatMap(({ key, shortcuts = [] }) => shortcuts.map((letter) => [letter, key])))

const pagesWithKey = (letter) =>
  PAGES.filter(({ keys }) => keys?.[letter])
    .map(({ title }) => title)
    .join('、')

/** 快捷键列表：[按键, 说明]，括号里是只在哪几页有效。 */
export const SHORTCUT_HELP = [
  ...PAGES.filter(({ shortcuts }) => shortcuts).map(({ title, shortcuts }) => [shortcuts.map((letter) => `g ${letter}`).join(' / '), title]),
  [`j / k（${pagesWithKey('j')}）`, '下一条 / 上一条'],
  [`i / Esc（${pagesWithKey('i')}）`, '打开 / 关闭详情'],
  ['?', '打开 / 关闭这个列表'],
]
