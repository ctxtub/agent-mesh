// Agent 页 hash 参数读写（task-filter.js 同款纯函数，无 React）。
// 约定：view 只有 'models' 时为按模型视图，其余（含缺省）为 'agents'；
// agent 为 '<node>/<agent>' 原样字符串；tab 缺省或非法回落 'overview'。
const AGENT_TABS = ['overview', 'quota', 'models', 'tasks', 'skills', 'mcps', 'settings']

/**
 * 抽屉里有哪些标签，没有内容的不列。地址里写了不在其中的标签时显示概况，地址不改。
 * caller：只发起任务，没有额度和任务，读到模型目录（callerModels）才有模型。hasQuota：宿主有额度信息。
 */
export function drawerTabs({ caller = false, callerModels = false, hasQuota = true } = {}) {
  const shown = { quota: hasQuota && !caller, models: !caller || callerModels, tasks: !caller }
  return AGENT_TABS.filter((tab) => shown[tab] ?? true)
}

export function readAgentsRoute(hash) {
  const query = new URLSearchParams(String(hash ?? '').split('?')[1] ?? '')
  const tab = query.get('tab')
  return {
    view: query.get('view') === 'models' ? 'models' : 'agents',
    agent: query.get('agent') ?? '',
    tab: AGENT_TABS.includes(tab) ? tab : 'overview',
  }
}

// 生成 '#/agents' 开头的完整 hash：view 为 agents 时不写 view 参数；有 agent 时总写
// agent=<node>/<agent>&tab=<tab>（node、agent 两段分别 encodeURIComponent 后用字面 '/' 连接，
// 不让 URLSearchParams 编成 %2F）；无 agent 时不写 agent 和 tab；其它无关参数保留。
export function agentsRouteHash(hash, { view = 'agents', agent = '', tab = 'overview' } = {}) {
  const query = new URLSearchParams(String(hash ?? '').split('?')[1] ?? '')
  query.delete('agent')
  query.delete('tab')
  if (view === 'models') query.set('view', 'models')
  else query.delete('view')
  const parts = []
  if (query.size) parts.push(String(query))
  if (agent) {
    const i = agent.indexOf('/')
    const encoded = i >= 0 ? `${encodeURIComponent(agent.slice(0, i))}/${encodeURIComponent(agent.slice(i + 1))}` : encodeURIComponent(agent)
    parts.push(`agent=${encoded}`, `tab=${AGENT_TABS.includes(tab) ? tab : 'overview'}`)
  }
  return `#/agents${parts.length ? `?${parts.join('&')}` : ''}`
}
