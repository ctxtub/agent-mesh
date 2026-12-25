/**
 * 只在内存里的 shell 端口：授权、连接池和会话回收的判断不依赖真实的 ssh、文件和进程。
 * 真实的 sshd 见 helpers/sshd.mjs。
 */
import { ShellService } from '../../packages/device/shell/lib/service.js'

export const PUBLIC_KEY = 'ssh-ed25519 AAAAfixture'

/** 一次执行的结果，默认是成功并输出 ok。 */
export const ran = (over = {}) => ({
  code: 0,
  signal: null,
  stdout: 'ok\n',
  stderr: '',
  truncatedStdout: false,
  truncatedStderr: false,
  bytesIn: 0,
  bytesOut: 3,
  bytesErr: 0,
  timedOut: false,
  canceled: false,
  ...over,
})

/** cloud-primary 的端口，给 mac-primary 的管理员开了终端授权。over 覆盖任意端口，config 合并进配置。 */
export function memPorts({ config = {}, ...over } = {}) {
  const events = []
  const faults = []
  const records = new Map()
  const conns = new Map()
  const ports = {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundToken: 'synthetic-inbound-token' } },
      shell: {
        enabled: true,
        sshd: { host: '100.64.0.9', port: 2222 },
        grants: [{ from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty'] }],
      },
      ...config,
    },
    peer: { rpc: async (_key, method) => assert(`unexpected rpc ${method}`) },
    audit: { append: (event) => events.push(event), read: () => events },
    sessions: {
      write: (r) => records.set(r.sessionId, { ...r }),
      read: (id) => records.get(id) ?? null,
      update: (id, patch) => (records.has(id) ? records.set(id, { ...records.get(id), ...patch }).get(id) : null),
      list: () => [...records.values()],
      remove: (id) => records.delete(id),
      readConn: (id) => conns.get(id) ?? null,
      removeConn: (id) => conns.delete(id),
    },
    sign: () => 'ssh-ed25519-cert-v01@openssh.com AAAAfixture',
    hostKey: () => null,
    ensureCa: () => {},
    defaultCaFile: '/nonexistent/ca',
    pids: async () => null,
    run: async () => assert('unexpected local process'),
    localShell: () => ({ user: 'root', start: (command) => ({ file: 'sh', args: ['-c', command], env: {}, cwd: '/' }) }),
    link: () => assert('unexpected ssh connection'),
    diagnose: (e) => faults.push(e),
    ...over,
  }
  return { ports, events, faults, records, conns }
}
const assert = (message) => {
  throw new Error(message)
}

/**
 * 发起节点 cloud-primary，目标节点 mac-primary 和 laptop-primary。目标节点、ssh 登录和命令执行都由参数给出：
 * certify(第几次, 参数)、kill(参数)、login(连接, 第几次)、run(执行参数, 第几条, 连接)。
 */
export function poolFixture({ certify, kill, login, run, config, ...over } = {}) {
  const certified = []
  const kills = []
  const links = []
  const runs = []
  const base = memPorts({
    config: {
      peers: { 'mac-primary': { alias: 'mac', inboundToken: 'synthetic' }, 'laptop-primary': { alias: 'laptop', inboundToken: 'synthetic' } },
      ...config,
    },
    peer: {
      rpc: async (peer, method, params) => {
        if (method === 'mesh.shell.kill') {
          kills.push({ peer, ...params })
          return (await kill?.(params)) ?? (params.abort ? { aborted: true } : { killed: true })
        }
        certified.push({ peer, ...params })
        const n = certified.length
        return {
          sessionId: `lease-${String(n).padStart(4, '0')}`,
          certificate: 'cert',
          unixUser: 'root',
          sshdHost: 'h',
          sshdPort: 22,
          idleMs: 1800000,
          expiresAt: new Date(Date.now() + 300000).toISOString(),
          ...(await certify?.(n, params)),
        }
      },
    },
    link: () => {
      const link = { n: links.length + 1, logins: 0, closes: 0, discarded: false, dead: false }
      const closed = new Promise((resolve) => {
        /** 连接断开。 */
        link.drop = () => {
          link.dead = true
          resolve()
        }
      })
      links.push(link)
      return {
        publicKey: PUBLIC_KEY,
        login: async (issued) => {
          await login?.(link, ++link.logins, issued)
          return {
            get dead() {
              return link.dead
            },
            closed,
            argv: (command) => [String(link.n), command],
            close: () => {
              link.closes++
              setImmediate(link.drop)
            },
          }
        },
        discard: () => {
          link.discarded = true
        },
      }
    },
    run: async (opts) => {
      runs.push(opts)
      return (await run?.(opts, runs.length, links[Number(opts.args[0]) - 1])) ?? ran()
    },
    ...over,
  })
  const service = new ShellService(base.ports)
  const exec = (command = 'true', extra = {}, scope = { operator: true }, signal) => service.exec(scope, { to: 'mac', command, ...extra }, signal)
  return { ...base, service, exec, certified, kills, links, runs }
}
