import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { main as cliMain } from '../apps/cli/lib/index.js'
import { ShellAuditLog, ShellSessionFiles } from '../packages/device/shell/lib/io/files.js'
import { checkShellPrincipals } from '../packages/device/shell/lib/io/principals.js'
import { systemShell } from '../packages/device/shell/lib/io/system.js'
import { ShellService } from '../packages/device/shell/lib/service.js'
import { validateConfig } from './config.mjs'
import { keygenAvailable } from './helpers/keygen.mjs'
import { memPorts, PUBLIC_KEY } from './helpers/shell.mjs'
import { node as fixture, rpc as httpRpc, link, operator, pluginResolver, TOKEN, tmpRoot, until } from './helpers.mjs'

// shell 段配置、签发证书、终端、命令行和诊断。执行命令、连接池和会话回收在各自的测试文件里。

const resolvePlugins = pluginResolver()
const ENV = { TEST_TOKEN: TOKEN }
const KEYGEN = keygenAvailable()
const withKeygen = KEYGEN ? test : test.skip

// 基础配置：只有 mac-primary 带入站令牌。
const baseConfig = (extra = {}) => ({
  schemaVersion: 'mesh.config/2',
  nodeId: 'cloud-primary',
  alias: 'cloud',
  stateDir: join(tmpdir(), 'shell-cfg-state'),
  agents: { one: { plugin: 'fake', cwd: tmpdir(), hostFile: join(tmpdir(), 'shell-host.json') } },
  peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
  ...extra,
})
const SHELL_ON = {
  enabled: true,
  sshd: { host: '100.64.0.9', port: 2222 },
  grants: [{ from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty'] }],
}

const freshKey = (dir) => {
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-f', join(dir, 'k'), '-N', ''])
  return readFileSync(join(dir, 'k.pub'), 'utf8').trim()
}
const inspectCert = (cert) => {
  const dir = tmpRoot()
  const file = join(dir, 'c.pub')
  writeFileSync(file, `${cert}\n`)
  return execFileSync('ssh-keygen', ['-L', '-f', file], { encoding: 'utf8' })
}

test('配置：默认不开；授权来源只能是本节点或带入站令牌的节点，不能写成任意节点', () => {
  assert.equal(validateConfig(baseConfig(), ENV, { plugins: resolvePlugins }).shell, undefined)
  assert.throws(() => validateConfig(baseConfig({ shell: { enabled: 'yes' } }), ENV, { plugins: resolvePlugins }), /shell\.enabled/)
  // 给其他节点授权才要配 sshd，本机的命令用不到。
  const withoutSshd = (...from) => ({ enabled: true, grants: from.map((x) => ({ from: x, unixUser: 'root', modes: ['exec'] })) })
  assert.throws(() => validateConfig(baseConfig({ shell: withoutSshd('cloud-primary/*', 'mac-primary/*') }), ENV, { plugins: resolvePlugins }), /sshd\.host/)
  const local = validateConfig(baseConfig({ shell: withoutSshd('cloud-primary/*') }), ENV, { plugins: resolvePlugins })
  assert.equal(local.shell.sshd, undefined)
  const off = validateConfig(baseConfig({ shell: { enabled: false } }), ENV, { plugins: resolvePlugins })
  assert.equal(off.shell.enabled, false)
  assert.deepEqual(off.shell.grants, [])
  // 只有调用方这一段能写 *。
  for (const from of ['*/@operator', '*/*'])
    assert.throws(
      () =>
        validateConfig(baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from, unixUser: 'root' }] } }), ENV, { plugins: resolvePlugins }),
      /wildcard/,
    )
  assert.throws(
    () =>
      validateConfig(baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from: '*', unixUser: 'root' }] } }), ENV, {
        plugins: resolvePlugins,
      }),
    /must be nodeId\/caller/,
  )
  const wc = validateConfig(baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from: 'mac-primary/*', unixUser: 'root' }] } }), ENV, {
    plugins: resolvePlugins,
  })
  assert.equal(wc.shell.grants[0].from, 'mac-primary/*')
  // 本节点自己不需要入站令牌。
  const self = validateConfig(baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from: 'cloud-primary/*', unixUser: 'root' }] } }), ENV, {
    plugins: resolvePlugins,
  })
  assert.equal(self.shell.grants[0].from, 'cloud-primary/*')
  assert.throws(
    () =>
      validateConfig(baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from: 'rogue-node/@operator', unixUser: 'root' }] } }), ENV, {
        plugins: resolvePlugins,
      }),
    /not attested/,
  )
  // 缺省值：证书 5 分钟，会话 8 小时，空闲 30 分钟，只放行终端。
  const c = validateConfig(baseConfig({ shell: structuredClone(SHELL_ON) }), ENV, { plugins: resolvePlugins })
  assert.equal(c.shell.certValidityMs, 300000)
  assert.equal(c.shell.maxSessionMs, 28800000)
  assert.equal(c.shell.idleMs, 1800000)
  assert.deepEqual(c.shell.grants[0].modes, ['pty'])
  assert.throws(
    () =>
      validateConfig(baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from: 'mac-primary/@operator', unixUser: 'no space' }] } }), ENV, {
        plugins: resolvePlugins,
      }),
    /unixUser/,
  )
  assert.throws(
    () =>
      validateConfig(
        baseConfig({ shell: { enabled: true, sshd: { host: 'h' }, grants: [{ from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty', 'tunnel'] }] } }),
        ENV,
        { plugins: resolvePlugins },
      ),
    /modes/,
  )
})

test('热加载：配置文件改动后只重读并校验 shell 段，写坏的内容报一次错并沿用旧段', () => {
  const file = join(tmpRoot(), 'mesh.json')
  const config = validateConfig(baseConfig({ shell: structuredClone(SHELL_ON) }), ENV, { plugins: pluginResolver() })
  const errors = []
  const { ports } = systemShell({ config, peer: {}, configPath: file, safe: String, diagnose: (e) => errors.push(e.message) })
  const service = new ShellService(ports)
  let mtime = Date.now() / 1000
  const save = (value) => {
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
    utimesSync(file, ++mtime, mtime)
  }
  const grants = () => {
    service.sessions()
    return service.shellConfig().grants
  }
  // 其余段写错不影响 shell 段；新授权按当前生效的 peers 核对。
  save({ ...baseConfig({ shell: { ...SHELL_ON, grants: [{ from: 'mac/dsh', unixUser: 'runner', modes: ['exec'] }] } }), agents: 'broken' })
  const reloaded = [{ from: 'mac-primary/dsh', unixUser: 'runner', modes: ['exec'] }]
  assert.deepEqual(grants(), reloaded)
  for (const broken of ['{', { shell: { ...SHELL_ON, grants: [{ from: 'unknown/dsh', unixUser: 'runner' }] } }]) {
    errors.length = 0
    save(broken)
    assert.deepEqual(grants(), reloaded)
    assert.deepEqual(grants(), reloaded)
    assert.equal(errors.length, 1)
  }
  save(baseConfig())
  service.sessions()
  assert.equal(service.shellConfig(), undefined)
})

test('签发：停用、没有授权、来源对不上或名额满了都拒绝，不签证书也不登记，各记一条审计', async () => {
  const cases = [
    [(c) => delete c.shell, {}, 'not-enabled'],
    [(c) => Object.assign(c.shell, { enabled: false }), {}, 'not-enabled'],
    [(c) => Object.assign(c.shell, { grants: [] }), {}, 'not-granted'],
    [(c) => delete c.shell.grants, {}, 'not-granted'],
    [(c) => Object.assign(c.shell, { grants: 'mac-primary/@operator' }), {}, 'not-granted'],
    [() => {}, { caller: 'dsh' }, 'not-granted'],
    [() => {}, { mode: 'exec-lease' }, 'not-granted'],
    // 来源节点取自配对令牌，请求里自报别的名字没有用。
    [() => {}, { node: 'cloud-primary' }, 'not-granted'],
    [(c) => delete c.peers['mac-primary'].inboundToken, {}, 'not-granted'],
  ]
  for (const [change, params, reason] of cases) {
    const { ports, events, records } = memPorts({ sign: () => assert.fail('被拒的请求不能签证书') })
    change(ports.config)
    await assert.rejects(
      new ShellService(ports).certify('mac-primary', { caller: '@operator', publicKey: PUBLIC_KEY, ...params }),
      (e) => e.code === -32004 && e.reason === reason.toUpperCase().replace('-', '_'),
    )
    assert.equal(records.size, 0)
    assert.deepEqual([events.length, events[0].event, events[0].direction, events[0].reason], [1, 'deny', 'in', reason])
    assert.equal(events[0].requester.principal, 'mac-primary')
  }

  const { ports, events, records } = memPorts()
  ports.config.shell.grants[0].maxSessions = 1
  const service = new ShellService(ports)
  const ask = (over = {}) => service.certify('mac-primary', { caller: '@operator', publicKey: PUBLIC_KEY, ...over })
  await assert.rejects(ask({ publicKey: 'not a key' }), /publicKey must be an OpenSSH public key/)
  await ask()
  await assert.rejects(ask(), (e) => e.code === -32004 && e.reason === 'MAX_SESSIONS')
  assert.equal(events.at(-1).reason, 'max-sessions')
  assert.equal(records.size, 1)
  // 单独执行一条命令的证书不签发：执行一律走共用连接。
  await assert.rejects(ask({ mode: 'exec' }), /Unsupported shell mode/)
})

test('签发：终端和共用连接各给什么时限；证书有效期默认 5 分钟，可以改', async () => {
  const now = 1730000000000
  const signed = []
  const { ports, records, events } = memPorts({ now: () => now, sign: (opts) => signed.push(opts) && 'cert' })
  ports.config.shell.grants = [
    { from: 'mac-primary/special-agent', unixUser: 'runner', modes: ['pty', 'exec'], idleMs: 60000, maxSessionMs: 120000 },
    { from: 'mac-primary/*', unixUser: 'root', modes: ['pty', 'exec'] },
  ]
  const service = new ShellService(ports)
  const ask = (caller, mode) => service.certify('mac-primary', { caller, mode, publicKey: PUBLIC_KEY }, { remoteAddress: '::ffff:100.64.0.7' })

  const terminal = await ask('special-agent', 'pty')
  assert.match(terminal.sessionId, /^shl-/)
  assert.deepEqual([terminal.idleMs, terminal.maxSessionMs, terminal.unixUser], [60000, 120000, 'runner'])
  assert.equal(Date.parse(terminal.expiresAt) - now, 300000)
  assert.equal(records.get(terminal.sessionId).status, 'awaiting')

  const connection = await ask('dsh', 'exec-lease')
  assert.match(connection.sessionId, /^lease-/)
  assert.deepEqual([connection.idleMs, connection.unixUser, 'maxSessionMs' in connection], [1800000, 'root', false])
  const { status, mode, execCount, idleMs, expiresAt, ...record } = records.get(connection.sessionId)
  assert.deepEqual([status, mode, execCount, idleMs, expiresAt, 'maxSessionMs' in record], ['leased', 'exec-lease', 0, 1800000, connection.expiresAt, false])

  // 精确授权优先于 <节点>/*；后者用节点级的固定身份，管理员也算在内。
  await ask('@operator', 'pty')
  assert.deepEqual(
    signed.map((o) => [o.principal, o.pty, o.sourceAddress, o.validityMs, o.sessionId]),
    [
      ['mesh:mac-primary/special-agent', true, '100.64.0.7', 300000, terminal.sessionId],
      ['mesh:mac-primary', false, '100.64.0.7', 300000, connection.sessionId],
      ['mesh:mac-primary', true, '100.64.0.7', 300000, events[2].sessionId],
    ],
  )
  assert.deepEqual(
    events.map((e) => [e.event, e.requester.caller, e.grant, e.grantMatchType, e.target.mode]),
    [
      ['certify', 'special-agent', 'mac-primary/special-agent', 'exact', 'pty'],
      ['certify', 'dsh', 'mac-primary/*', 'node-wildcard', 'exec-lease'],
      ['certify', '@operator', 'mac-primary/*', 'node-wildcard', 'pty'],
    ],
  )
  await assert.rejects(service.certify('other-peer', { caller: 'dsh', publicKey: PUBLIC_KEY }), (e) => e.reason === 'NOT_GRANTED')
  ports.config.shell.certValidityMs = 120000
  await ask('dsh', 'pty')
  assert.equal(signed.at(-1).validityMs, 120000)
})

withKeygen('签发出来的证书：绑定身份和 5 分钟有效期，关掉全部转发；应答里没有私钥', async (t) => {
  const dir = tmpRoot()
  const hostKey = join(dir, 'host.pub')
  writeFileSync(hostKey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixturehostkeymaterial000000000000000000000= fixture-host\n')
  const mesh = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: { ...structuredClone(SHELL_ON), sshd: { host: '100.64.0.9', port: 2222, hostKeyFile: hostKey } },
    },
  })
  const publicKey = freshKey(tmpRoot())
  const result = await mesh.host.nodeRpc('mac-primary', 'mesh.shell.certify', { caller: '@operator', mode: 'pty', publicKey })
  assert.match(result.sessionId, /^shl-/)
  assert.equal(result.principal, 'mesh:mac-primary/@operator')
  assert.equal(result.unixUser, 'root')
  assert.equal(result.sshdHost, '100.64.0.9')
  assert.equal(result.sshdPort, 2222)
  assert.match(result.hostPublicKey, /^ssh-ed25519 /)
  const expiresMs = Date.parse(result.expiresAt) - Date.now()
  assert.ok(expiresMs > 240000 && expiresMs <= 300000, `expiresAt 应≈5 分钟（实测 ${expiresMs}ms）`)
  const shown = inspectCert(result.certificate)
  assert.match(shown, /mesh:mac-primary\/@operator/)
  assert.match(shown, new RegExp(`Key ID: "${result.sessionId}"`))
  assert.match(shown, /permit-pty/)
  assert.ok(!/permit-port-forwarding|permit-agent-forwarding|permit-X11-forwarding|permit-user-rc/.test(shown), `转发扩展应全部关闭:\n${shown}`)
  const [from, to] = /Valid: from (\S+) to (\S+)/.exec(shown).slice(1)
  // OpenSSH 把起止时间对齐到分钟，证书上的窗口是 300 到 420 秒。
  const span = (Date.parse(`${to}Z`) - Date.parse(`${from}Z`)) / 1000
  assert.ok(span >= 299 && span <= 420, `证书有效期应≈300s（实测 ${span}s）`)
  const wire = JSON.stringify(result)
  assert.ok(!wire.includes('PRIVATE KEY'), '应答包含私钥标记')
  const ca = readFileSync(join(mesh.config.stateDir, 'shell', 'ca'), 'utf8')
  assert.ok(ca.includes('PRIVATE KEY'), '缺省 CA 未生成')
  assert.ok(!wire.includes(ca.trim().split('\n')[1]), '应答泄漏 CA 私钥内容')
  const rec = new ShellSessionFiles({ stateDir: mesh.config.stateDir }).read(result.sessionId)
  assert.equal(rec.status, 'awaiting')
  assert.equal(rec.maxSessionMs, 28800000)
  assert.equal(rec.idleMs, 1800000)
  assert.equal(rec.from, 'mac-primary/@operator')
  const events = new ShellAuditLog({ stateDir: mesh.config.stateDir }).read()
  const certify = events.find((e) => e.event === 'certify')
  assert.equal(certify.sessionId, result.sessionId)
  assert.equal(certify.certKeyId, result.sessionId)
  assert.equal(certify.from, 'mac-primary/@operator')
  assert.equal(certify.unixUser, 'root')
  assert.equal(certify.schema, 'mesh.shell-audit/1')
  // 守护不留用过的证书。
  assert.ok(!mesh.host.secrets.list().includes(result.certificate))
})

withKeygen('签发出来的证书只能从请求方的地址使用', async (t) => {
  const mesh = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: structuredClone(SHELL_ON),
    },
  })
  const { data } = await httpRpc(mesh, null, 'mesh.shell.certify', { caller: '@operator', mode: 'pty', publicKey: freshKey(tmpRoot()) })
  assert.ok(data.result, JSON.stringify(data))
  const shown = inspectCert(data.result.certificate)
  assert.match(shown, /source-address 127\.0\.0\.1/, `应绑定对端地址:\n${shown}`)
  const events = new ShellAuditLog({ stateDir: mesh.config.stateDir }).read()
  assert.equal(events.find((e) => e.event === 'certify')?.remoteAddress, '127.0.0.1')
})

