/** doctor 检查：Mesh 专用 sshd 是否在监听，主机公钥与配置是否一致。 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { integer } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

export interface SshdProbePorts {
  /** ssh-keyscan 原始输出；null 表示工具不可用；空串表示未取到任何 host key。 */
  scan?: (host: string, port: number) => Promise<string | null> | string | null
  readFile?: (file: string) => string | null
}

const defaultScan = (host: string, port: number): Promise<string | null> =>
  new Promise((resolve) => {
    execFile('ssh-keyscan', ['-T', '5', '-p', String(port), host], { timeout: 10000 }, (error, stdout) => {
      if ((error as { code?: unknown } | null)?.code === 'ENOENT') return resolve(null)
      resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''))
    })
  })

const defaultRead = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** ssh-keyscan 输出解析：取 (algo, base64) 二元组；注释行与非三字段行忽略。 */
const parseScannedKeys = (text: string): { algo: string; key: string }[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(/\s+/))
    .filter((f) => f.length >= 3)
    .map((f) => ({ algo: f[1], key: f[2] }))

/** hostKeyFile 第一非空行 → (algo, base64)；不可读/空文件返回 null。 */
const parseHostKeyFile = (text: string | null): { algo: string; key: string } | null => {
  if (text === null) return null
  const line = text.split('\n').find((l) => l.trim().length > 0)
  const f = line?.trim().split(/\s+/)
  return f && f.length >= 2 ? { algo: f[0], key: f[1] } : null
}

/**
 * `shell.sshd` 指向的端口是否有 sshd 应答、host key 是否匹配。
 * - 'ok'               监听中；配置了 hostKeyFile 时 hostKeyMatch 反映比对结果；
 * - 'not-listening'    端口无 sshd 应答（keyscan 未取到任何 host key）；
 * - 'hostkey-mismatch' 有 sshd 应答但 host key 与配置不符（监听者可能是系统 sshd）；
 * - 'unverifiable'     未启用/未配置/探测工具不可用/hostKeyFile 不可读，reason 必带原因。
 */
export async function checkMeshSshdListener(shell: Loose | undefined, opts: SshdProbePorts = {}): Promise<Loose> {
  if (!shell || shell.enabled !== true) return { status: 'unverifiable', reason: 'shell is not enabled on this node; no sshd endpoint to probe' }
  const sshd = shell.sshd as Loose | undefined
  if (!sshd || typeof sshd.host !== 'string') return { status: 'unverifiable', reason: 'shell.sshd.host is not configured' }
  const host = sshd.host as string
  const port = integer(sshd.port as number | undefined, 22, 1, 65535)
  const hostKeyFile = typeof sshd.hostKeyFile === 'string' ? sshd.hostKeyFile : null
  const out = await (opts.scan ?? defaultScan)(host, port)
  if (out === null) return { status: 'unverifiable', host, port, hostKeyFile, reason: 'ssh-keyscan is not available on this node' }
  const offered = parseScannedKeys(out)
  if (!offered.length) return { status: 'not-listening', host, port, hostKeyFile, reason: `no sshd host key offered on ${host}:${port}` }
  if (!hostKeyFile)
    return {
      status: 'ok',
      host,
      port,
      keysOffered: offered.length,
      hostKeyVerified: false,
      note: 'shell.sshd.hostKeyFile is not configured; listening verified but host key not compared',
    }
  const expected = parseHostKeyFile((opts.readFile ?? defaultRead)(hostKeyFile))
  if (expected === null) return { status: 'unverifiable', host, port, hostKeyFile, reason: 'hostKeyFile exists in config but cannot be read' }
  const match = offered.some((k) => k.algo === expected.algo && k.key === expected.key)
  if (match) return { status: 'ok', host, port, hostKeyFile, hostKeyVerified: true, algo: expected.algo }
  return {
    status: 'hostkey-mismatch',
    host,
    port,
    hostKeyFile,
    expected: `${expected.algo} ${expected.key}`,
    offered: offered.map((k) => `${k.algo} ${k.key}`),
  }
}
