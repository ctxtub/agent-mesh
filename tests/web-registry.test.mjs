// provenance: synthetic — 控制台页面与助理面板登记表：导航、快捷键、加载和传参都以登记表为准。
import assert from 'node:assert/strict'
import test from 'node:test'
import { FALLBACK_PAGE, navGroups, PAGE_SHORTCUTS, PAGES, pageOf, SHORTCUT_HELP } from '../apps/web/src/app/page-registry.js'
import { assistantDetail, assistantHref, assistantPanelKey, panelLoading } from '../apps/web/src/features/assistant/assistant-model.js'
import { PANELS, panelOf } from '../apps/web/src/features/assistant/assistant-panels.js'
import { webSource } from './helpers/web-source.mjs'

const titles = (groups) => groups.map(([group, pages]) => [group, pages.map(({ title }) => title)])
const imported = (source) => [...source.matchAll(/import\('\.\.?\/(?:features\/\w+\/)?(\w+)\.jsx'\)/g)].map(([, name]) => name)

test('导航：第一组不设标题，助理排最前且未启用时不显示', () => {
  assert.deepEqual(titles(navGroups({ assistant: true })), [
    ['', ['助理', 'Agent', '任务', '技能', 'MCP']],
    ['记录', ['任务调度', '远程执行', '技能变更']],
  ])
  assert.deepEqual(titles(navGroups())[0], ['', ['Agent', '任务', '技能', 'MCP']])
  for (const { key, icon, group } of PAGES) assert.ok(icon && group !== undefined, key)
})

test('未登记的页面回落到 Agent，快捷键指向已登记的页面', () => {
  assert.equal(pageOf('tasks').title, '任务')
  assert.equal(pageOf('nope').key, FALLBACK_PAGE)
  assert.deepEqual(PAGE_SHORTCUTS, { o: 'agents', g: 'agents', t: 'tasks', k: 'skills', m: 'mcps', d: 'dispatch', e: 'exec', c: 'changes' })
  assert.deepEqual(SHORTCUT_HELP, [
    ['g o / g g', 'Agent'],
    ['g t', '任务'],
    ['g k', '技能'],
    ['g m', 'MCP'],
    ['g d', '任务调度'],
    ['g e', '远程执行'],
    ['g c', '技能变更'],
    ['j / k（任务、技能、MCP）', '下一条 / 上一条'],
    ['i / Esc（任务）', '打开 / 关闭详情'],
    ['?', '打开 / 关闭这个列表'],
  ])
})

test('各页从外壳上下文里取自己要用的字段', () => {
  const ctx = { mesh: 'all', counts: { mcpList: { x: 1 } }, tick: 3, route: { parts: ['t1'] } }
  const props = Object.fromEntries(PAGES.filter(({ key }) => key !== 'assistant').map(({ key, props }) => [key, props(ctx)]))
  assert.deepEqual(props.agents, { mesh: 'all' })
  assert.deepEqual(props.tasks, { mesh: 'all', selectedId: 't1' })
  assert.deepEqual(props.mcps, { mesh: 'all', list: { x: 1 }, tick: 3 })
  assert.deepEqual(props.exec, { mesh: 'all' })
})

test('助理面板：菜单顺序、筛选默认列全部、新建入口和占位版式', () => {
  assert.deepEqual(
    PANELS.map(({ title }) => title),
    ['总览', '派发任务', '定时任务', '收件箱', '待办事项', '记事便签', '设置'],
  )
  for (const { filters } of PANELS) if (filters) assert.deepEqual(filters[0], ['all', '全部'])
  assert.deepEqual(
    PANELS.filter(({ creatable }) => creatable).map(({ key }) => assistantHref(key, 'new')),
    ['#/assistant/schedules/new', '#/assistant/todos/new', '#/assistant/notes/new'],
  )
  assert.equal(panelOf('nope'), null)
  assert.equal(assistantPanelKey({ page: 'assistant', parts: ['inbox'] }), 'inbox')
  assert.deepEqual(assistantDetail({ page: 'assistant', parts: ['todos', 'x'] }), ['x'])
  assert.deepEqual(panelLoading('settings'), { title: '设置', shape: 'props' })
  assert.deepEqual(panelLoading('settings', ['gone']), { title: '设置', shape: 'props' })
  assert.deepEqual(panelLoading('tasks', ['w1']), { title: '派发任务', shape: 'detail' })
})

test('页面和面板都由登记表按需加载，外壳不静态导入', () => {
  const pages = imported(webSource('app/page-registry.js'))
  assert.deepEqual(pages, ['AssistantWorkspace', 'Agents', 'Tasks', 'Skills', 'Mcps', 'Dispatch', 'Exec', 'Changes'])
  assert.deepEqual(imported(webSource('features/assistant/assistant-panels.js')), [
    'AssistantPanels',
    'AssistantTasks',
    'AssistantSchedules',
    'AssistantSettings',
  ])
  const shell = webSource('app/App.jsx')
  for (const name of pages) assert.ok(!shell.includes(`/${name}.jsx'`), name)
})
