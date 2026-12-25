/** 共用的 SSH 连接：登录一次，之后的命令都走它的控制套接字，不再出示证书。 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ensure } from '@agent-mesh/kernel/errors'
import { shellRoot } from './files.ts'

/** 目标节点签发后返回的登录信息。 */
export interface Issued {
  sessionId: string
  certificate: string
  unixUser: string
  sshdHost: string
  sshdPort: number
  hostPublicKey?: string | null
  /** 目标节点多久没用就断开。 */
  idleMs?: number
  expiresAt?: string
}

/** 已经登录的连接。 */
export interface SshLink {
  /** 连接已经断开。 */
  readonly dead: boolean
  /** 断开时完成。 */
  readonly closed: Promise<void>
  /** 在这条连接上执行命令时的 ssh 参数。 */
  argv(command: string): string[]
  close(): void
}

/** 密钥已生成、还没登录的连接。登录失败可以用同一张证书再试；不要了就 discard。 */
export interface PendingLink {
  readonly publicKey: string
  login(issued: Issued): Promise<SshLink>
  discard(): void
}

/** ssh 先用加了 17 个字符后缀的临时名建套接字，macOS 的套接字路径最长 103 字节。 */
const SOCKET_PATH_MAX = 86
const SOCKET = 'c'
const LOGIN_MS = 10000
const POLL_MS = 25
const STDERR_TAIL = 2048

const muxRoot = (stateDir: string): string => join(shellRoot(stateDir), 'mux')

/** 只认控制套接字：连接断了就直接失败，不会另建一条。 */
const muxArgv = (socket: string, issued: Issued, command: string): string[] => [
  '-F',
  'none',
  '-S',
  socket,
  '-o',
  'ControlMaster=no',
  '-o',
  'ProxyCommand=false',
  '-o',
  'BatchMode=yes',
  '-T',
  '-p',
  String(issued.sshdPort),
  `${issued.unixUser}@${issued.sshdHost}`,
  command,
]

/**
 * 保持连接的 ssh 参数。每 15 秒探一次，90 秒没有回应才算断开：
 * 网络短暂中断或对端一时很忙时，正在跑的命令不受影响。
 */
const masterArgv = (dir: string, socket: string, issued: Issued): string[] => [
  '-F',
  'none',
  '-M',
  '-N',
  '-S',
  socket,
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
  'BatchMode=yes',
  '-o',
  'ClearAllForwardings=yes',
  '-o',
  'ServerAliveInterval=15',
  '-o',
  'ServerAliveCountMax=6',
  '-p',
  String(issued.sshdPort),
  `${issued.unixUser}@${issued.sshdHost}`,
]

const remove = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

/** 建好 0700 目录和一次性密钥。登录后密钥和证书立即删除，目录里只留套接字，连接断开时整个删掉。 */
export function prepareLink(stateDir: string, { loginMs = LOGIN_MS, ssh = 'ssh' }: { loginMs?: number; ssh?: string } = {}): PendingLink {
  mkdirSync(muxRoot(stateDir), { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(muxRoot(stateDir), 'c-'))
  const socket = join(dir, SOCKET)
  const key = join(dir, 'id')
  let discarded = false
  let stop: (() => void) | undefined
  try {
    ensure(Buffer.byteLength(socket) <= SOCKET_PATH_MAX, `State directory path is too long for an SSH control socket: ${stateDir}`)
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-f', key, '-N', '', '-C', 'mesh-shell'], { stdio: 'ignore' })
  } catch (e) {
    remove(dir)
    throw e
  }

  const login = async (issued: Issued): Promise<SshLink> => {
    const host = issued.sshdPort === 22 ? issued.sshdHost : `[${issued.sshdHost}]:${issued.sshdPort}`
    writeFileSync(join(dir, 'id-cert.pub'), `${issued.certificate}\n`, { mode: 0o600 })
    writeFileSync(join(dir, 'known_hosts'), issued.hostPublicKey ? `${host} ${issued.hostPublicKey}\n` : '', { mode: 0o600 })
    // 上一次登录被终止时可能留下套接字，不清掉会被当成已经登录。
    rmSync(socket, { force: true })

    const child = spawn(ssh, masterArgv(dir, socket, issued), { detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL)
    })
    let dead = false
    const closed = new Promise<void>((resolve) => {
      const end = () => {
        dead = true
        resolve()
      }
      child.once('error', (e) => {
        stderr ||= e.message
        end()
      })
      child.once('exit', end)
    })
    const kill = (signal: NodeJS.Signals) => {
      if (dead || typeof child.pid !== 'number') return
      try {
        process.kill(-child.pid, signal)
      } catch {}
    }
    stop = () => kill('SIGKILL')

    // 登录成功后 ssh 才建控制套接字。
    const deadline = Date.now() + loginMs
    while (!dead && !existsSync(socket) && Date.now() < deadline) await sleep(POLL_MS)
    if (dead || discarded || !existsSync(socket)) {
      const why = discarded ? 'canceled' : dead ? stderr.trim() || 'ssh exited' : `no answer within ${loginMs / 1000}s`
      kill('SIGKILL')
      throw new Error(`SSH login failed: ${why}`)
    }
    for (const name of ['id', 'id.pub', 'id-cert.pub', 'known_hosts']) rmSync(join(dir, name), { force: true })
    return {
      get dead() {
        return dead
      },
      closed: closed.then(() => remove(dir)),
      argv: (command) => muxArgv(socket, issued, command),
      close: () => kill('SIGTERM'),
    }
  }

  return {
    publicKey: readFileSync(`${key}.pub`, 'utf8').trim(),
    login,
    discard: () => {
      discarded = true
      stop?.()
      remove(dir)
    },
  }
}

/** 断开并删掉上次运行留下的连接：守护被强行终止时，ssh 进程可能还在。 */
export function clearLinks(stateDir: string): void {
  const root = muxRoot(stateDir)
  if (!existsSync(root)) return
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    const socket = join(dir, SOCKET)
    if (existsSync(socket)) spawnSync('ssh', ['-F', 'none', '-S', socket, '-O', 'exit', 'mesh'], { stdio: 'ignore', timeout: 2000 })
    remove(dir)
  }
}
