/** 产品工具契约：CLI、MCP tools/list 与 tools.json（scripts/gen-tools.ts 生成）都由这里得出。 */
import { type Static, type TSchema, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

const text = (description: string) => Type.String({ description })
export type NoticeChannelState = 'sent' | 'delivered' | 'failed' | 'unknown' | 'not_requested'
/** 通知的投递回执（notice.list / notice.read 的 channels），键是渠道 id；助理直推本人的那个渠道也记在这里。 */
export type NoticeChannels = Partial<Record<string, NoticeChannelState>>

type Properties = Record<string, TSchema>

/** 单个工具定义的对外形状。 */
const ToolDefinitionSchema = Type.Object({
  name: Type.String(),
  method: Type.String(),
  description: Type.String(),
  inputSchema: Type.Object({
    type: Type.Literal('object'),
    properties: Type.Record(Type.String(), Type.Unknown()),
    required: Type.Array(Type.String()),
    additionalProperties: Type.Boolean(),
  }),
  annotations: Type.Optional(Type.Object({ readOnlyHint: Type.Boolean() })),
})
export type ToolDefinition = Static<typeof ToolDefinitionSchema>

/** 只查不改的方法。宿主靠 readOnlyHint 决定要不要逐次询问用户。 */
const READ_ONLY = new Set([
  'scheduler.policy',
  'agents.list',
  'models.list',
  'task.get',
  'task.wait',
  'task.list',
  'skill.list',
  'skill.read',
  'mcp.list',
  'mcp.read',
  'settings.read',
])

/** 组装一个工具定义。参数用 TypeBox 声明，经 JSON 往返去掉它的 symbol 键，得到纯 JSON Schema。 */
const tool = (name: string, method: string, description: string, properties: Properties = {}, required: string[] = []): ToolDefinition => ({
  name,
  method,
  description,
  inputSchema: { type: 'object', properties: JSON.parse(JSON.stringify(properties)), required, additionalProperties: false },
  ...(READ_ONLY.has(method) ? { annotations: { readOnlyHint: true } } : {}),
})

export const TASK_LIST_STATES = ['pending', 'completed', 'failed', 'canceled', 'uncertain', 'input-required', 'auth-required']

const stepParams = {
  steps: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1 }), Type.Literal('all')], { description: 'Execution progress: latest N rows, or all for forward pagination.' }),
  ),
  after: Type.Optional(Type.Integer({ minimum: 0, description: 'Sequence cursor; only valid with steps: all.' })),
  raw: Type.Optional(Type.Boolean({ description: 'Include native data only when diagnosing display mappings.' })),
}

const DETAILS = Type.Boolean({ description: 'Also return versions (history) and distributions (install status per host)' })

