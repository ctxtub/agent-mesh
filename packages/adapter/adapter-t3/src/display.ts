/** 过程展示：把 activity.ts 归一化后的 T3 活动换成会话组件读的 display。 */
import { finalReplyEvent } from '@agent-mesh/contracts/transcript'
import { object } from '@agent-mesh/kernel/errors'

/** 经 MCP 派单的工具名。 */
export const DELEGATE_TOOL = /^(?:mcp__[a-zA-Z0-9_-]+__)?agent_mesh_task_send$/
const DELEGATE_COMMAND = /^(?:[^\s<>]+\/)?agent-mesh\s+task\s+send(?:\s|$)/
/** 转义字符和引号里的内容；命令被截断时引号可能没有闭合。 */
const QUOTED = /\\.|'[^']*(?:'|$)|"(?:[^"\\]|\\.)*(?:"|$)/g

const HOST_KINDS = new Map([
  ['execute', 'command'],
  ['edit', 'edit'],
  ['search', 'search'],
])
const word = (names: string) => new RegExp(`(?:^|[^a-z])(?:${names})(?:[^a-z]|$)`, 'i')
/** 宿主没给类型的工具按名字归类。 */
const NAME_KINDS: readonly (readonly [RegExp, string])[] = [
  [word('run_command|bash|shell|terminal|exec'), 'command'],
  [word('read_file|read|view|cat'), 'read'],
  [word('write|edit|str_replace|apply_patch|replace'), 'edit'],
  [word('grep|glob|find|search|list_dir'), 'search'],
  [word('web_fetch|fetch|url'), 'fetch'],
  [word('think'), 'think'],
]
const FINISHED = ['completed', 'interrupted', 'cancelled']

/** 引号外的某一段命令是 agent-mesh task send。 */
const delegatesByCommand = (command: string) =>
  command
    .replace(QUOTED, '')
    .split(/[;|&\n]+/)
    .some((segment) => DELEGATE_COMMAND.test(segment.trim()))

function toolKind(name: string, arg: string, hostKind: unknown): string {
  if (DELEGATE_TOOL.test(name) || delegatesByCommand(arg)) return 'delegate'
  return HOST_KINDS.get(String(hostKind)) ?? NAME_KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? 'other'
}

function toolCall(data: Record<string, unknown>) {
  const name = String(data.name)
  const title = typeof data.title === 'string' ? data.title : name
  let arg = typeof data.arg === 'string' ? data.arg : ''
  const kind = toolKind(name, arg, data.kind)
  if (arg) {
    // 没有归类的工具在参数前带上工具名，中断和取消的说明再写在最前面。
    if (kind === 'other' && arg !== name && !arg.startsWith(`${name} `) && !arg.startsWith(`${name}:`)) arg = `${name} · ${arg}`
    if (title !== name) arg = `${title.slice(name.length + 3)} · ${arg}`
  }
  return {
    cat: 'tool-call',
    name,
    title,
    kind,
    arg: arg || null,
    rawInput: null,
    ...(kind === 'delegate' ? { delegate: { to: typeof data.to === 'string' ? data.to : null, text: null } } : {}),
  }
}

export function activityDisplay({ type, data }: { type: string; data?: unknown }) {
  if (!object(data)) return undefined
  switch (type) {
    case 'tool/call':
      return toolCall(data)
    case 'tool/result': {
      const status = data.status === 'failed' ? 'failed' : FINISHED.includes(String(data.status)) ? 'done' : 'running'
      return { cat: 'tool-result', status, output: null, exitCode: null, changes: null, isError: status === 'failed' }
    }
    case 'error':
      return { cat: 'error', code: null, message: data.message }
    case 'assistant/message': {
      const text: unknown = Array.isArray(data.content) ? data.content[0]?.text : undefined
      return typeof text === 'string' && text ? finalReplyEvent('', text, data.final === true).display : undefined
    }
  }
}