test('打开终端：目标节点签发，两边都有登记和审计，结束后回报退出码', async (t) => {
  const a = await fixture(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
  const hostDir = tmpRoot()
  const hostKey = join(hostDir, 'host.pub')
  writeFileSync(hostKey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixturehostkeymaterial000000000000000000000= fixture-host\n')
  const b = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: { ...structuredClone(SHELL_ON), sshd: { host: '100.64.0.9', port: 2222, hostKeyFile: hostKey } },
    },
  })
  link(a, 'cloud', b)
  if (!KEYGEN) return t.skip('ssh-keygen unavailable')
  const result = await a.host.command(operator, 'shell.open', { to: 'cloud', publicKey: freshKey(tmpRoot()) })
  assert.match(result.sessionId, /^shl-/)
  assert.equal(result.unixUser, 'root')
  assert.equal(result.sshdHost, '100.64.0.9')
  const out = new ShellAuditLog({ stateDir: a.config.stateDir }).read()
  const certify = out.find((e) => e.event === 'certify' && e.direction === 'out')
  assert.equal(certify.from, 'mac-primary/@operator')
  assert.equal(certify.target.nodeId, 'cloud-primary')
  const listed = await a.host.command(operator, 'shell.sessions', {})
  assert.equal(listed.sessions.length, 1)
  assert.equal(listed.sessions[0].direction, 'out')
  assert.equal(listed.sessions[0].from, 'mac-primary/@operator')
  // 对外给的是目标节点的名字，不是内部的路由键。
  assert.equal(listed.sessions[0].target, 'cloud-primary')
  assert.ok(listed.sessions[0].startedAt)
  const remote = await b.host.command(operator, 'shell.sessions', {})
  assert.equal(remote.sessions.length, 1)
  assert.equal(remote.sessions[0].direction, 'in')
  assert.equal(remote.sessions[0].status, 'awaiting')
  await a.host.command(operator, 'shell.open', { report: { sessionId: result.sessionId, exitCode: 0 } })
  const ended = new ShellAuditLog({ stateDir: a.config.stateDir }).read().find((e) => e.event === 'session-end' && e.direction === 'out')
  assert.equal(ended.sessionId, result.sessionId)
  assert.equal((await a.host.command(operator, 'shell.sessions', {})).sessions.length, 0)
  // 目标节点收回授权：原因原样返回，两边各记一条拒绝。
  b.config.shell.grants = []
  await assert.rejects(a.host.command(operator, 'shell.open', { to: 'cloud', publicKey: freshKey(tmpRoot()) }), (e) => e.code === -32004)
  assert.ok(new ShellAuditLog({ stateDir: a.config.stateDir }).read().some((e) => e.event === 'deny' && e.direction === 'out'))
  assert.equal(new ShellAuditLog({ stateDir: b.config.stateDir }).read().find((e) => e.event === 'deny').reason, 'not-granted')
})

