/**
 * 目标机专用 sshd 的入口程序（`agent-mesh shell-gate --state-dir DIR`，由 ForceCommand 强制进入）。
 * 按证书编号核对登记：终端的证书打开登录 shell，共用连接的证书逐条执行命令；对不上登记的一律拒绝。
 * 结束后把退出码和字节数写回登记，由守护补审计。本进程就是会话的进程组长，登记里的 pgid 供守护整组终止。
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { LEASE_ID_RE, SESSION_ID_RE, ShellAuditLog, shellRoot } from './files.ts'

type Loose = Record<string, any>

/**
 * OpenSSH 用户证书 wire 布局（PROTOCOL.certkeys）：string 均为 uint32be
 * 长度前缀；nonce 之后是随算法而异的公钥字段（mpint 同 string 编码），
 * 然后是 uint64 serial、uint32 type、string key id。表中数值为 nonce 与
 * serial 之间的 string/mpint 字段数。
 */
const CERT_KEY_FIELDS: Record<string, number> = {
  'ssh-ed25519-cert-v01@openssh.com': 1,
  'sk-ssh-ed25519-cert-v01@openssh.com': 2,
  'ecdsa-sha2-nistp256-cert-v01@openssh.com': 2,
  'ecdsa-sha2-nistp384-cert-v01@openssh.com': 2,
  'ecdsa-sha2-nistp521-cert-v01@openssh.com': 2,
  'sk-ecdsa-sha2-nistp256-cert-v01@openssh.com': 3,
  'ssh-rsa-cert-v01@openssh.com': 2,
  'ssh-dss-cert-v01@openssh.com': 4,
}
const CERT_TOKEN_RE = /-cert-v01@openssh\.com$/
const CONN_WAIT_MS = 1000
const CONN_POLL_MS = 10

const readString = (buf: Buffer, off: number): [Buffer, number] => {
  if (off < 0 || off + 4 > buf.length) throw new Error('ssh string out of bounds')
  const len = buf.readUInt32BE(off)
  if (off + 4 + len > buf.length) throw new Error('ssh string out of bounds')
  return [buf.subarray(off + 4, off + 4 + len), off + 4 + len]
}

/** 证书 base64 blob 里的 key ID；截断、类型未知或越界时返回 null，不抛出。 */
export function certKeyId(keyType: string, b64: string): string | null {
  try {
    const fields = CERT_KEY_FIELDS[keyType]
    if (fields === undefined || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null
    const buf = Buffer.from(b64, 'base64')
    // type、nonce 与公钥字段共 fields+2 个 string，其后是 serial(uint64)、cert type(uint32) 与 key ID。
    let [head, off] = readString(buf, 0)
    if (head.toString('ascii') !== keyType) return null
    for (let i = 0; i < fields + 1; i++) [head, off] = readString(buf, off)
    return readString(buf, off + 8 + 4)[0].toString('utf8')
  } catch {
    return null
  }
}

/**
 * 本次登录所用证书的 key ID，取自 ExposeAuthInfo 写出的 SSH_USER_AUTH：
 * 证书登录行是 `publickey <type>-cert-v01@openssh.com <base64>`，普通公钥行没有 key ID。
 */
export function loginKeyIds(env: Loose): string[] {
  if (typeof env.SSH_USER_AUTH !== 'string') return []
  try {
    return readFileSync(env.SSH_USER_AUTH, 'utf8')
      .split('\n')
      .flatMap((line) => {
        const tokens = line.trim().split(/\s+/)
        const at = tokens.findIndex((token) => CERT_TOKEN_RE.test(token))
        return (at < 0 ? null : certKeyId(tokens[at], tokens[at + 1] ?? '')) ?? []
      })
  } catch {
    return []
  }
}

const writeRecord = (file: string, record: Loose): void => {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
  chmodSync(file, 0o600)
}

const readRecord = (file: string): Loose | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Loose
  } catch {
    return null
  }
}

/** 写回结束状态。登记已被守护收走时不再写，免得它重新出现。 */
const writeEnd = (file: string, record: Loose, end: Loose): void => {
  if (existsSync(file)) writeRecord(file, { ...record, ...end, status: 'ended', exitReason: 'exited', endedAt: new Date().toISOString() })
}

