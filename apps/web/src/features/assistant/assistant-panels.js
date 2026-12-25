// 助理面板登记表：标题菜单、筛选、新建入口、加载与传参都从这里取，顺序即菜单顺序。加面板只加一项。
// 日常要看的内容放菜单，配置一律进「设置」；新渠道、新设备只在设置里加一行。
// filters 第一项是默认值；creatable 表示列表页顶栏有「新建」；shape 是加载时的占位版式。
import { chunkLoader } from '../../lib/lazy-route.js'

// 总览、收件箱、待办事项、记事便签共用一个 chunk，其余各自一个，打开时才下载
const loadPanels = chunkLoader(() => import('./AssistantPanels.jsx'))
const ALL = ['all', '全部']
const listProps = ({ detail, filter }) => ({ detail, filter })

export const PANELS = [
  { key: 'overview', title: '总览', load: loadPanels, view: 'AssistantOverview', props: ({ inbox, assistant }) => ({ inbox, assistant }) },
  {
    key: 'tasks',
    title: '派发任务',
    load: chunkLoader(() => import('./AssistantTasks.jsx')),
    props: ({ assistant, detail, filter }) => ({ assistant, detail, filter }),
    filters: [ALL, ['active', '进行中'], ['done', '已完成'], ['failed', '已失败'], ['canceled', '已取消']],
  },
  {
    key: 'schedules',
    title: '定时任务',
    load: chunkLoader(() => import('./AssistantSchedules.jsx')),
    props: listProps,
    filters: [ALL, ['on', '启用中'], ['off', '已停用']],
    creatable: true,
  },
  { key: 'inbox', title: '收件箱', load: loadPanels, view: 'AssistantInbox', props: listProps, filters: [ALL, ['unread', '未读']] },
  {
    key: 'todos',
    title: '待办事项',
    load: loadPanels,
    view: 'AssistantTodos',
    props: listProps,
    filters: [ALL, ['open', '进行中'], ['ended', '已结束']],
    creatable: true,
  },
  {
    key: 'notes',
    title: '记事便签',
    load: loadPanels,
    view: 'AssistantNotes',
    props: listProps,
    filters: [ALL, ['open', '有效'], ['ended', '已结束']],
    creatable: true,
  },
  {
    key: 'settings',
    title: '设置',
    load: chunkLoader(() => import('./AssistantSettings.jsx')),
    props: ({ detail }) => ({ detail }),
    shape: 'props',
    separated: true,
  },
]

const BY_KEY = new Map(PANELS.map((panel) => [panel.key, panel]))
export const panelOf = (key) => BY_KEY.get(key) ?? null
