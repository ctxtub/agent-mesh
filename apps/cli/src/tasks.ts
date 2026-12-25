/** 委派与模型：agents、models、run、task、approval，以及额度、目录和调度策略。 */
import { readFileSync } from 'node:fs'
import { sleep } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError } from '@agent-mesh/kernel/errors'
import { defined, type Flags, milliseconds, stepArgs } from './args.ts'
import { type CliGroup, type CliRequest, exitCode } from './request.ts'

/** 等待类命令的请求预算比等待时长多留 30 秒。 */
const budget = (waitMs: number) => Math.max(70000, waitMs + 30000)

/** --text 或 --input FILE（- 为标准输入）。 */
export const textOf = (f: Flags): string | undefined => (f.input !== undefined ? readFileSync(f.input === '-' ? 0 : f.input, 'utf8') : f.text)

function modelOf(f: Flags): Flags {
  if (!f.model) return {}
  return { model: { id: f.model, ...(f.provider ? { provider: f.provider } : {}), ...(f.effort !== undefined ? { effort: f.effort } : {}) } }
}

function only(action: string, method: string): CliGroup {
  return (call) => {
    ensure(call.action === action && !call.ref, 'Unknown command')
    return { method }
  }
}
export const agents = only('list', 'agents.list')
export const quota = only('list', 'quota.list')
export const scheduler = only('policy', 'scheduler.policy')

export const channel: CliGroup = ({ action }) => {
  ensure(action === 'list' || action === 'sync', 'Unknown command')
  return { method: `channel.${action}` }
}
export const models: CliGroup = ({ action, flags }) => {
  ensure(action === 'list', 'Unknown command')
  return { method: 'models.list', args: { to: flags.to } }
}
export const approval: CliGroup = ({ action, ref, flags }) => {
  ensure(action === 'respond', 'Unknown command')
  return { method: 'approval.respond', args: { ref, approvalId: flags['approval-id'], decision: flags.decision } }
}

/** 公共调度策略；写操作要求 operator 凭据。 */
export const policy: CliGroup = ({ action, ref, flags: f }) => {
  if ((action === 'show' || action === 'history') && !ref) return { method: `policy.${action}` }
  if (action === 'set' && !ref) {
    ensure(f['admin-file'] !== undefined, 'policy set requires --admin-file')
    ensure(f.file !== undefined, 'policy set requires --file')
    return { method: 'policy.set', args: defined({ policy: JSON.parse(readFileSync(f.file, 'utf8')), note: f.note }) }
  }
  if (action === 'rollback') {
    ensure(f['admin-file'] !== undefined, 'policy rollback requires --admin-file')
    ensure(ref !== undefined, 'policy rollback requires a VERSION')
    return { method: 'policy.rollback', args: { version: integer(Number(ref), 0, 1, Number.MAX_SAFE_INTEGER) } }
  }
  throw new MeshError(-32602, 'Unknown policy command')
}

/** 以 operator 身份向本机 Agent 派一个任务。 */
export const run: CliGroup = ({ action, flags: f, io }) => {
  const waitMs = milliseconds(f.wait, 1000)
  const text = textOf(f)
  return async ({ identity, command }) => {
    ensure(identity.auth.role === 'operator' && !action, 'run is an operator root invocation')
    const { agents } = await command('agents.list')
    const agent = agents.find((a: Flags) => !a.remote && (a.agentRef?.agentId === f.agent || a.agentId?.endsWith(`/${f.agent}`)))
    ensure(agent, 'Unknown local agent')
    const args = { to: agent.ref, text, ...modelOf(f), ...(f.conversation ? { conversation: f.conversation } : {}), waitMs }
    const result = await command('task.send', args, budget(waitMs))
    io.out(JSON.stringify(result, null, f.json ? 0 : 2))
    return exitCode(result, 'task.send')
  }
}

export const task: CliGroup = ({ action, ref, extra, flags: f, io }) => {
  switch (action) {
    case 'push':
      ensure(['endpoint', 'create', 'get', 'list', 'delete'].includes(ref as string), 'Unknown push command')
      return { method: `task.push.${ref}`, args: { ref: extra, ...(f.id ? { id: f.id } : {}) } }
    case 'send': {
      const waitMs = milliseconds(f.wait, 1000)
      const args = {
        to: f.to,
        text: textOf(f),
        ...modelOf(f),
        ...(f['dry-run'] ? { dryRun: true } : {}),
        ...(f.decision ? { decision: f.decision } : {}),
        ...(f.conversation ? { conversation: f.conversation } : {}),
        waitMs,
      }
      return { method: 'task.send', args, timeoutMs: budget(waitMs) }
    }
    case 'input': {
      const waitMs = milliseconds(f.wait, 1000)
      return { method: 'task.input', args: { ref, text: textOf(f), waitMs }, timeoutMs: budget(waitMs) }
    }
    case 'get':
      ensure(!(f.refresh && f['no-refresh']), 'Choose --refresh or --no-refresh')
      return { method: 'task.get', args: { ref, ...stepArgs(f), refresh: !f['no-refresh'], ...(f.compact ? { compact: true } : {}) } }
    case 'wait': {
      const timeoutMs = milliseconds(f.timeout, 30000)
      return { method: 'task.wait', args: { ref, ...stepArgs(f), timeoutMs, ...(f.compact ? { compact: true } : {}) }, timeoutMs: budget(timeoutMs) }
    }
    case 'cancel':
      return { method: 'task.cancel', args: { ref } }
    case 'list':
      return listTasks(f)
    case 'request-input':
      return { method: 'task.request_input', args: { question: f.question } }
    case 'events':
      return async ({ command }) => {
        for (let cursor = Number(f.cursor ?? 0); ; ) {
          const result = await command('task.events', { ref, cursor })
          for (const event of result.events) io.out(JSON.stringify(event))
          cursor = result.nextCursor
          if (result.disposition !== 'pending') return exitCode(result, 'task.events')
          await sleep(100)
        }
      }
    default:
      throw new MeshError(-32602, 'Unknown task command')
  }
}

function listTasks(f: Flags): CliRequest {
  const args: Flags = {}
  for (const key of ['limit', 'cursor']) {
    if (f[key] === undefined) continue
    ensure(/^\d+$/.test(f[key]) && Number.isSafeInteger(Number(f[key])), `--${key} requires a non-negative safe integer`)
    args[key] = Number(f[key])
  }
  if (f.state !== undefined) args.state = f.state
  return { method: 'task.list', args }
}
