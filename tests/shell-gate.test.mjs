import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ShellAuditLog, ShellSessionFiles } from '../packages/device/shell/lib/io/files.js'
import { certKeyId, loginKeyIds, runShellGate } from '../packages/device/shell/lib/io/gate.js'
import { ShellService } from '../packages/device/shell/lib/service.js'
import { keygenAvailable } from './helpers/keygen.mjs'
import { tmpRoot } from './helpers.mjs'

// 目标机的入口程序：按证书编号核对登记，放行终端或共用连接上的一条命令。

const withKeygen = keygenAvailable() ? test : test.skip
const ED25519 = 'ssh-ed25519-cert-v01@openssh.com'
const SSHD_PID = 8888
const REMOTE = { SSH_CONNECTION: '100.64.0.9 51234 100.64.0.8 22' }

// OpenSSH 证书的二进制格式（PROTOCOL.certkeys）：字符串带 4 字节长度前缀；nonce 之后是随算法而异的公钥字段，
// 再依次是 serial、type、key ID、principals 等。结构与真实证书一致，只在测试里用。
const wstr = (v) => {
  const b = typeof v === 'string' ? Buffer.from(v, 'utf8') : v
  const l = Buffer.alloc(4)
  l.writeUInt32BE(b.length)
  return Buffer.concat([l, b])
}
const w32 = (n) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const w64 = (n) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(BigInt(n))
  return b
}
const certBlob = ({ type = ED25519, keyId = 'shl-cert001', principals = ['mesh:mac-primary/@operator'], keyFields = [randomBytes(32)] } = {}) =>
  Buffer.concat([
    wstr(type),
    wstr(randomBytes(32)),
    ...keyFields.map(wstr),
    w64(7),
    w32(1),
    wstr(keyId),
    wstr(Buffer.concat(principals.map(wstr))),
    w64(0),
    w64(Math.floor(Date.now() / 1000) + 600),
    wstr(''),
    wstr(''),
    wstr(''),
    wstr(randomBytes(96)),
    wstr(randomBytes(64)),
  ])
/** sshd 写出的登录信息，每行 `publickey <类型> <base64>`。 */
const authInfo = (...lines) => {
  const file = join(tmpRoot(), 'userauth')
  writeFileSync(file, `${lines.join('\n')}\n`)
  return { SSH_USER_AUTH: file }
}
const certLogin = (keyId) => authInfo(`publickey ${ED25519} ${certBlob({ keyId }).toString('base64')}`)

const setup = () => {
  const stateDir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir })
  const audit = new ShellAuditLog({ stateDir })
  return { stateDir, sessions, audit }
}
const awaiting = (sessionId, over = {}) => ({ sessionId, status: 'awaiting', from: 'mac-primary/@operator', unixUser: 'root', mode: 'pty', ...over })
const LEASE = 'lease-gate001'
const leased = (over = {}) => ({ ...awaiting(LEASE), status: 'leased', mode: 'exec-lease', ...over })
const underSshd = (cmd) => ({ status: 0, stdout: cmd === 'ps' ? '1 sshd\n' : '', stderr: '' })
const sink = () => {
  const chunks = []
  return { write: (chunk) => chunks.push(Buffer.from(chunk)), text: () => Buffer.concat(chunks).toString() }
}
/** 假的登录 shell：记下启动参数，随即以 code 退出。 */
const fakeShell =
  (code, record = {}) =>
  (file, args) => {
    record.argv = [file, ...args]
    record.onSpawn?.()
    return { on: (event, done) => event === 'exit' && setImmediate(() => done(code, null)) }
  }
/** 跑一次入口程序，收下输出。 */
const gate = async (stateDir, opts) => {
  const stdout = sink()
  const stderr = sink()
  const env = { SHELL: '/bin/sh', ...REMOTE, ...opts.env }
  const code = await runShellGate({ stateDir, ppid: SSHD_PID, spawnSync: underSshd, stdout, stderr, ...opts, env })
  return { code, stdout: stdout.text(), stderr: stderr.text() }
}
/** 被拒：不启动任何进程，原因写给对方，审计留一条，退出码 255。 */
const assertRejected = async ({ stateDir, audit }, opts, { what, sessionId, reason }) => {
  const result = await gate(stateDir, { spawn: () => assert.fail('被拒的登录不能执行任何命令'), ...opts })
  assert.deepEqual(result, { code: 255, stdout: '', stderr: `agent-mesh: ${what} rejected (${reason})\n` })
  const denied = audit.read().at(-1)
  assert.deepEqual(
    [denied.event, denied.direction, denied.sessionId, denied.reason, denied.exitReason, denied.remoteAddress],
    ['deny', 'in', sessionId, reason, reason, '100.64.0.9'],
  )
}