export interface GateOptions {
  stateDir: string
  env?: Loose
  /** 证书编号，缺省从登录信息里读。 */
  session?: string
  spawn?: typeof spawn
  spawnSync?: typeof spawnSync
  /** 命令输出的去向，缺省是本进程的标准输出和错误输出。 */
  stdout?: { write(chunk: unknown): unknown }
  stderr?: { write(chunk: unknown): unknown }
  ppid?: number
}

/** 拒绝这次登录：原因写给对方，也记进审计，退出码 255。 */
function reject(opts: GateOptions, what: 'session' | 'exec lease', sessionId: string | null, reason: string): number {
  const remoteAddress = String((opts.env ?? process.env).SSH_CONNECTION ?? '').split(' ')[0]
  try {
    ;(opts.stderr ?? process.stderr).write(`agent-mesh: ${what} rejected (${reason})\n`)
  } catch {}
  try {
    new ShellAuditLog({ stateDir: opts.stateDir }).append({
      event: 'deny',
      direction: 'in',
      sessionId,
      ...(remoteAddress ? { remoteAddress } : {}),
      reason,
      exitReason: reason,
    })
  } catch {}
  return 255
}

const exitOf = (child: ChildProcess): Promise<number> =>
  new Promise((resolve) => {
    child.on('error', () => resolve(127))
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 0)))
  })

/** 返回值就是本进程的退出码。除登记表外不写任何文件，也不留存输出。 */
export async function runShellGate(opts: GateOptions): Promise<number> {
  const id = opts.session ?? loginKeyIds(opts.env ?? process.env).find((key) => SESSION_ID_RE.test(key) || LEASE_ID_RE.test(key)) ?? null
  const sessionsDir = join(shellRoot(opts.stateDir), 'sessions')
  return id && LEASE_ID_RE.test(id) ? runCommand(opts, id, sessionsDir) : runTerminal(opts, id, sessionsDir)
}