test('打开终端、看会话和终止会话只有管理员能用', async (t) => {
  const mesh = await fixture(t, {})
  const nonOperator = { id: 'probe', agentId: 'one', deliveryMode: 'manual-inbox' }
  for (const [method, args] of [
    ['shell.open', { to: 'cloud', publicKey: 'ssh-ed25519 AAAA' }],
    ['shell.sessions', {}],
    ['shell.kill', { sessionId: 'shl-x' }],
  ])
    await assert.rejects(mesh.host.command(nonOperator, method, args), (e) => e.code === -32004 && e.message === 'Operator command required')
})

test('命令行 shell sessions 和 shell kill', async (t) => {
  const mesh = await fixture(t, {})
  const admin = join(mesh.test.directory, 'admin.json')
  writeFileSync(admin, `${JSON.stringify({ token: mesh.adminToken, socket: mesh.socket })}\n`, { mode: 0o600 })
  const listed = await cliMain(['shell', 'sessions', '--admin-file', admin, '--json'])
  assert.equal(listed, 0)
  const sessions = new ShellSessionFiles({ stateDir: mesh.config.stateDir })
  sessions.write({
    sessionId: 'shl-cli0001',
    status: 'awaiting',
    from: 'mac-primary/@operator',
    unixUser: 'root',
    mode: 'pty',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  })
  await cliMain(['shell', 'sessions', '--admin-file', admin, '--json'])
  const killed = await cliMain(['shell', 'kill', 'shl-cli0001', '--admin-file', admin])
  assert.equal(killed, 0)
  assert.equal(sessions.read('shl-cli0001'), null)
  await assert.rejects(cliMain(['shell', 'kill', 'shl-missing0', '--admin-file', admin]))
})