export const TOOLS: ToolDefinition[] = [
  tool(
    'agent_mesh_dispatch_policy',
    'scheduler.policy',
    '读取公共调度策略（全网一份、主节点权威维护，从节点读同步缓存）及各可派发 Agent 已安装的技能名。用户要求自己选目标时先读它；to: "auto" 失败时把原因告诉用户，不据此自行改派。只读，无参数，不返回密钥和接口地址；返回含 version/updatedAt/source/syncedAt（策略版本与同步来源）。策略里 agents 的键 `*/agentId` 是所有设备上该 Agent 的共用条目，精确键 `节点/agentId` 只按字段覆盖共用条目，没写的字段沿用共用条目。',
  ),
  tool(
    'agent_mesh_agents_list',
    'agents.list',
    "List authorized Agents with their Mesh identity, observed availability, capabilities and optional host identifier, plus self: the caller's own node and Agent ref (the caller is usually not in the list). Remote status is periodically synchronized; ready means the host reports that it can accept tasks.",
  ),
  tool(
    'agent_mesh_models_list',
    'models.list',
    'Read the target host configured models. Re-query before selecting a model for each new task. A host-cache source includes catalog freshness when available. default:true marks a known default; listing does not test availability. Each model’s efforts and defaultEffort are reported by the host.',
    { to: text('node/agent') },
    ['to'],
  ),
  tool(
    'agent_mesh_task_send',
    'task.send',
    'Delegate a new task. Default to to:"auto"; use a specific target only when the user names it. Save taskRef/delegationRef. Pending is not success. With to:"auto" the target is unknown until the scheduler decides. If the brief or your preparation depends on the target machine (files to push, a worktree to create, absolute paths, platform-specific commands), first call with dryRun:true, prepare on the returned node, then call again with to:"auto" and decision:<decisionRef>. Otherwise send directly.',
    {
      to: text(
        '"auto" (default) or "auto:<prefix>" lets the scheduler choose device, agent, model and reasoning effort; use node/agent only when the user names the target',
      ),
      dryRun: Type.Boolean({
        description:
          'With auto only: decide without dispatching; returns decisionRef and schedulerDecision (target, node, platform, agent, model, effort, reason; effort null means the host default).',
      }),
      decision: text('decisionRef from a dryRun; dispatches exactly that decision. Single use, expires in 30 minutes, same sender only.'),
      text: text('Task description'),
      conversation: text('Optional local conversation handle'),
      model: Type.Object(
        {
          id: text('Host configured model id'),
          provider: Type.Optional(text('Required when the target host requires a provider')),
          effort: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 64,
              description: "Optional reasoning effort; must be one of the model's efforts from agent_mesh_models_list",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 600000 })),
    },
    ['to', 'text'],
  ),
  tool(
    'agent_mesh_task_get',
    'task.get',
    'Query the target task; errors are returned directly. Set refresh:false to read the local record, including uncertain dispatches. Set compact:true to omit history and artifacts; the final reply is kept as task.reply. Use steps for execution progress; raw only diagnoses mappings.',
    { ...stepParams, ref: text('taskRef or delegationRef'), refresh: Type.Optional(Type.Boolean()), compact: Type.Optional(Type.Boolean()) },
    ['ref'],
  ),
  tool(
    'agent_mesh_task_input',
    'task.input',
    'Answer a task waiting for input, or add instructions to the same running task when the receiving Agent supports steer.',
    { ref: text('taskRef'), text: text('Additional input'), waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 600000 })) },
    ['ref', 'text'],
  ),
  tool(
    'agent_mesh_approval_respond',
    'approval.respond',
    'Decide a pending host operation approval for your delegated task. Inspect task.metadata.approval and the original user authorization. This is not task completion; wait/get the host final result afterward. The request grant describes the exact approval scope.',
    { ref: text('taskRef'), approvalId: text('Exact pending approval id'), decision: Type.String({ enum: ['approve', 'decline'] }) },
    ['ref', 'approvalId', 'decision'],
  ),
  tool('agent_mesh_task_cancel', 'task.cancel', 'Request execution cancellation; does not roll back side effects.', { ref: text('taskRef') }, ['ref']),
  tool(
    'agent_mesh_task_wait',
    'task.wait',
    'Wait for an existing task. Timeout does not cancel or resubmit. Max timeout is 600s; compact:true is recommended for long tasks. Use steps for execution progress; raw only diagnoses mappings.',
    {
      ref: text('taskRef'),
      ...stepParams,
      timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 600000 })),
      compact: Type.Optional(Type.Boolean()),
    },
    ['ref'],
  ),
  tool(
    'agent_mesh_task_list',
    'task.list',
    'List the tasks you have delegated, most recently active first, with state and a reply excerpt. Use it to find a lost taskRef or to check for results that arrived later; read the full result with agent_mesh_task_get.',
    {
      state: Type.Optional(Type.String({ enum: [...TASK_LIST_STATES], description: 'Only tasks in this state' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 20 })),
      cursor: Type.Optional(Type.Integer({ minimum: 0, description: 'nextCursor from the previous page' })),
    },
  ),
  tool(
    'agent_mesh_skill_list',
    'skill.list',
    'List shared skill packages on this node (name, description, version, size, updated). Environment requirements are stated inside each SKILL.md. Install status per host is returned only with details:true.',
    { details: Type.Optional(Type.Boolean({ description: 'Also return distributions: where each skill is installed and its status' })) },
    [],
  ),
  tool(
    'agent_mesh_skill_read',
    'skill.read',
    'Read one shared skill package: returns the full SKILL.md inline (including its environment requirements), the package path and the file list; open scripts and references with native file tools. On a node that does not host the library, file contents are returned inline. Version history and install status are returned only with details:true.',
    {
      ref: Type.Optional(text('Skill name or the ref returned by skill_list; provide either ref or name')),
      name: Type.Optional(text('Skill package name; provide either name or ref')),
      version: Type.Optional(text('Optional SemVer version to read; defaults to currentVersion')),
      details: Type.Optional(DETAILS),
    },
    [],
  ),
  tool(
    'agent_mesh_skill_update',
    'skill.update',
    'Create, replace or delete a shared skill package by name (lowercase slug); replacing keeps the ref stable. Provide exactly one payload: text (the SKILL.md body) or sourcePath (an absolute local package directory containing SKILL.md, or a SKILL.md file); or delete:true to remove the package. Follow the standard skill package structure. Scope tags default to all nodes and agents; write them only to exclude targets. Newly added scope tags are validated against known nodes and agents; a rejection lists the valid forms.',
    {
      name: text('Unique skill name (lowercase slug)'),
      description: Type.Optional(text('Short summary shown in listings; defaults to the SKILL.md frontmatter description, then the existing package')),
      version: Type.Optional(
        text(
          'Optional SemVer version (e.g. 1.0.0); defaults to the SKILL.md frontmatter version, and auto-increments patch when that is missing or equals the current version',
        ),
      ),
      meshIds: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Target node scope tags (agentMesh-meshId), e.g. ["*"] or ["mac-primary"]; omit = all nodes, write only to exclude; defaults to SKILL.md frontmatter, then the existing package',
        }),
      ),
      agentIds: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Target agentId scope tags (agentMesh-agentId), e.g. ["*"] or ["mac/agent-a","cloud/agent-b"]; omit = all agents, write only to exclude; defaults to SKILL.md frontmatter, then the existing package',
        }),
      ),
      text: Type.Optional(text('Inline SKILL.md body')),
      sourcePath: Type.Optional(text('Absolute local package directory or SKILL.md file')),
      delete: Type.Optional(Type.Boolean({ description: 'Remove the package' })),
    },
    ['name'],
  ),
  tool(
    'agent_mesh_skill_rollback',
    'skill.rollback',
    'Roll back a shared skill package to a previously published SemVer version.',
    { name: text('Skill name (lowercase slug)'), version: text('Target SemVer version to roll back to') },
    ['name', 'version'],
  ),
  tool(
    'agent_mesh_mcp_list',
    'mcp.list',
    'List shared MCP definitions and the built-in Mesh bridge. Install status per host is returned only with details:true.',
    { details: Type.Optional(Type.Boolean({ description: 'Also return distributions: where each MCP is installed and its status' })) },
    [],
  ),
  tool(
    'agent_mesh_mcp_read',
    'mcp.read',
    'Read an MCP definition and its cached tools by name or ref. Shared definitions support historical versions. Version history and install status are returned only with details:true.',
    {
      ref: Type.Optional(text('MCP name or ref from the list; provide either ref or name')),
      name: Type.Optional(text('MCP name; provide either name or ref')),
      version: Type.Optional(text('Optional SemVer version')),
      details: Type.Optional(DETAILS),
    },
    [],
  ),
  tool(
    'agent_mesh_mcp_update',
    'mcp.update',
    'Create, replace or delete an MCP package. Supply text (mcp.json), sourcePath (absolute path to a package with mcp.json and optional .env) or delete:true. auth is none (default), env or oauth. env and oauth MCPs are relayed through the primary node, which keeps the credentials. Put secrets in .env and reference them as ${NAME}; an oauth MCP needs an operator login before use. Limit a third-party account to named agents with agentIds.',
    {
      name: text('MCP name (lowercase slug)'),
      description: Type.Optional(text('Short summary shown in listings')),
      version: Type.Optional(text('Optional SemVer version')),
      meshIds: Type.Optional(Type.Array(Type.String(), { description: 'Target node scope tags' })),
      agentIds: Type.Optional(Type.Array(Type.String(), { description: 'Target agent scope tags' })),
      text: Type.Optional(text('Inline mcp.json')),
      sourcePath: Type.Optional(text('Absolute package directory or mcp.json path')),
      delete: Type.Optional(Type.Boolean({ description: 'Remove the package' })),
    },
    ['name'],
  ),
  tool(
    'agent_mesh_mcp_rollback',
    'mcp.rollback',
    'Roll back a shared MCP package to a published SemVer version.',
    { name: text('MCP name'), version: text('Target SemVer version') },
    ['name', 'version'],
  ),
  tool(
    'agent_mesh_settings_read',
    'settings.read',
    'Read the shared global Markdown instructions. Version history and install status for configured Agents are returned only with details:true.',
    {
      version: Type.Optional(text('Optional historical SemVer version')),
      details: Type.Optional(Type.Boolean({ description: 'Also return versions (history) and installations (status per host)' })),
    },
    [],
  ),
  tool(
    'agent_mesh_settings_update',
    'settings.update',
    'Publish global Markdown instructions to the shared library or remove them. Use text or delete:true. Managed sections are distributed only to configured targets.',
    {
      text: Type.Optional(text('Markdown body without frontmatter or Mesh marker lines')),
      version: Type.Optional(text('Optional new SemVer version')),
      meshIds: Type.Optional(Type.Array(Type.String(), { description: 'Target node scope tags' })),
      agentIds: Type.Optional(Type.Array(Type.String(), { description: 'Target agent scope tags' })),
      delete: Type.Optional(Type.Boolean({ description: 'Delete the global settings and version history' })),
    },
    [],
  ),
  tool(
    'agent_mesh_settings_rollback',
    'settings.rollback',
    'Roll back global settings to a published SemVer version.',
    { version: text('Target SemVer version') },
    ['version'],
  ),
  tool(
    'agent_mesh_notify_user',
    'notify.send',
    '用当前宿主身份给用户发一条通知：发到通知群，同时存入用户的助理收件箱；来源自动写明，正文不用自报身份。被委派的任务直接在回复里交回结果，除非任务明确要求，不用它另行通知用户。重试时沿用同一 dedupeKey 和内容。返回的 channels 是各渠道的投递状态，unknown 时不要换键补发。',
    {
      title: Type.String({ minLength: 1, maxLength: 60, description: '通知标题' }),
      text: Type.String({ minLength: 1, maxLength: 4000, description: '通知正文' }),
      urgency: Type.Optional(
        Type.String({ enum: ['normal', 'urgent'], default: 'normal', description: 'urgent 会由助理马上在个人对话里告诉用户，只用于需要用户马上处理的事' }),
      ),
      format: Type.Optional(
        Type.String({ enum: ['plain', 'markdown'], default: 'markdown', description: '正文怎么显示：markdown 按排版显示，plain 原样显示命令输出或日志' }),
      ),
      dedupeKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$', description: '同一调用方的幂等键' })),
    },
    ['title', 'text'],
  ),
  tool(
    'agent_mesh_shell_exec',
    'shell.exec',
    'Run one bounded command on a Mesh node, including this one, and return the captured result: stdout (truncated at maxOutputBytes, default 64 KiB), stderr (truncated at 64 KiB), exitCode, exitReason and durationMs. exitReason is exited, signaled, timeout, canceled, killed or disconnected; exitCode is null unless it is exited. A non-zero exit is reported in the result, not as an MCP error. disconnected means the connection dropped while the command was running: it is never re-sent, so check the target before retrying. Optional stdin is passed as base64 (<= 2 MiB). Timeout is bounded to 600s. Visible and callable only by sessions whose agent config sets shellExec:true.',
    {
      to: text('Target node or node/agent'),
      command: text('Command line to execute'),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600000, description: 'Execution bound in ms; default 60000' })),
      cwd: Type.Optional(text('Absolute working directory on the target node')),
      env: Type.Optional(
        Type.Record(Type.String(), Type.String(), { description: 'Optional environment variables; only the domain whitelist of harmless keys is accepted' }),
      ),
      stdin: Type.Optional(text('Optional standard input for the command, encoded as base64 (decoded size <= 2 MiB)')),
      maxOutputBytes: Type.Optional(
        Type.Integer({
          minimum: 1024,
          maximum: 2097152,
          description: 'Maximum retained stdout size in bytes (1024..2097152, default 65536); stderr is fixed at 64 KiB',
        }),
      ),
      timings: Type.Optional(
        Type.Boolean({
          description: 'Include execution timings in the result: {keygenMs, certifyMs, masterMs, sshMs, totalMs, reused}, or {totalMs} on this node',
        }),
      ),
    },
    ['to', 'command'],
  ),
  tool(
    'agent_mesh_shell_transfer',
    'shell.transfer',
    "Byte-for-byte copy of one file between this node and another Mesh node (push or pull), suited for binary and large files. Streamed over SSH by this node's daemon, atomically overwriting the target after byte count matches and cleaning up temporary files on failure. local is read or written by this node's daemon; if the host runs in a private /tmp (e.g. systemd PrivateTmp), use a path visible to the daemon. Returns a transfer summary (transferId, direction, node, localPath, remotePath, bytes, durationMs). Timeout defaults to 10 minutes, max 1 hour. Visible and callable only by sessions whose agent config sets shellExec:true.",
    {
      to: text('Target node or node/agent'),
      direction: Type.String({
        enum: ['push', 'pull'],
        description: 'push: local file on this node -> remote; pull: remote file -> local file on this node',
      }),
      local: text("Absolute path on this node (read or written by this node's daemon)"),
      remote: text('Absolute path on the target node'),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 3600000, description: 'Transfer bound in ms; default 600000 (10m), max 3600000 (1h)' })),
    },
    ['to', 'direction', 'local', 'remote'],
  ),
]

