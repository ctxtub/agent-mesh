// 所有状态展示的唯一语义表；未知值保留原文并使用中性色。

// 额度剩余百分比的两档阈值：低于 30% 记 warn，低于 10% 记 bad，进度条和数字同色。
export const QUOTA_REMAINING_WARN = 30
export const QUOTA_REMAINING_BAD = 10

// 额度窗口原值 → 中文短名，各处统一从这里取：
// 5h→5 小时、1d→日、weekly→周、monthly→月；未知值原样显示
const WINDOW_LABELS = { '5h': '5 小时', '1d': '日', weekly: '周', monthly: '月' }
export function windowLabel(raw) {
  return WINDOW_LABELS[raw] ?? (raw === null || raw === undefined || raw === '' ? '—' : String(raw))
}
// 已知窗口短名拼「窗口」后缀时不会中英直接相连（供复合标签判断是否接后缀）
export const KNOWN_QUOTA_WINDOW = new Set(Object.keys(WINDOW_LABELS))

const tables = {
  agent: {
    ready: ['ok', '可用'],
    online: ['ok', '在线'],
    offline: ['bad', '离线'],
    unreachable: ['bad', '不可达'],
    unknown: ['na', '未知'],
  },
  task: {
    completed: ['ok', '已完成'],
    working: ['run', '进行中'],
    submitted: ['run', '已提交'],
    pending: ['run', '等待中'],
    'input-required': ['warn', '等待答复'],
    'auth-required': ['warn', '等待审批'],
    failed: ['bad', '已失败'],
    rejected: ['bad', '已拒绝'],
    canceled: ['na', '已取消'],
    uncertain: ['warn', '结果未知'],
  },
  // 只有读不到剩余量时才显示额度状态，读得到就直接显示剩余百分比
  quota: { rate_limited: ['warn', '额度冷却中'], unknown: ['na', '额度未知'] },
  settingsSync: { synced: ['ok', '一致'], pending: ['run', '待同步'], drifted: ['warn', '本地已修改'] },
  // 技能和 MCP 在某个 Agent 上的安装状态；一致时界面不显示状态
  install: { ok: ['ok', '一致'], outdated: ['run', '待同步'], drifted: ['warn', '本地已修改'], failed: ['bad', '安装失败'] },
  // 技能变更动作标签：写入类 run 色，删除 bad，其余属性信息 na
  changeKind: {
    create: ['run', '新建'],
    update: ['run', '更新'],
    rollback: ['run', '回滚'],
    delete: ['bad', '删除'],
    distribute: ['ok', '下发'],
    undistribute: ['na', '撤下'],
  },
  // 下发结果（变更抽屉下发表）
  changeResult: {
    synced: ['ok', '已同步'],
    removed: ['na', '已撤下'],
  },
  // 自动分派结果（调度记录列表与抽屉）：委派现读的终态归并，未派出 = Jev 失败或候选为空；仅预演 = 预演选出了目标但没有派出
  dispatch: {
    completed: ['ok', '已完成'],
    pending: ['run', '进行中'],
    failed: ['bad', '已失败'],
    dryrun: ['na', '仅预演'],
    undispatched: ['warn', '未派出'],
    canceled: ['na', '已取消'],
    uncertain: ['warn', '结果未知'],
  },
  // Agent 冷却（状态胶囊；文案由 cooldownView 给出，此处只定色调）
  cooldown: { agent: ['warn', '冷却中'], model: ['warn', '部分模型冷却'] },
  // 定时任务的一次运行
  automation: {
    succeeded: ['ok', '已完成'],
    failed: ['bad', '已失败'],
    running: ['run', '进行中'],
    queued: ['run', '排队中'],
    skipped: ['na', '已跳过'],
    missed: ['warn', '已错过'],
    uncertain: ['warn', '结果未知'],
  },
  // 单次命令、文件传输或 MCP 调用的结果
  call: {
    ok: ['ok', '成功'],
    failed: ['bad', '失败'],
    denied: ['warn', '已拦截'],
    running: ['run', '进行中'],
    unknown: ['na', '没有结果'],
  },
  node: { 'version-behind': ['warn', '版本落后'] },
  // 需要登录的 MCP
  mcpAuth: { connected: ['ok', '已登录'], 'login-required': ['warn', '待登录'], 'refresh-failed': ['bad', '需重新登录'] },
}

// 空值判定：值为 null/undefined/'' 时 Status 组件只渲染次要色「—」，不画徽章（全站统一入口）
export const statusEmpty = (v) => v === null || v === undefined || v === ''

// 任务状态统一成小写短名：TASK_STATE_INPUT_REQUIRED → input-required；还没有状态的算进行中
export const taskState = (raw) =>
  raw
    ? String(raw)
        .replace(/^TASK_STATE_/i, '')
        .toLowerCase()
        .replaceAll('_', '-')
    : 'working'

export function statusOf(domain, raw) {
  if (statusEmpty(raw)) return { tone: 'na', label: '—', raw }
  const entry = tables[domain]?.[domain === 'task' ? taskState(raw) : String(raw).toLowerCase()]
  return { tone: entry?.[0] ?? 'na', label: entry?.[1] ?? String(raw), raw }
}