test('从登录信息里读证书编号；普通公钥、类型对不上和残缺的都读不出来', () => {
  const rsa = 'ssh-rsa-cert-v01@openssh.com'
  const rsaBlob = certBlob({ type: rsa, keyId: 'shl-rsa0001', keyFields: [randomBytes(3), randomBytes(256)] }).toString('base64')
  assert.equal(certKeyId(rsa, rsaBlob), 'shl-rsa0001')
  assert.equal(certKeyId(ED25519, 'AAAA'), null)
  const good = `publickey ${ED25519} ${certBlob().toString('base64')}`
  assert.deepEqual(loginKeyIds(authInfo('password', good, `publickey ${rsa} ${rsaBlob}`)), ['shl-cert001', 'shl-rsa0001'])
  const plain = Buffer.concat([wstr('ssh-ed25519'), wstr(randomBytes(32))]).toString('base64')
  for (const line of [
    `publickey ssh-ed25519 ${plain}`,
    `publickey ${ED25519} !!!not-base64!!!`,
    `publickey ${ED25519} ${Buffer.from('short').toString('base64')}`,
    `publickey ${ED25519} ${randomBytes(64).toString('base64')}`,
    `publickey ${rsa} ${certBlob().toString('base64')}`,
    `publickey ${ED25519}`,
    `publickey ssh-unknown-cert-v01@openssh.com ${certBlob().toString('base64')}`,
  ])
    assert.deepEqual(loginKeyIds(authInfo(line)), [], line.slice(0, 60))
  assert.deepEqual(loginKeyIds({}), [])
  assert.deepEqual(loginKeyIds({ SSH_USER_AUTH: '/nonexistent' }), [])
})

withKeygen('读出来的编号与 ssh-keygen 签发的证书一致', () => {
  const dir = tmpRoot()
  const keygen = (...args) => execFileSync('ssh-keygen', args, { encoding: 'utf8' })
  keygen('-q', '-t', 'ed25519', '-f', join(dir, 'ca'), '-N', '')
  keygen('-q', '-t', 'ed25519', '-f', join(dir, 'k'), '-N', '')
  keygen('-q', '-s', join(dir, 'ca'), '-I', 'shl-real001', '-n', 'mesh:mac-primary/@operator', '-V', '+5m', join(dir, 'k.pub'))
  const [type, blob] = readFileSync(join(dir, 'k-cert.pub'), 'utf8').trim().split(/\s+/)
  assert.deepEqual(loginKeyIds(authInfo(`publickey ${type} ${blob}`)), ['shl-real001'])
  assert.match(keygen('-L', '-f', join(dir, 'k-cert.pub')), /Key ID: "shl-real001"/)
})

test('终端：登记改成运行中再打开登录 shell，结束后写回退出码，由守护补首尾两条审计', async () => {
  const { stateDir, sessions, audit } = setup()
  sessions.write(awaiting('shl-flow001'))
  const shell = {
    onSpawn: () => {
      shell.running = sessions.read('shl-flow001')
    },
  }
  const { code } = await gate(stateDir, { env: { SHELL: '/bin/zsh', SSH_TTY: '/dev/ttys001', ...certLogin('shl-flow001') }, spawn: fakeShell(3, shell) })
  assert.equal(code, 3)
  assert.deepEqual(shell.argv, ['/bin/zsh', '-l'])
  assert.deepEqual([shell.running.status, shell.running.pid, shell.running.pgid], ['running', process.pid, process.pid])
  const ended = sessions.read('shl-flow001')
  assert.deepEqual([ended.status, ended.exitCode, ended.exitReason], ['ended', 3, 'exited'])
  assert.ok(ended.startedAt && ended.endedAt)

  await new ShellService({ config: { nodeId: 'cloud-primary' }, audit, sessions }).sweep()
  const events = audit.read()
  assert.deepEqual(
    events.map((e) => [e.event, e.sessionId]),
    [
      ['session-start', 'shl-flow001'],
      ['session-end', 'shl-flow001'],
    ],
  )
  assert.equal(events[1].exitCode, 3)
  assert.equal(sessions.read('shl-flow001'), null)
})

test('终端：没有登记的、用过的、带命令的登录都拒绝，原来的登记不变', async () => {
  const f = setup()
  const what = 'session'
  const plain = authInfo(`publickey ssh-ed25519 ${Buffer.concat([wstr('ssh-ed25519'), wstr(randomBytes(32))]).toString('base64')}`)
  for (const env of [{}, { SSH_ORIGINAL_COMMAND: 'uname -a' }, plain])
    await assertRejected(f, { env }, { what, sessionId: null, reason: 'session-unregistered' })
  // 审计里记下证书编号，方便查是哪一张；不是本系统签发的编号也记。
  for (const keyId of ['shl-zzz9999', 'someone-else'])
    await assertRejected(f, { env: certLogin(keyId) }, { what, sessionId: keyId, reason: 'session-unregistered' })
  const env = certLogin('shl-used001')
  for (const status of ['running', 'ended']) {
    f.sessions.write(awaiting('shl-used001', { status }))
    await assertRejected(f, { env }, { what, sessionId: 'shl-used001', reason: 'session-used' })
    assert.equal(f.sessions.read('shl-used001').status, status)
  }
  f.sessions.write(awaiting('shl-used001'))
  await assertRejected(f, { env: { ...env, SSH_ORIGINAL_COMMAND: 'uname -a' } }, { what, sessionId: 'shl-used001', reason: 'terminal-only' })
  assert.equal(f.sessions.read('shl-used001').status, 'awaiting')
})

