/**
 * 两个节点和一个真实的 sshd：source 上的 ShellService 经系统 ssh 登录本机的 sshd，进入 target 的入口程序。
 * 节点之间的调用直接转到对方的服务，不经过网络。没有 sshd 的机器上 sshdAvailable 为 false。
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureCaKey } from '../../packages/device/shell/lib/io/ca.js'
import { ShellAuditLog, ShellSessionFiles } from '../../packages/device/shell/lib/io/files.js'
import { systemShell } from '../../packages/device/shell/lib/io/system.js'
import { ShellService } from '../../packages/device/shell/lib/service.js'
import { until } from '../helpers.mjs'

const SSHD = '/usr/sbin/sshd'
export const sshdAvailable = existsSync(SSHD) && (process.getuid() !== 0 || process.platform !== 'linux' || existsSync('/run/sshd'))

const ENTRY = fileURLToPath(new URL('../../bin/agent-mesh.mjs', import.meta.url))
const TOKEN = 'fixture-only-inbound-token-0000000000000000'

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

export const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** 发起节点上还留着的连接目录。 */
export const muxDirs = ({ dirs }) => {
  const root = join(dirs.source, 'shell', 'mux')
  return existsSync(root) ? readdirSync(root) : []
}
/** 某个节点上连接结束的审计。 */
export const ends = (pair, name) => pair.audit(name).filter((e) => e.event === 'lease-end')

export async function sshPair(t, { shell = {}, sshdConfig = [] } = {}) {
  // 控制套接字的路径有长度上限，macOS 的临时目录太长，固定放在 /tmp。
  const root = mkdtempSync('/tmp/msh-')
  const dirs = { source: join(root, 's'), target: join(root, 't') }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 })
  const { username } = userInfo()
  const port = await freePort()
  const file = (name) => join(root, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file('host')])
  const ca = join(dirs.target, 'shell', 'ca')
  ensureCaKey(ca)
  writeFileSync(file('principals'), 'mesh:source\nmesh:source/@operator\n')
  writeFileSync(file('gate'), `#!/bin/sh\nexec '${process.execPath}' '${ENTRY}' shell-gate --state-dir '${dirs.target}'\n`)
  chmodSync(file('gate'), 0o755)
  writeFileSync(
    file('sshd_config'),
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${file('host')}`,
      'PidFile none',
      'StrictModes no',
      'UsePAM no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'AuthorizedKeysFile none',
      `TrustedUserCAKeys ${ca}.pub`,
      `AuthorizedPrincipalsFile ${file('principals')}`,
      'ExposeAuthInfo yes',
      `ForceCommand ${file('gate')}`,
      'DisableForwarding yes',
      ...sshdConfig,
      '',
    ].join('\n'),
  )
  const sshd = spawn(SSHD, ['-D', '-e', '-f', file('sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  sshd.stderr.on('data', (chunk) => {
    log += chunk
  })
  await until(() => {
    if (sshd.exitCode !== null) throw new Error(`sshd exited: ${log}`)
    return /Server listening/.test(log)
  })

  const faults = []
  const certified = []
  const offline = { on: false }
  const node = (name, config) => {
    const { ports } = systemShell({
      config: { nodeId: name, stateDir: dirs[name], ...config },
      peer: {
        rpc: async (key, method, params) => {
          if (offline.on) throw Object.assign(new Error('unreachable'), { code: -32006, reason: 'PEER_UNREACHABLE' })
          if (method === 'mesh.shell.certify') certified.push(params)
          return nodes[key][method === 'mesh.shell.certify' ? 'certify' : 'killRpc'](name, params, { remoteAddress: '127.0.0.1' })
        },
      },
      safe: String,
      diagnose: (error) => faults.push(error),
    })
    return new ShellService(ports)
  }
  const nodes = {}
  nodes.target = node('target', {
    peers: { source: { inboundToken: TOKEN } },
    shell: {
      enabled: true,
      sshd: { host: '127.0.0.1', port, hostKeyFile: `${file('host')}.pub` },
      grants: [{ from: 'source/*', unixUser: username, modes: ['exec', 'pty'] }],
      ...shell,
    },
  })
  nodes.source = node('source', { peers: { target: { inboundToken: TOKEN } } })
  t.after(async () => {
    await Promise.all([nodes.source.close(), nodes.target.close()])
    sshd.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  })
  return {
    ...nodes,
    root,
    port,
    dirs,
    username,
    /** 向目标节点要过几次证书。 */
    certified,
    faults,
    offline,
    sshd,
    log: () => log,
    audit: (name) => new ShellAuditLog({ stateDir: dirs[name] }).read(),
    sessions: new ShellSessionFiles({ stateDir: dirs.target }),
    hostKey: readFileSync(`${file('host')}.pub`, 'utf8').trim(),
  }
}