/** 打开着的终端设备，守护按它的最近活动判断空闲。 */
function ttyPath(spawnSyncFn: typeof spawnSync): string | undefined {
  try {
    if (process.platform === 'linux') {
      const path = readlinkSync('/proc/self/fd/0')
      return path.startsWith('/dev/') ? path : undefined
    }
    const value = String(spawnSyncFn('ps', ['-o', 'tty=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout ?? '').trim()
    if (!value || ['?', '??'].includes(value)) return undefined
    return value.startsWith('/dev/') ? value : `/dev/${value}`
  } catch {
    return undefined
  }
}

/** 终端：一张证书只能打开一次登录 shell。 */
async function runTerminal(opts: GateOptions, id: string | null, sessionsDir: string): Promise<number> {
  const env = opts.env ?? process.env
  const file = id && SESSION_ID_RE.test(id) ? join(sessionsDir, `${id}.json`) : null
  const awaiting = file ? readRecord(file) : null
  if (!file || !awaiting) return reject(opts, 'session', id ?? loginKeyIds(env)[0]?.slice(0, 128) ?? null, 'session-unregistered')
  if (awaiting.status !== 'awaiting') return reject(opts, 'session', id, 'session-used')
  if (env.SSH_ORIGINAL_COMMAND) return reject(opts, 'session', id, 'terminal-only')
  const tty = ttyPath(opts.spawnSync ?? spawnSync)
  const record = { ...awaiting, ...(tty ? { tty } : {}), status: 'running', pid: process.pid, pgid: process.pid, startedAt: new Date().toISOString() }
  writeRecord(file, record)
  const exitCode = await exitOf((opts.spawn ?? spawn)((env.SHELL as string) || '/bin/sh', ['-l'], { stdio: 'inherit' }))
  writeEnd(file, record, { exitCode })
  return exitCode
}

/** 从父进程往上找这次登录所在的 sshd 进程，最多走 4 层。 */
function sshdAncestor(spawnSyncFn: typeof spawnSync, from: number): number | null {
  let pid = from
  for (let i = 0; i < 4 && pid > 1; i++) {
    const { status, stdout } = spawnSyncFn('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' })
    const [ppid, ...comm] =
      status === 0
        ? String(stdout ?? '')
            .trim()
            .split(/\s+/)
        : []
    if (/sshd/.test(comm.join(' '))) return pid
    pid = Number(ppid) || 0
  }
  return null
}

/**
 * 把证书和第一次用它的那条 sshd 连接绑在一起，之后别的连接拿这张证书也执行不了。
 * 同时到达的几条命令会一起登记：先写好临时文件再用 link 独占发布，读的一方不会看到半截内容。
 */
async function bindConnection(sessionsDir: string, leaseId: string, sshdPid: number): Promise<boolean> {
  const file = join(sessionsDir, `${leaseId}.conn`)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, String(sshdPid), { mode: 0o600 })
    try {
      linkSync(tmp, file)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false
    }
    const deadline = Date.now() + CONN_WAIT_MS
    for (;;) {
      const bound = readFileSync(file, 'utf8').trim()
      if (bound || Date.now() >= deadline) return bound === String(sshdPid)
      await sleep(CONN_POLL_MS)
    }
  } catch {
    return false
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

/** 共用连接上的一条命令。首行 `#mesh-exec:<序号>` 由发起节点加上，每个序号只执行一次。 */
async function runCommand(opts: GateOptions, leaseId: string, sessionsDir: string): Promise<number> {
  const env = opts.env ?? process.env
  const deny = (reason: string): number => reject(opts, 'exec lease', leaseId, reason)
  const lease = readRecord(join(sessionsDir, `${leaseId}.json`))
  if (lease?.status !== 'leased') return deny('lease-invalid')
  const original = typeof env.SSH_ORIGINAL_COMMAND === 'string' ? env.SSH_ORIGINAL_COMMAND : ''
  if (!original) return deny('lease-no-command')
  const header = /^#mesh-exec:([1-9][0-9]{0,8})\n/.exec(original)
  if (!header) return deny('lease-bad-header')
  const command = original.slice(header[0].length)
  if (!command.trim()) return deny('lease-no-command')
  const sshdPid = sshdAncestor(opts.spawnSync ?? spawnSync, opts.ppid ?? process.ppid)
  if (!sshdPid) return deny('lease-no-sshd')
  if (!(await bindConnection(sessionsDir, leaseId, sshdPid))) return deny('lease-conn-mismatch')

  const seq = Number(header[1])
  const sessionId = `${leaseId}~${seq}`
  const file = join(sessionsDir, `${sessionId}.json`)
  const record: Loose = {
    schema: 'mesh.shell-session/1',
    sessionId,
    leaseId,
    seq,
    certKeyId: lease.certKeyId,
    from: lease.from,
    grant: lease.grant,
    grantMatchType: lease.grantMatchType,
    remoteAddress: lease.remoteAddress,
    unixUser: lease.unixUser,
    mode: 'exec',
    status: 'running',
    pid: process.pid,
    pgid: process.pid,
    sshdPid,
    command,
    startedAt: new Date().toISOString(),
  }
  try {
    writeFileSync(file, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 })
  } catch (e) {
    return deny((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'lease-seq-reused' : 'lease-invalid')
  }

  // 输出原样转给对方，只数字节。
  const bytes = { bytesOut: 0, bytesErr: 0 }
  const child = (opts.spawn ?? spawn)((env.SHELL as string) || '/bin/sh', ['-c', command], { stdio: ['inherit', 'pipe', 'pipe'] }) as ChildProcess
  const forward = (from: ChildProcess['stdout'], to: { write(chunk: unknown): unknown }, count: keyof typeof bytes) =>
    from?.on('data', (chunk: Buffer) => {
      bytes[count] += chunk.length
      try {
        to.write(chunk)
      } catch {}
    })
  forward(child.stdout, opts.stdout ?? process.stdout, 'bytesOut')
  forward(child.stderr, opts.stderr ?? process.stderr, 'bytesErr')
  const exitCode = await exitOf(child)
  writeEnd(file, record, { exitCode, ...bytes })
  return exitCode
}
