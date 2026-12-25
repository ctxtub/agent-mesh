/** shell：交互终端、远程执行和传文件。 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensure, integer, MeshError } from '@agent-mesh/kernel/errors'
import { absolute, type Flags, milliseconds, readAll } from './args.ts'
import type { CliCall, CliGroup, CliRequest } from './request.ts'
import type { Command } from './session.ts'

/** 请求预算比命令超时多留 35 秒：对端超时 30 秒，再加 5 秒余量。 */
const MARGIN_MS = 35000
const STDIN_MAX = 2097152

/** POSIX 单词；不含特殊字符时原样保留，方便看。 */
const quoteSh = (value: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`)
/** `--` 之后只有一个参数时原样执行，多个参数逐个加引号。 */
export const shellCommand = (args: string[]): string => (args.length === 1 ? args[0] : args.map(quoteSh).join(' '))

export function parseTarget(target: string): { node: string; remotePath: string } {
  const colon = target.indexOf(':')
  ensure(colon > 0, 'Target must be in format NODE:REMOTE_ABS_PATH')
  const remotePath = target.slice(colon + 1)
  ensure(remotePath.startsWith('/'), 'Remote path must be absolute')
  return { node: target.slice(0, colon), remotePath }
}

/** 先取出 `shell exec` 的 `--` 之后和可重复的 --env，其余交给通用解析。 */
export function splitExec(argv: string[]): { argv: string[]; exec?: CliCall['exec'] } {
  if (argv[0] !== 'shell' || argv[1] !== 'exec') return { argv }
  const separator = argv.indexOf('--')
  const own = separator < 0 ? argv : argv.slice(0, separator)
  const rest: string[] = []
  const env: string[] = []
  for (let i = 0; i < own.length; i++) {
    if (own[i] !== '--env') {
      rest.push(own[i])
      continue
    }
    ensure(own[i + 1] !== undefined, 'Missing value for --env')
    env.push(own[++i])
  }
  return { argv: rest, exec: { argv: separator < 0 ? null : argv.slice(separator + 1), env } }
}

export const shell: CliGroup = (call) => {
  const { action, ref, extra, flags: f, io } = call
  switch (action) {
    case undefined:
      throw new MeshError(-32602, 'Unknown shell command')
    case 'sessions':
      return { method: 'shell.sessions' }
    case 'kill':
      ensure(ref, 'shell kill requires a SESSION_ID')
      return { method: 'shell.kill', args: { sessionId: ref } }
    case 'exec':
      return execRequest(call)
    case 'push':
      ensure(ref && extra, 'shell push requires LOCAL_FILE and NODE:REMOTE_ABS_PATH')
      return transfer('push', ref as string, extra as string, f, io.out)
    case 'pull':
      ensure(ref && extra, 'shell pull requires NODE:REMOTE_ABS_PATH and LOCAL_FILE')
      return transfer('pull', extra as string, ref as string, f, io.out)
    default:
      return ({ command }) => openShell(command, action, io.out)
  }
}

function transfer(direction: 'push' | 'pull', local: string, target: string, f: Flags, out: (line: string) => void) {
  const { node, remotePath } = parseTarget(target)
  const timeoutMs = milliseconds(f.timeout, 600000)
  const args = { to: node, direction, local: absolute(local), remote: remotePath, timeoutMs }
  return async ({ command }: { command: Command }) => {
    out(JSON.stringify(await command('shell.transfer', args, timeoutMs + MARGIN_MS)))
    return 0
  }
}

/** 命令的退出码只进结果 JSON 与审计，不影响本命令的退出码。 */
async function execRequest({ ref, extra, flags: f, io: { stdin }, exec }: CliCall): Promise<CliRequest> {
  const command = exec?.argv ? shellCommand(exec.argv) : extra
  ensure(ref, 'shell exec requires a NODE')
  ensure(typeof command === 'string' && command.trim().length > 0, 'shell exec requires a command after --')
  const args: Flags = { to: ref, command }
  if (f.timings) args.timings = true
  if (f.timeout !== undefined) args.timeoutMs = milliseconds(f.timeout, 60000)
  if (f.cwd !== undefined) args.cwd = f.cwd
  if (f['max-output'] !== undefined) {
    ensure(/^\d+$/.test(f['max-output']), '--max-output expects an integer between 1024 and 2097152')
    args.maxOutputBytes = integer(Number(f['max-output']), 65536, 1024, 2097152)
  }
  if (exec?.env.length)
    args.env = Object.fromEntries(
      exec.env.map((pair) => {
        const at = pair.indexOf('=')
        ensure(at > 0, '--env expects KEY=VALUE')
        return [pair.slice(0, at), pair.slice(at + 1)]
      }),
    )
  if (f.stdin) {
    ensure(!stdin.isTTY, '--stdin requires piped input')
    args.stdin = (await readAll(stdin, STDIN_MAX, 'stdin exceeds 2 MiB (use "shell push" for larger files)')).toString('base64')
  }
  return { method: 'shell.exec', args, timeoutMs: (args.timeoutMs ?? 60000) + MARGIN_MS }
}

/**
 * 交互终端：在 0700 临时目录生成一次性密钥，请目标节点签发证书后用系统 ssh 连接，
 * 结束时回报退出码并删除目录。私钥不离开本机。
 */
async function openShell(command: Command, target: string, out: (line: string) => void): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-shell-'))
  chmodSync(dir, 0o700)
  try {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-f', join(dir, 'id'), '-N', '', '-C', 'mesh-shell-session'])
    const publicKey = readFileSync(join(dir, 'id.pub'), 'utf8').trim()
    const issued = await command('shell.open', { to: target, publicKey })
    writeFileSync(join(dir, 'id-cert.pub'), `${issued.certificate}\n`, { mode: 0o600 })
    const host = issued.sshdPort === 22 ? issued.sshdHost : `[${issued.sshdHost}]:${issued.sshdPort}`
    writeFileSync(join(dir, 'known_hosts'), issued.hostPublicKey ? `${host} ${issued.hostPublicKey}\n` : '', { mode: 0o600 })
    const argv = [
      '-tt',
      '-i',
      join(dir, 'id'),
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      `CertificateFile=${join(dir, 'id-cert.pub')}`,
      '-o',
      `UserKnownHostsFile=${join(dir, 'known_hosts')}`,
      '-o',
      `StrictHostKeyChecking=${issued.hostPublicKey ? 'yes' : 'accept-new'}`,
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-p',
      String(issued.sshdPort),
      `${issued.unixUser}@${issued.sshdHost}`,
    ]
    const code = await new Promise<number>((res) => {
      const child = spawn('ssh', argv, { stdio: 'inherit' })
      child.on('error', () => res(255))
      child.on('exit', (c, sig) => res(c ?? (sig ? 128 : 0)))
    })
    try {
      await command('shell.open', { report: { sessionId: issued.sessionId, exitCode: code } })
    } catch {}
    out(JSON.stringify({ sessionId: issued.sessionId, exitCode: code }))
    return 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