/** 只对 shellExec:true 的会话暴露的工具方法。 */
export const SHELL_TOOL_METHODS: readonly string[] = Object.freeze(['shell.exec', 'shell.transfer'])

/** MCP initialize 返回的使用说明：这组工具做什么、从哪里开始、最容易弄错的两件事。细节在 agent-mesh 技能里。 */
export const MCP_INSTRUCTIONS = [
  'Agent Mesh 让你和其他设备、其他宿主上的 AI 助手协作：派任务、看进展、取结果，在其他节点上执行命令和传文件，查共享的技能、MCP 和全局设定。',
  '第一次使用先读技能 agent-mesh：agent_mesh_skill_read，name 填 agent-mesh。',
  '派任务默认写 to: "auto"，由公共调度策略选设备、助手和模型；用户点名时才写具体目标。',
  'pending 表示还在做，不是做完，用 agent_mesh_task_wait 或 agent_mesh_task_get 取结果。返回 uncertain 或中途断线时，先用 agent_mesh_task_list 或 agent_mesh_task_get 查清楚，不要重发。',
].join('\n')

/** 没传 timeoutMs 时，默认时长超过 60 秒的方法。 */
const DEFAULT_TIMEOUTS: Record<string, number> = { 'shell.transfer': 600000 }

/** 命令请求的 IPC 超时：执行或等待的上限加余量，至少 60 秒加余量。 */
export function commandRequestTimeout(method: string, args: Record<string, unknown>): number {
  const positive = (value: unknown, fallback = 0): number => (typeof value === 'number' && value > 0 ? value : fallback)
  return Math.max(positive(args.timeoutMs, DEFAULT_TIMEOUTS[method]), positive(args.waitMs), 60000) + 35000
}