test('命令行 shell <节点>：签发后打开系统 ssh，结束后回报退出码', async (t) => {
  if (!KEYGEN) return t.skip('ssh-keygen unavailable')
  const a = await fixture(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
  const b = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: structuredClone(SHELL_ON),
    },
  })
  link(a, 'cloud', b)
  const admin = join(a.test.directory, 'admin.json')
  writeFileSync(admin, `${JSON.stringify({ token: a.adminToken, socket: a.socket })}\n`, { mode: 0o600 })
  // PATH 上的假 ssh：记下参数后以 42 退出。
  const bin = join(tmpRoot(), 'bin')
  mkdirSync(bin)
  const mark = join(tmpRoot(), 'ssh.argv')
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$MESH_SSH_MARK"\nexit 42\n')
  chmodSync(join(bin, 'ssh'), 0o755)
  const env = { MESH_SSH_MARK: mark, PATH: `${bin}:${process.env.PATH}` }
  const oldPath = process.env.PATH
  const oldMark = process.env.MESH_SSH_MARK
  process.env.PATH = env.PATH
  process.env.MESH_SSH_MARK = env.MESH_SSH_MARK
  try {
    const code = await cliMain(['shell', 'cloud', '--admin-file', admin])
    assert.equal(code, 0)
  } finally {
    process.env.PATH = oldPath
    if (oldMark === undefined) delete process.env.MESH_SSH_MARK
    else process.env.MESH_SSH_MARK = oldMark
  }
  const argv = readFileSync(mark, 'utf8')
  assert.match(argv, /-tt/)
  assert.match(argv, /root@100\.64\.0\.9/)
  assert.match(argv, /CertificateFile=.*id-cert\.pub/)
  assert.match(argv, /StrictHostKeyChecking=accept-new/)
  const ended = new ShellAuditLog({ stateDir: a.config.stateDir }).read().find((e) => e.event === 'session-end' && e.direction === 'out')
  assert.equal(ended.exitCode, 42)
  const remote = new ShellAuditLog({ stateDir: b.config.stateDir }).read().find((e) => e.event === 'certify')
  assert.match(remote.sessionId, /^shl-/)
})

