/**
 * 助理命令契约：名单、开放面和浏览器可传的参数只在这里登记。
 * 守护的命令表、控制台 HTTP 白名单都由这张表得出；助理命令不进入 MCP 工具列表。
 */
/**
 * 开放面。
 * - console：浏览器经控制台可用，也可走 operator CLI；args 是浏览器能传的全部参数。
 * - local：只给主节点本机的控制台进程用（语音桥），不跨节点转发。
 */
type AssistantCommandSpec = { readonly surface: 'console'; readonly args: readonly string[] } | { readonly surface: 'local' }

export const ASSISTANT_COMMANDS = {
  'assistant.voice.open': { surface: 'local' },
  'assistant.voice.tool': { surface: 'local' },
  'assistant.voice.board': { surface: 'local' },
  'assistant.voice.record': { surface: 'local' },
  'assistant.turn': { surface: 'console', args: ['text', 'attachments'] },
  'assistant.turn.stop': { surface: 'console', args: ['turnId'] },
  'assistant.upload': { surface: 'console', args: ['uploadId', 'name', 'size', 'offset', 'data'] },
  'assistant.file': { surface: 'console', args: ['turnId', 'fileId', 'offset'] },
  'assistant.view': { surface: 'console', args: ['before', 'since', 'page', 'outcome', 'level', 'panel', 'id'] },
  'assistant.answer': { surface: 'console', args: ['actionId', 'answers'] },
  'assistant.work.stop': { surface: 'console', args: ['workId'] },
  'assistant.memo': { surface: 'console', args: ['kind', 'id', 'title', 'detail', 'urgency', 'due_at', 'remind_at', 'expires_at', 'status', 'note'] },
  'assistant.schedule': { surface: 'console', args: ['op', 'id', 'title', 'rrule', 'text'] },
  'assistant.settings': { surface: 'console', args: ['changes', 'restore'] },
} as const satisfies Record<string, AssistantCommandSpec>

type Commands = typeof ASSISTANT_COMMANDS
export type AssistantMethod = keyof Commands
/** 浏览器能调用的命令。 */
export type AssistantConsoleMethod = { [M in AssistantMethod]: Commands[M]['surface'] extends 'console' ? M : never }[AssistantMethod]

export const ASSISTANT_METHODS = Object.keys(ASSISTANT_COMMANDS) as AssistantMethod[]
export const isAssistantConsoleMethod = (method: unknown): method is AssistantConsoleMethod =>
  typeof method === 'string' && Object.hasOwn(ASSISTANT_COMMANDS, method) && ASSISTANT_COMMANDS[method as AssistantMethod].surface === 'console'

/** assistant.view 的取值范围。process 是一轮对话的处理过程，options 是设置页的可选项，其余是面板。 */
export const ASSISTANT_PANELS = ['inbox', 'todos', 'notes', 'patrol', 'settings', 'logs'] as const
/** 按编号读单条记录的取值。 */
export const ASSISTANT_RECORD_PANELS = ['inbox', 'process'] as const
export const ASSISTANT_VIEW_PANELS = [...ASSISTANT_PANELS, 'process', 'options'] as const
export const ASSISTANT_OUTCOMES = ['done', 'failed', 'canceled'] as const
export const ASSISTANT_LOG_LEVELS = ['error', 'warn', 'info'] as const