const nonblank = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' })
const key = nonblank(128)
const prompt = nonblank(8192)
const strict = { additionalProperties: false }
const option = Type.Object({ id: key, label: nonblank(1024) }, strict)
const questionSchema = Type.Union([
  Type.Object(
    {
      id: key,
      kind: Type.Union([Type.Literal('single'), Type.Literal('multi')]),
      prompt,
      options: Type.Array(option, { minItems: 2, maxItems: 8 }),
      recommended: Type.Optional(key),
    },
    strict,
  ),
  Type.Object({ id: key, kind: Type.Union([Type.Literal('text'), Type.Literal('approval')]), prompt }, strict),
])
export type InputQuestion = Static<typeof questionSchema>
const questions = Type.Array(questionSchema, { minItems: 1, maxItems: 4 })
export function inputQuestions(args: Record<string, unknown>): InputQuestion[] {
  if ((args.question === undefined) === (args.questions === undefined)) throw Error('Provide exactly one of question or questions')
  if (args.question !== undefined) {
    if (!Value.Check(prompt, args.question)) throw Error('Invalid question')
    return [{ id: 'question', kind: 'text', prompt: args.question }]
  }
  const list = args.questions
  if (!Value.Check(questions, list) || new Set(list.map((q) => q.id)).size !== list.length) throw Error('Invalid or duplicate questions')
  for (const q of list)
    if ('options' in q) {
      const ids = new Set(q.options.map((o) => o.id))
      if (ids.size !== q.options.length || (q.recommended !== undefined && !ids.has(q.recommended))) throw Error('Invalid question options')
    }
  return list
}