withKeygen('从发起节点终止终端：转给目标节点执行，两边都记审计', async (t) => {
  // 先启动会话进程再启动节点：节点一启动就查一次进程，这样它一定看得到。
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
  try {
    const a = await fixture(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
    const b = await fixture(t, {
      config: {
        nodeId: 'cloud-primary',
        alias: 'cloud',
        peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
        shell: structuredClone(SHELL_ON),
      },
    })
    link(a, 'cloud', b)
    const opened = await a.host.command(operator, 'shell.open', { to: 'cloud', publicKey: freshKey(tmpRoot()) })
    const remoteSessions = new ShellSessionFiles({ stateDir: b.config.stateDir })
    remoteSessions.update(opened.sessionId, { status: 'running', pid: child.pid, pgid: child.pid, startedAt: new Date().toISOString() })
    const r = await a.host.command(operator, 'shell.kill', { sessionId: opened.sessionId })
    assert.equal(r.killed, true)
    assert.equal(remoteSessions.read(opened.sessionId), null)
    const kill = new ShellAuditLog({ stateDir: b.config.stateDir }).read().find((e) => e.event === 'kill')
    assert.equal(kill.sessionId, opened.sessionId)
    assert.equal(kill.killedBy, 'mac-primary/@operator')
    assert.equal(kill.exitReason, 'killed-by-operator')
    await until(() => {
      try {
        process.kill(child.pid, 0)
        return false
      } catch (e) {
        return e.code === 'ESRCH'
      }
    })
    assert.equal((await a.host.command(operator, 'shell.sessions', {})).sessions.length, 0)
    const outKill = new ShellAuditLog({ stateDir: a.config.stateDir }).read().find((e) => e.event === 'kill' && e.direction === 'out')
    assert.equal(outKill.sessionId, opened.sessionId)
    assert.equal(outKill.reason, 'killed-by-operator')
    // 重复终止返回成功。
    const again = await a.host.command(operator, 'shell.kill', { sessionId: opened.sessionId })
    assert.equal(again.already, true)
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }
})

withKeygen('终止请求：只能终止自己节点发起的会话，调用方要是管理员或发起人', async (t) => {
  const a = await fixture(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
  const b = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: structuredClone(SHELL_ON),
    },
  })
  link(a, 'cloud', b)
  const opened = await a.host.command(operator, 'shell.open', { to: 'cloud', publicKey: freshKey(tmpRoot()) })
  const sessions = new ShellSessionFiles({ stateDir: b.config.stateDir })
  await assert.rejects(
    b.host.nodeRpc('mac-primary', 'mesh.shell.kill', { node: 'rogue-node', caller: '@operator', sessionId: opened.sessionId }),
    (e) => e.code === -32004,
  )
  await assert.rejects(
    b.host.nodeRpc('mac-primary', 'mesh.shell.kill', { node: 'mac-primary', caller: 'dsh', sessionId: opened.sessionId }),
    (e) => e.code === -32004,
  )
  await assert.rejects(
    b.host.nodeRpc('mac-primary', 'mesh.shell.kill', { node: 'mac-primary', caller: '@operator', sessionId: 'shl-nope000' }),
    (e) => e.code === -32004,
  )
  const denials = new ShellAuditLog({ stateDir: b.config.stateDir }).read().filter((e) => e.event === 'deny')
  assert.equal(denials.length, 3)
  assert.deepEqual(
    denials.map((e) => e.reason),
    ['not-granted', 'not-granted', 'unknown-session'],
  )
  assert.equal(sessions.read(opened.sessionId).status, 'awaiting')
})

