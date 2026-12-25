/**
 * 用系统 ssh-keygen 签发证书、读取主机公钥。CA 私钥只在目标节点上（0600）：
 * 缺省路径不存在时生成，显式配置的 caKeyFile 不存在则报错。
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ensure, MeshError, str } from '@agent-mesh/kernel/errors'

const KEYGEN = 'ssh-keygen'

/** 按需生成节点 CA（ed25519、无口令、0600）；已存在时原样沿用。 */
export function ensureCaKey(caFile: string): void {
  if (existsSync(caFile)) return
  mkdirSync(dirname(caFile), { recursive: true, mode: 0o700 })
  chmodSync(dirname(caFile), 0o700)
  execFileSync(KEYGEN, ['-q', '-t', 'ed25519', '-f', caFile, '-N', '', '-C', 'agent-mesh-shell-ca'], { stdio: 'ignore' })
  chmodSync(caFile, 0o600)
}

export interface SignOptions {
  /** CA 私钥路径（undefined 时由调用方先 ensureCaKey 的缺省路径）。 */
  caFile: string
  /** 发起侧一次性公钥的完整单行文本（'ssh-ed25519 AAAA… [comment]'）。 */
  publicKey: string
  /** 证书 key ID = sessionId（与登记表、sshd 认证日志、审计串联）。 */
  sessionId: string
  /** 证书 principal（'mesh:<from>'）。 */
  principal: string
  /** 证书有效期（毫秒），仅约束建连时刻。 */
  validityMs: number
  /** 证书 source-address 临界约束（对端地址；缺省不绑定）。 */
  sourceAddress?: string | null
  /** pty 会话保留 permit-pty；exec 会话追加 no-pty。 */
  pty: boolean
  /** 签发用临时目录（0700，用完即删）。 */
  tmpDir: string
}

/**
 * 签发一张短时用户证书：临时目录写公钥 → ssh-keygen -s → 读回证书文本。
 * 关闭 port/agent/X11 转发与 user-rc；pty 由调用方按 mode 决定。
 * 失败方式：ssh-keygen 非零退出或文件不可读 → MeshError(-32004)。
 */
export function signCertificate(opts: SignOptions): string {
  str(opts.publicKey, 'publicKey', 4096)
  ensure(opts.validityMs >= 1000 && opts.validityMs <= 86400000, 'Certificate validity out of range')
  const seconds = Math.max(1, Math.round(opts.validityMs / 1000))
  mkdirSync(opts.tmpDir, { recursive: true, mode: 0o700 })
  chmodSync(opts.tmpDir, 0o700)
  const tmp = mkdtempSync(join(opts.tmpDir, 'sign-'))
  chmodSync(tmp, 0o700)
  try {
    const pub = join(tmp, 'key.pub')
    writeFileSync(pub, `${opts.publicKey.trim()}\n`, { mode: 0o600 })
    const argv = [
      '-q',
      '-s',
      opts.caFile,
      '-I',
      opts.sessionId,
      '-n',
      opts.principal,
      '-V',
      `+${seconds}`,
      '-z',
      String(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
    ]
    if (opts.sourceAddress) argv.push('-O', `source-address=${opts.sourceAddress}`)
    argv.push('-O', 'no-port-forwarding', '-O', 'no-agent-forwarding', '-O', 'no-X11-forwarding', '-O', 'no-user-rc')
    if (!opts.pty) argv.push('-O', 'no-pty')
    argv.push(pub)
    try {
      execFileSync(KEYGEN, argv, { stdio: 'pipe' })
    } catch {
      throw new MeshError(-32004, 'Shell certificate signing failed')
    }
    const cert = `${pub.slice(0, -'.pub'.length)}-cert.pub`
    ensure(existsSync(cert), 'Shell certificate was not produced', -32004)
    return readFileSync(cert, 'utf8').trim()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** sshd 主机公钥单行（hostKeyFile 第一行）；读不到返回 null，由调用方决定成败。 */
export function readHostKey(hostKeyFile: unknown): string | null {
  try {
    if (typeof hostKeyFile !== 'string' || !hostKeyFile) return null
    const line = readFileSync(hostKeyFile, 'utf8')
      .split('\n')
      .find((l) => l.trim().length > 0)
    return line?.trim() ?? null
  } catch {
    return null
  }
}