/** 控制工具按会话能力分发，不进入普通 MCP 工具列表。 */
export const CONTROL_TOOL: ToolDefinition = tool(
  'agent_mesh_request_input',
  'task.request_input',
  'Ask the calling peer and immediately end this turn. Supply either question (plain text) or questions (1–4 unique ids). Use single/multi with 2–8 options, text or approval without options. This cannot grant host permissions. If the current Mesh message gives a turn handle, pass it as turn.',
  {
    question: prompt,
    questions,
    turn: Type.String({ minLength: 1, maxLength: 128, description: 'Turn handle given in the current Mesh message; omit when there is none' }),
  },
)
Object.assign(CONTROL_TOOL.inputSchema, { oneOf: [{ required: ['question'] }, { required: ['questions'] }] })

/** 一个宿主会话看得到的工具。远程执行按 Agent 配置开放，请求澄清看宿主有没有办法把问题交回去。 */
export const sessionTools = ({ shellExec, requestInput }: { shellExec: boolean; requestInput: boolean }): ToolDefinition[] => [
  ...TOOLS.filter(({ method }) => shellExec || !SHELL_TOOL_METHODS.includes(method)),
  ...(requestInput ? [CONTROL_TOOL] : []),
]

const PlainObject = Type.Object({})

/**
 * ref 等价别名表（按命令 method 登记）：skill.read 的 ref 等价于 skill_list 条目的 name。
 * 两键同传时 ref 优先，均缺省时报 Missing ref。
 */
