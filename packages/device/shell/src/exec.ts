/** 一次执行的参数和结果。本机执行、远程执行和传文件都用这里的形状。 */
import { ensure, integer, object, str } from '@agent-mesh/kernel/errors'
import type { ShellContext } from './context.ts'
import type { RunOptions, RunResult } from './io/run.ts'

type Loose = Record<string, any>

/** 默认收回的输出上限；错误输出固定用它。 */
export const SHELL_OUTPUT_BUDGET = 65536
/** 标准输入上限（2 MiB）。 */
const SHELL_STDIN_MAX = 2097152

/** 执行时允许带的环境变量：只有显示、区域和 CI 一类无害的。 */
const EXEC_ENV_ALLOW: ReadonlySet<string> = new Set([
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'FORCE_COLOR',
  'CI',
  'DEBIAN_FRONTEND',
  'GIT_TERMINAL_PROMPT',
  'EDITOR',
  'VISUAL',
  'PAGER',
])
/** 白名单以后再扩，这些能劫持 ssh、加载器或 shell 行为的变量也不放行。 */
const EXEC_ENV_DENY =
  /^(?:SSH_.*|LD_.*|DYLD_.*|PATH|IFS|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|PS[1-4]|PROMPT_COMMAND|HOME|USER|LOGNAME|SHELL|TERMINFO(?:_DIRS)?|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|PERL5LIB|PERL5OPT|RUBYLIB|RUBYOPT|CLASSPATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS)$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

const sanitizeExecEnv = (input: unknown): Record<string, string> => {
  if (input === undefined) return {}
  ensure(object(input), 'env must be an object')
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    ensure(ENV_KEY_RE.test(key) && !EXEC_ENV_DENY.test(key) && EXEC_ENV_ALLOW.has(key), `env key is not allowed: ${key}`, -32602, 'ENV_NOT_ALLOWED')
    ensure(typeof value === 'string' && value.length <= 4096 && !value.includes('\0'), `env value is invalid: ${key}`)
    out[key] = value as string
  }
  return out
}

/** 单引号转义，任意字符串都能安全放进 sh 命令行。 */
export const quoteSh = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** 要执行什么、在哪里执行、收多少输出。 */
export interface ExecJob {
  /** 目标的路由键；本机是 SELF_KEY。 */
  target: string
  caller: string
  /** 传文件用的，不和命令挤在一条连接上。 */
  bulk?: boolean
  command: string
  cwd?: string
  env?: Record<string, string>
  timeoutMs: number
  maxOutputBytes: number
  stdin?: Buffer
  stdinFile?: string
  stdoutFile?: string
  signal?: AbortSignal
}

/** disconnected 是执行途中 SSH 连接断了，killed 是被 `shell kill` 终止。只有 exited 有退出码。 */
export type ExitReason = 'exited' | 'signaled' | 'timeout' | 'canceled' | 'killed' | 'disconnected'

export interface ExecOutcome extends Omit<RunResult, 'code' | 'signal' | 'timedOut' | 'canceled'> {
  sessionId: string
  exitCode: number | null
  exitReason: ExitReason
  durationMs: number
  timings: Loose
}

/** 交给 shell 的完整命令行：先进目录、设环境变量，再执行。 */
export const commandLine = ({ command, cwd, env }: Pick<ExecJob, 'command' | 'cwd' | 'env'>): string => {
  const vars = Object.entries(env ?? {})
  return [
    ...(cwd === undefined ? [] : [`cd ${quoteSh(cwd)}`]),
    ...(vars.length ? [`export ${vars.map(([k, v]) => `${k}=${quoteSh(v)}`).join(' ')}`] : []),
    command,
  ].join(' && ')
}

/** 执行的时限、输出上限和输入输出流。 */
export const runLimits = (job: ExecJob): Pick<RunOptions, 'timeoutMs' | 'capBytes' | 'capErrBytes' | 'stdin' | 'stdinFile' | 'stdoutFile' | 'signal'> => ({
  timeoutMs: job.timeoutMs,
  capBytes: job.maxOutputBytes,
  capErrBytes: SHELL_OUTPUT_BUDGET,
  stdin: job.stdin,
  stdinFile: job.stdinFile,
  stdoutFile: job.stdoutFile,
  signal: job.signal,
})

export const exitReasonOf = (run: RunResult): ExitReason => (run.timedOut ? 'timeout' : run.canceled ? 'canceled' : run.signal ? 'signaled' : 'exited')

export const outcomeOf = (sessionId: string, run: RunResult, exitReason: ExitReason, durationMs: number, timings: Loose): ExecOutcome => {
  const { code, signal: _signal, timedOut: _timedOut, canceled: _canceled, ...streams } = run
  return { ...streams, sessionId, exitCode: exitReason === 'exited' ? code : null, exitReason, durationMs, timings }
}

/** 校验 shell.exec 的参数。 */
export function execJob(context: ShellContext, scope: Loose, args: Loose, signal?: AbortSignal): ExecJob {
  const to = str(args.to, 'to', 128)
  const command = str(args.command, 'command', 32768)
  const timeoutMs = integer(args.timeoutMs as number | undefined, 60000, 1000, 600000)
  const maxOutputBytes = integer(args.maxOutputBytes as number | undefined, SHELL_OUTPUT_BUDGET, 1024, 2097152)
  let stdin: Buffer | undefined
  if (args.stdin !== undefined) {
    ensure(typeof args.stdin === 'string', 'stdin must be base64', -32602)
    const clean = args.stdin.replace(/\s+/g, '')
    ensure(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(clean), 'stdin must be base64', -32602)
    stdin = Buffer.from(clean, 'base64')
    ensure(stdin.length <= SHELL_STDIN_MAX, 'stdin exceeds 2 MiB', -32602)
  }
  const cwd = args.cwd === undefined ? undefined : str(args.cwd, 'cwd', 1024)
  const env = sanitizeExecEnv(args.env)
  const caller = context.callerOf(scope)
  return { target: context.peerKeyFor(to), caller, command, cwd, env, timeoutMs, maxOutputBytes, stdin, signal }
}

/** shell.exec 返回给调用方的结果；远端退出码只出现在这里，不当作工具报错。 */
export const execReply = (
  { sessionId, exitCode, exitReason, stdout, stderr, truncatedStdout, truncatedStderr, durationMs, timings }: ExecOutcome,
  args: Loose,
) => ({
  sessionId,
  exitCode,
  stdout,
  stderr,
  truncated: { stdout: truncatedStdout, stderr: truncatedStderr },
  durationMs,
  exitReason,
  ...(args.timings === true ? { timings } : {}),
})