test('收回名额：没连上的终端立即清掉，名额随即可用；重复收回不再记审计；运行中的不动', async () => {
  const { ports, events, records } = memPorts()
  ports.config.shell.grants[0].maxSessions = 1
  const service = new ShellService(ports)
  const ask = () => service.certify('mac-primary', { caller: '@operator', publicKey: PUBLIC_KEY })
  const abort = (sessionId, over = {}) => service.killRpc('mac-primary', { node: 'mac-primary', caller: '@operator', sessionId, abort: true, ...over })
  const { sessionId } = await ask()
  await assert.rejects(ask(), /session limit/i)
  assert.deepEqual(await abort(sessionId), { aborted: true, sessionId })
  assert.equal(records.size, 0)
  const { from, reason, exitReason, abortedBy } = events.at(-1)
  assert.deepEqual([from, reason, exitReason, abortedBy], ['mac-primary/@operator', 'handshake-failed', 'handshake-failed', 'mac-primary/@operator'])
  await ask()
  const count = events.length
  assert.deepEqual(await abort(sessionId), { aborted: true, sessionId, already: true })
  assert.deepEqual(await abort('shl-nope9999'), { aborted: true, sessionId: 'shl-nope9999', already: true })
  assert.equal(events.length, count)

  const record = (id, over) => records.set(id, { sessionId: id, status: 'awaiting', from: 'mac-primary/dsh', unixUser: 'root', mode: 'pty', ...over })
  record('shl-abt00002')
  await assert.rejects(abort('shl-abt00002', { caller: 'caller-a' }), (e) => e.code === -32004)
  assert.equal(events.at(-1).reason, 'not-granted')
  // 原因只认已知的两种，其余一律记成登录失败。
  await abort('shl-abt00002', { reason: 'never-connected' })
  assert.equal(events.at(-1).reason, 'never-connected')
  record('shl-abt00003')
  await abort('shl-abt00003', { reason: 'bogus' })
  assert.equal(events.at(-1).reason, 'handshake-failed')
  record('shl-abt00004', { status: 'running', pid: 424242, pgid: 424242 })
  assert.deepEqual(await abort('shl-abt00004'), { aborted: false, sessionId: 'shl-abt00004', status: 'running' })
  assert.equal(records.has('shl-abt00004'), true)
})