const REF_ARG_ALIASES: Record<string, string> = { 'skill.read': 'name', 'mcp.read': 'name' }

/**
 * 工具实参门禁：只校验"是普通对象、必填键在场、无未登记键"，不校验值类型——
 * 值域校验属于各命令 handler 的职责。
 * REF_ARG_ALIASES 登记的读工具在 canonical ref 缺省时用别名键原地回填 input.ref，
 * 因此 handler 始终只读 ref；两键同传时 ref 优先，两者都缺时报 Missing ref。
 * 副作用：别名命中时原地补写 args.ref。失败方式：非对象 throw Error('Tool arguments must be an object')；
 *          缺必填（含 ref 与别名皆缺）throw Error(`Missing ${key}`)；未登记键 throw Error(`Unknown argument ${key}`)。
 *          三个文案是宿主可见契约，不可改。
 */
export function validateToolArgs(def: ToolDefinition, args: unknown): unknown {
  if (!Value.Check(PlainObject, args)) throw new Error('Tool arguments must be an object')
  const input = args as Record<string, unknown>
  const alias = REF_ARG_ALIASES[def.method]
  if (alias !== undefined && input.ref === undefined) {
    if (input[alias] === undefined) throw new Error('Missing ref')
    input.ref = input[alias]
  }
  for (const key of def.inputSchema.required) if (input[key] === undefined) throw new Error(`Missing ${key}`)
  for (const key of Object.keys(input))
    if (!Object.hasOwn(def.inputSchema.properties as Record<string, unknown>, key)) throw new Error(`Unknown argument ${key}`)
  if (def.method === 'task.request_input') {
    inputQuestions(input)
    if (input.turn !== undefined && !Value.Check(key, input.turn)) throw Error('Invalid turn')
  }
  return args
}
