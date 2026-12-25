const clipTitle = (v: unknown) =>
  String(v ?? '')
    .trim()
    .slice(0, 60)

/** 字幕面板和通话记录里的一句话动作摘要；查询类也记，便于回看通话里做过什么。 */
export function toolSummary(name: string, args: Record<string, unknown> = {}) {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  switch (name) {
    case 'decision_answer': {
      const picked = Array.isArray(args.choices) ? args.choices.join('、') : ''
      if (picked === '同意' || picked === '拒绝') return `${picked}审批`
      return picked ? `答复决策卡：${clipTitle(picked)}` : '答复决策卡'
    }
    case 'work_create':
      return `派出：${clipTitle(args.title)}`
    case 'work_list':
      return '查看任务清单'
    case 'agents_list':
      return '查看在线可派发任务的 Agent'
    case 'work_read':
      return `查看 ${id} 的结果`
    case 'work_message':
      return `追加给 ${id}`
    case 'work_stop':
      return `中止 ${id}`
    case 'schedule_create':
      return `建定时任务：${clipTitle(args.title)}`
    case 'schedule_stop':
      return `停用定时任务 ${id}`
    case 'schedule_edit':
      return args.action === 'delete' ? `删除定时任务 ${id}` : `修改定时任务 ${id}`
    case 'schedule_list':
      return '查看定时任务'
    case 'schedule_view':
      return `查看定时任务 ${id}`
    case 'mcp__hindsight__recall':
      return `查记忆：${clipTitle(args.query)}`
    case 'mcp__hindsight__retain':
      return '记下一条记忆'
    case 'mcp__hindsight__get_knowledge_base_tree':
      return '查看知识库目录'
    case 'mcp__hindsight__get_knowledge_page':
      return '读取知识页'
    case 'mcp__hindsight__search_knowledge_base':
      return `搜索知识页：${clipTitle(args.query)}`
    default:
      return name
  }
}