withKeygen('终端没连上（ssh 退出码 255）：立即请目标节点收回名额', async (t) => {
  const a = await fixture(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
  const b = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: { ...structuredClone(SHELL_ON), grants: [{ from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty'], maxSessions: 1 }] },
    },
  })
  link(a, 'cloud', b)
  const opened = await a.host.command(operator, 'shell.open', { to: 'cloud', publicKey: freshKey(tmpRoot()) })
  const remote = new ShellSessionFiles({ stateDir: b.config.stateDir })
  assert.equal(remote.read(opened.sessionId).status, 'awaiting')
  await assert.rejects(b.host.nodeRpc('mac-primary', 'mesh.shell.certify', { caller: '@operator', mode: 'pty', publicKey: freshKey(tmpRoot()) }), (e) =>
    /session limit/i.test(e.message),
  )
  const rep = await a.host.command(operator, 'shell.open', { report: { sessionId: opened.sessionId, exitCode: 255 } })
  assert.equal(rep.closed, true)
  assert.equal(remote.read(opened.sessionId), null)
  const aborted = new ShellAuditLog({ stateDir: b.config.stateDir }).read().find((e) => e.event === 'aborted')
  assert.equal(aborted.sessionId, opened.sessionId)
  assert.equal(aborted.reason, 'handshake-failed')
  assert.equal(aborted.abortedBy, 'mac-primary/@operator')
  const again = await b.host.nodeRpc('mac-primary', 'mesh.shell.certify', { caller: '@operator', mode: 'pty', publicKey: freshKey(tmpRoot()) })
  assert.match(again.sessionId, /^shl-/)
  const out = new ShellAuditLog({ stateDir: a.config.stateDir }).read()
  assert.equal(out.find((e) => e.event === 'session-end' && e.direction === 'out')?.exitCode, 255)
  assert.equal(out.find((e) => e.event === 'aborted' && e.direction === 'out')?.sessionId, opened.sessionId)
})

test('终端没连上、目标节点也联系不上：回报照样成功，名额等到期由目标节点清掉', async () => {
  const diags = []
  const { ports, events } = memPorts({
    config: {
      nodeId: 'mac-primary',
      peers: { 'cloud-primary': { alias: 'cloud', baseUrl: 'https://synthetic.invalid', inboundToken: 'synthetic-inbound-token' } },
    },
    peer: {
      rpc: async (_key, method) => {
        if (method === 'mesh.shell.certify')
          return { sessionId: 'shl-rc0001', certificate: 'c', unixUser: 'root', sshdHost: 'h', sshdPort: 22, hostPublicKey: null, expiresAt: 'x' }
        throw new Error('peer unreachable')
      },
    },
    diagnose: (e) => diags.push(e),
  })
  const s = new ShellService(ports)
  const opened = await s.open(operator, { to: 'cloud', publicKey: 'ssh-ed25519 AAAA' })
  const rep = await s.open(operator, { report: { sessionId: opened.sessionId, exitCode: 255 } })
  assert.deepEqual(rep, { closed: true, sessionId: 'shl-rc0001' })
  assert.equal(diags.length, 1)
  assert.equal(
    events.some((e) => e.event === 'aborted'),
    false,
  )
  const rep2 = await s.open(operator, { report: { sessionId: 'shl-rc0001', exitCode: 255 } })
  assert.equal(rep2.closed, true)
})

withKeygen('命令行 shell <节点>：ssh 登录失败时名额立即收回', async (t) => {
  const a = await fixture(t, { config: { nodeId: 'mac-primary', alias: 'mac' } })
  const b = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: structuredClone(SHELL_ON),
    },
  })
  link(a, 'cloud', b)
  const admin = join(a.test.directory, 'admin.json')
  writeFileSync(admin, `${JSON.stringify({ token: a.adminToken, socket: a.socket })}\n`, { mode: 0o600 })
  const bin = join(tmpRoot(), 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nexit 255\n')
  chmodSync(join(bin, 'ssh'), 0o755)
  const printed = []
  const oldLog = console.log
  const oldPath = process.env.PATH
  console.log = (v) => printed.push(v)
  process.env.PATH = `${bin}:${oldPath}`
  try {
    const code = await cliMain(['shell', 'cloud', '--admin-file', admin])
    assert.equal(code, 0)
  } finally {
    console.log = oldLog
    process.env.PATH = oldPath
  }
  const result = JSON.parse(printed.at(-1))
  assert.equal(result.exitCode, 255)
  assert.equal(new ShellSessionFiles({ stateDir: b.config.stateDir }).read(result.sessionId), null)
  const aborted = new ShellAuditLog({ stateDir: b.config.stateDir }).read().find((e) => e.event === 'aborted')
  assert.equal(aborted.sessionId, result.sessionId)
  assert.equal(aborted.reason, 'handshake-failed')
})