test('共用连接上的一条命令：去掉首行序号再执行，输出原样转发，字节数和退出码写回登记', async () => {
  const { stateDir, sessions, audit } = setup()
  const issued = { certKeyId: LEASE, grant: 'mac-primary/*', grantMatchType: 'node-wildcard', remoteAddress: '100.64.0.9' }
  sessions.write(leased(issued))
  const command = 'printf "hello\\n"; printf "warn\\n" >&2; exit 42'
  const result = await gate(stateDir, { env: { ...certLogin(LEASE), SSH_ORIGINAL_COMMAND: `#mesh-exec:1\n${command}` } })
  assert.deepEqual(result, { code: 42, stdout: 'hello\n', stderr: 'warn\n' })
  assert.equal(sessions.readConn(LEASE), String(SSHD_PID))
  const { startedAt, endedAt, ...record } = sessions.read(`${LEASE}~1`)
  assert.ok(startedAt && endedAt)
  assert.deepEqual(record, {
    schema: 'mesh.shell-session/1',
    sessionId: `${LEASE}~1`,
    leaseId: LEASE,
    seq: 1,
    ...issued,
    from: 'mac-primary/@operator',
    unixUser: 'root',
    mode: 'exec',
    status: 'ended',
    pid: process.pid,
    pgid: process.pid,
    sshdPid: SSHD_PID,
    command,
    exitCode: 42,
    exitReason: 'exited',
    bytesOut: 6,
    bytesErr: 5,
  })
  assert.deepEqual(audit.read(), [])
})

test('共用连接：执行途中登记已经被守护收走，结束时不再写回来', async () => {
  const { stateDir, sessions } = setup()
  sessions.write(leased())
  const spawn = fakeShell(0, { onSpawn: () => sessions.remove(`${LEASE}~1`) })
  await gate(stateDir, { session: LEASE, env: { SSH_ORIGINAL_COMMAND: '#mesh-exec:1\ntrue' }, spawn })
  assert.equal(sessions.read(`${LEASE}~1`), null)
})

test('共用连接：对不上登记、格式不对、不在这条连接上、序号用过的都拒绝，不登记也不执行', async () => {
  const f = setup()
  const { sessions } = f
  const rejected = (reason, original, over = {}) =>
    assertRejected(f, { session: LEASE, env: { SSH_ORIGINAL_COMMAND: original }, ...over }, { what: 'exec lease', sessionId: LEASE, reason })
  await rejected('lease-invalid', '#mesh-exec:1\necho 1')
  sessions.write(leased({ status: 'awaiting' }))
  await rejected('lease-invalid', '#mesh-exec:1\necho 1')

  sessions.write(leased())
  for (const empty of [undefined, '', '#mesh-exec:1\n', '#mesh-exec:1\n   \n']) await rejected('lease-no-command', empty)
  for (const bad of ['echo hello', '#mesh-exec:0\necho', '#mesh-exec:abc\necho', '#mesh-exec:1000000000\necho', '#mesh-exec:1 echo'])
    await rejected('lease-bad-header', bad)
  await rejected('lease-no-sshd', '#mesh-exec:1\necho hello', { spawnSync: () => ({ status: 0, stdout: '1 systemd\n', stderr: '' }) })
  assert.equal(sessions.readConn(LEASE), null)

  writeFileSync(sessions.connFileFor(LEASE), '9999')
  await rejected('lease-conn-mismatch', '#mesh-exec:1\necho hello')
  assert.equal(sessions.read(`${LEASE}~1`), null)

  writeFileSync(sessions.connFileFor(LEASE), String(SSHD_PID))
  const used = { ...awaiting(`${LEASE}~1`), leaseId: LEASE, seq: 1, status: 'ended', mode: 'exec' }
  sessions.write(used)
  await rejected('lease-seq-reused', '#mesh-exec:1\necho hello')
  assert.equal(sessions.read(`${LEASE}~1`).status, 'ended')
})

for (const [value, expected] of [
  ['ttys311', '/dev/ttys311'],
  ['?', undefined],
  ['??', undefined],
  ['', undefined],
])
  test(`终端设备：ps 给出 ${JSON.stringify(value)}`, { skip: process.platform === 'linux' }, async () => {
    const { stateDir, sessions } = setup()
    sessions.write(awaiting('shl-tty3110'))
    const shell = {
      onSpawn: () => {
        shell.running = sessions.read('shl-tty3110')
      },
    }
    const commands = []
    const spawnSync = (...args) => {
      commands.push(args.slice(0, 2).flat())
      return { status: 0, stdout: value }
    }
    await gate(stateDir, { session: 'shl-tty3110', spawn: fakeShell(0, shell), spawnSync })
    assert.equal(shell.running.tty, expected)
    assert.deepEqual(commands, [['ps', '-o', 'tty=', '-p', String(process.pid)]])
  })
