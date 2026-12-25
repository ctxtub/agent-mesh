/** agent-mesh 命令行入口。每组子命令有自己的处理函数，这里只负责解析、连接和打印结果。 */

import { connect } from '@agent-mesh/infra/ipc'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import { commandWords, hoistGlobals, parse } from './args.ts'
import { assistant } from './assistant.ts'
import { job, notice, notify } from './automation.ts'
import { helpFor } from './help.ts'
import { mcpLib, settings, skill } from './library.ts'
import { checkConfig, installSkill, mcpRun, servePublic, shellGate, start, web } from './local.ts'
import { type CliCall, type CliGroup, type CliIO, type CliRequest, exitCode } from './request.ts'
import { createBridgeCommand, credentials, serveHostMcp } from './session.ts'
import { shell, splitExec } from './shell.ts'
import { agents, approval, channel, models, policy, quota, run, scheduler, task } from './tasks.ts'

const whoami: CliGroup = ({ action, flags, io }) => {
  ensure(!action, 'Unknown command')
  return async ({ identity, command }) => {
    const { agentId, scopeId, daemon } = await command('session.info')
    const { auth, connectorId, credentialFile } = identity
    const info = { role: auth.role, ...(connectorId ? { connectorId } : {}), agentId, scopeId, daemon, credentialFile }
    io.out(JSON.stringify(info, null, flags.json ? 0 : 2))
    return 0
  }
}
const doctor: CliGroup = ({ action }) => {
  ensure(!action, 'Unknown command')
  return { method: 'doctor' }
}
const credential: CliGroup = ({ action, ref }) => {
  if (action === 'list' && !ref) return { method: 'credential.list' }
  ensure(action === 'rotate' && ref, 'Use credential list or credential rotate AGENT')
  return { method: 'credential.rotate', args: { agent: ref } }
}

const GROUPS: Readonly<Record<string, CliGroup>> = {
  whoami,
  doctor,
  credential,
  agents,
  models,
  channel,
  quota,
  scheduler,
  policy,
  run,
  task,
  approval,
  job,
  notify,
  notice,
  assistant,
  skill,
  'mcp-lib': mcpLib,
  settings,
  shell,
}

/** 不连守护的子命令；返回 undefined 时交给 GROUPS 里的同名命令。 */
const LOCAL: Readonly<Record<string, (call: CliCall) => Promise<number> | number | undefined>> = {
  start({ action, flags: f, io }) {
    ensure(!action && f.config, 'start requires --config')
    return start(f.config, io.out)
  },
  web({ action, flags: f, io }) {
    ensure(!action && f.config, 'web requires --config')
    return web(f, io.out)
  },
  config({ action, ref, flags: f, io }) {
    ensure(action === 'check', 'Unknown command')
    ensure(!ref && f.config, 'config check requires --config')
    return checkConfig(f.config, io.out)
  },
  mcp: ({ flags }) => serveHostMcp(flags),
  'mcp-run'({ action, ref, flags }) {
    ensure(action && !ref, 'mcp-run requires a NAME')
    return mcpRun(action as string, flags)
  },
  'mcp-public'({ action, ref, flags: f, io }) {
    ensure(action && !ref && f.config, 'mcp-public requires a NAME and --config')
    return servePublic(action as string, f, io.out)
  },
  'shell-gate': ({ flags }) => shellGate(flags),
  skill: ({ action, flags: f, io }) => (action === 'install' ? installSkill(f.directory, io.out) : undefined),
}
const lookup = <T>(table: Readonly<Record<string, T>>, name = '') => (Object.hasOwn(table, name) ? table[name] : undefined)

/** 输出与标准输入可注入，测试直接调用。 */
export async function main(args: string[] = process.argv.slice(2), overrides: Partial<CliIO> = {}): Promise<number> {
  process.title = 'Agent Mesh'
  const io: CliIO = { out: (line) => console.log(line), write: (text) => void process.stdout.write(text), stdin: process.stdin, ...overrides }
  if (args[0] === '--version') {
    io.out(PRODUCT_VERSION)
    return 0
  }
  const help = await helpFor(args)
  if (help !== undefined) {
    io.out(help)
    return 0
  }
  const { argv, exec } = splitExec(hoistGlobals(args))
  const [group] = commandWords(argv)
  const local = lookup(LOCAL, group)
  const handler = lookup(GROUPS, group)
  const plugin = local || handler ? undefined : (await import('./daemon.ts')).pluginCli(group)
  const { flags, positionals } = parse(argv, plugin?.options)
  const [, action, ref, extra] = positionals
  const wide = (group === 'task' && action === 'push') || (group === 'shell' && ['exec', 'push', 'pull'].includes(action))
  ensure(positionals.length <= (wide ? 4 : 3), 'Too many positional arguments')
  if (plugin) return plugin.run(positionals.slice(1), flags)
  const call: CliCall = { action, ref, extra, flags, io, exec }

  const done = local?.(call)
  if (done !== undefined) return done
  if (!handler) throw new MeshError(-32602, 'Unknown command')
  ensure(!flags.provider || flags.model, '--provider requires --model')
  ensure(flags.effort === undefined || flags.model, '--effort requires --model')
  ensure(!flags.model || group === 'run' || (group === 'task' && action === 'send'), '--model is only accepted when sending a new task')

  const work = await handler(call)
  const identity = credentials(flags)
  const peer = await connect(identity.socket, identity.auth)
  try {
    const command = createBridgeCommand(() => peer, { role: identity.auth.role, agentId: identity.agentId })
    if (typeof work === 'function') return await work({ identity, command })
    const { method, args: params, timeoutMs }: CliRequest = work
    const result = await command(method, params, timeoutMs)
    io.out(JSON.stringify(result, null, flags.json ? 0 : 2))
    return exitCode(result, method)
  } finally {
    peer.close()
  }
}