test('诊断：授权表和 sshd 的身份名单对不上时，列出缺的行和补上的命令', async (t) => {
  const dir = tmpRoot()
  const shell = {
    enabled: true,
    grants: [
      { from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty'] },
      { from: 'mac-primary/codex', unixUser: 'root', modes: ['exec'] },
      { from: 'mac-primary/@operator', unixUser: 'runner', modes: ['pty'] },
    ],
  }
  writeFileSync(join(dir, 'root'), '# mesh principals\nmesh:mac-primary/@operator\nmesh:stale-node/@operator\n')
  const r = checkShellPrincipals(shell, { principalsDir: dir })
  assert.equal(r.status, 'inconsistent')
  const root = r.users.find((u) => u.unixUser === 'root')
  assert.equal(root.status, 'missing-lines')
  assert.deepEqual(root.missing, ['mesh:mac-primary/codex'])
  assert.deepEqual(root.stale, ['mesh:stale-node/@operator'])
  assert.ok(root.fix[0].includes(join(dir, 'root')) && root.fix[0].includes('mesh:mac-primary/codex'), `fix 不含路径与行内容: ${root.fix}`)
  const runner = r.users.find((u) => u.unixUser === 'runner')
  assert.equal(runner.status, 'missing-file')
  assert.deepEqual(runner.missing, ['mesh:mac-primary/@operator'])
  assert.match(runner.fix[0], /tee/)
  assert.match(runner.fix[1], /chmod 644/)
  const unreadable = checkShellPrincipals(shell, { principalsDir: dir, readFile: () => null })
  assert.equal(unreadable.status, 'unverifiable')
  assert.match(unreadable.users.find((u) => u.unixUser === 'root').reason, /cannot be read/)
  for (const off of [undefined, { enabled: false }]) {
    const rr = checkShellPrincipals(off, { principalsDir: dir })
    assert.equal(rr.status, 'unverifiable')
    assert.ok(rr.reason, 'unverifiable 必须附原因')
  }
  writeFileSync(join(dir, 'root'), 'mesh:mac-primary/@operator\nmesh:mac-primary/codex\n')
  writeFileSync(join(dir, 'runner'), 'mesh:mac-primary/@operator\n')
  const ok = checkShellPrincipals(shell, { principalsDir: dir })
  assert.equal(ok.status, 'ok')
  // 节点级授权在名单里是一行 mesh:<节点>。
  const wildcard = { enabled: true, grants: [{ from: 'mac-primary/*', unixUser: 'wild', modes: ['pty', 'exec'] }] }
  writeFileSync(join(dir, 'wild'), 'mesh:mac-primary\n')
  assert.equal(checkShellPrincipals(wildcard, { principalsDir: dir }).status, 'ok')
  // 本节点自己的授权不经过 sshd，名单里不用写，写了的算多余。
  const own = { enabled: true, grants: [...wildcard.grants, { from: 'cloud-primary/*', unixUser: 'wild', modes: ['exec'] }] }
  assert.equal(checkShellPrincipals(own, { nodeId: 'cloud-primary', principalsDir: dir }).status, 'ok')
  writeFileSync(join(dir, 'wild'), 'mesh:mac-primary\nmesh:cloud-primary\n')
  assert.deepEqual(checkShellPrincipals(own, { nodeId: 'cloud-primary', principalsDir: dir }).users[0].stale, ['mesh:cloud-primary'])
  const mesh = await fixture(t, {})
  const doctor = await mesh.host.command(operator, 'doctor', {})
  assert.equal(doctor.shell.principals.status, 'unverifiable')
  assert.ok(doctor.shell.principals.reason)
})

test('控制台数据：在线会话和最近的审计', async (t) => {
  const mesh = await fixture(t, {})
  const sessions = new ShellSessionFiles({ stateDir: mesh.config.stateDir })
  sessions.write({
    sessionId: 'shl-obs0001',
    status: 'awaiting',
    from: 'mac-primary/@operator',
    unixUser: 'root',
    mode: 'pty',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  })
  const audit = new ShellAuditLog({ stateDir: mesh.config.stateDir })
  audit.append({ event: 'certify', direction: 'in', sessionId: 'shl-obs0001', from: 'mac-primary/@operator' })
  const section = await mesh.host.observation.local('shell', {})
  assert.equal(section.sessions.length, 1)
  assert.equal(section.sessions[0].sessionId, 'shl-obs0001')
  assert.equal(section.sessions[0].direction, 'in')
  assert.equal(section.sessions[0].status, 'awaiting')
  assert.ok(section.audit.some((e) => e.event === 'certify' && e.sessionId === 'shl-obs0001'))
})
