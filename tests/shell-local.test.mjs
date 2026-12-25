import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { localShell } from '../packages/device/shell/lib/io/local-shell.js'
import { systemShell } from '../packages/device/shell/lib/io/system.js'
import { ShellService } from '../packages/device/shell/lib/service.js'
import { operator, tmpRoot, until } from './helpers.mjs'

// 目标是本机：直接启动进程，授权、登记、终止和审计与其他节点来的会话一样。这里的命令都真的执行。

// 测试进程可能就在某个 systemd 服务里；放进 scope 的情况单独验。
delete process.env.INVOCATION_ID

const { username, homedir } = userInfo()
const GRANT = { from: 'cloud-primary/*', unixUser: username, modes: ['exec'] }
const setup = (t, { shell = {}, stateDir = tmpRoot() } = {}) => {
  const faults = []
  const { ports } = systemShell({
    config: { nodeId: 'cloud-primary', alias: 'cloud', stateDir, peers: {}, shell: { enabled: true, sshd: { host: 'h' }, grants: [GRANT], ...shell } },
    peer: { rpc: async () => assert.fail('本机执行不找其他节点') },
    safe: String,
    diagnose: (e) => faults.push(e),
  })
  ports.link = () => assert.fail('本机执行不连 SSH')
  ports.sign = () => assert.fail('本机执行不签证书')
  const service = new ShellService(ports)
  t.after(() => service.close())
  const exec = (command, extra = {}, signal) => service.exec(operator, { to: 'cloud', command, ...extra }, signal)
  const audit = () => ports.audit.read()
  return { service, ports, exec, audit, stateDir, faults }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const pidFrom = (file) => until(() => existsSync(file) && Number(readFileSync(file, 'utf8')))

test('本机执行：几种写法都认得本机，不签证书也不连 SSH，结果和审计齐全', async (t) => {
  const { service, exec, audit, ports } = setup(t)
  for (const to of ['cloud-primary', 'cloud-primary/dsh', 'cloud'])
    assert.equal((await service.exec({ agentId: 'dsh' }, { to, command: 'echo hi; exit 3' })).exitCode, 3)
  const result = await exec('cat; pwd; echo "$LANG"; echo oops >&2; exit 7', {
    stdin: Buffer.from('输入\n').toString('base64'),
    cwd: '/',
    env: { LANG: 'C' },
    timings: true,
  })
  assert.match(result.sessionId, /^shl-/)
  assert.deepEqual([result.exitCode, result.exitReason, result.stdout, result.stderr], [7, 'exited', '输入\n/\nC\n', 'oops\n'])
  assert.deepEqual(result.timings, { totalMs: result.durationMs })
  assert.deepEqual(service.sessions().sessions, [])

  await service.sweep()
  assert.deepEqual(ports.sessions.list(), [])
  const events = audit().filter((e) => e.sessionId === result.sessionId)
  assert.deepEqual(
    events.map((e) => [e.event, e.direction, e.from, e.unixUser]),
    [
      ['exec-requested', 'in', 'cloud-primary/@operator', username],
      ['exec-finished', 'in', 'cloud-primary/@operator', username],
    ],
  )
  assert.deepEqual([events[0].grant, events[0].grantMatchType], ['cloud-primary/*', 'node-wildcard'])
  const { remoteExitCode, exitReason, bytesOut, bytesErr, command } = events[1]
  assert.deepEqual([remoteExitCode, exitReason, bytesOut, bytesErr], [7, 'exited', 11, 5])
  assert.match(command, /^cat; pwd/)
  assert.equal(audit().filter((e) => e.event === 'exec-finished').length, 4)
})

test('本机执行：从账号主目录开始，环境和登录后的一样，守护自己的变量一个也不带', async (t) => {
  const { exec } = setup(t)
  process.env.MESH_FIXTURE_SECRET = 'synthetic-secret'
  t.after(() => {
    delete process.env.MESH_FIXTURE_SECRET
  })
  const { stdout } = await exec('pwd; env')
  const [cwd, ...lines] = stdout.trim().split('\n')
  const env = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
  assert.equal(cwd, homedir)
  assert.deepEqual([env.HOME, env.USER, env.LOGNAME], [homedir, username, username])
  assert.ok(env.PATH.includes('/usr/bin'))
  assert.ok(env.SHELL)
  assert.equal(env.MESH_FIXTURE_SECRET, undefined)
  assert.equal(env.NODE_TEST_CONTEXT, undefined)
})

test('本机执行：守护是 systemd 服务时，命令放进自己的 scope，后台进程不随守护重启结束', {
  skip: process.platform !== 'linux' || process.getuid() !== 0,
}, (t) => {
  t.after(() => {
    delete process.env.INVOCATION_ID
  })
  const plain = localShell().start('true')
  assert.deepEqual([plain.args, plain.cwd], [['-c', 'true'], homedir])
  process.env.INVOCATION_ID = 'synthetic'
  const scoped = localShell().start('true')
  assert.equal(scoped.file, 'systemd-run')
  assert.deepEqual(scoped.args.slice(-4), ['--', plain.file, '-c', 'true'])
  assert.ok(scoped.args.includes('--scope'))
  assert.equal(scoped.env.INVOCATION_ID, undefined)
})

test('本机执行没有授权就拒绝：停用、没有这个调用方、只放行终端、授权的是别的系统账号', async (t) => {
  for (const [shell, reason] of [
    [{ enabled: false }, 'not-enabled'],
    [{ grants: [] }, 'not-granted'],
    [{ grants: [{ ...GRANT, from: 'cloud-primary/dsh' }] }, 'not-granted'],
    [{ grants: [{ ...GRANT, modes: ['pty'] }] }, 'not-granted'],
    [{ grants: [{ ...GRANT, unixUser: 'someone-else' }] }, 'user-mismatch'],
  ]) {
    const { exec, audit, stateDir } = setup(t, { shell })
    await assert.rejects(exec(`touch ${stateDir}/ran`), (e) => e.code === -32004 && e.reason === reason.toUpperCase().replace('-', '_'))
    assert.equal(existsSync(join(stateDir, 'ran')), false)
    const [denied] = audit()
    assert.deepEqual([denied.event, denied.direction, denied.reason, denied.from], ['deny', 'in', reason, 'cloud-primary/@operator'])
    assert.deepEqual([denied.requester.principal, denied.target.mode], ['@self', 'exec'])
  }
})

test('本机执行：不能对本机打开终端', async (t) => {
  const { service } = setup(t)
  await assert.rejects(service.open(operator, { to: 'cloud', publicKey: 'ssh-ed25519 AAAA' }), /open a terminal here directly/)
})

test('本机执行：超时和取消终止整个进程组，后台子进程也不留', async (t) => {
  const { exec, service, audit, stateDir } = setup(t)
  const command = (name) => `sleep 300 & echo $! > ${join(stateDir, name)}; echo begin; sleep 300`
  const late = await exec(command('late'), { timeoutMs: 1000 })
  assert.deepEqual([late.exitCode, late.exitReason, late.stdout], [null, 'timeout', 'begin\n'])
  assert.equal(alive(await pidFrom(join(stateDir, 'late'))), false)

  const controller = new AbortController()
  const canceled = exec(command('canceled'), {}, controller.signal)
  const pid = await pidFrom(join(stateDir, 'canceled'))
  controller.abort()
  assert.deepEqual([(await canceled).exitCode, (await canceled).exitReason], [null, 'canceled'])
  await until(() => !alive(pid))
  await service.sweep()
  assert.deepEqual(
    audit()
      .filter((e) => e.event === 'exec-finished')
      .map((e) => [e.exitReason, e.remoteExitCode])
      .sort(),
    [
      ['canceled', null],
      ['timeout', null],
    ],
  )
})

test('本机执行：执行期间能看到，也能用 shell kill 终止', async (t) => {
  const { exec, service, audit } = setup(t)
  const running = exec('sleep 300')
  const [shown] = await until(() => {
    const { sessions } = service.sessions()
    return sessions.length ? sessions : false
  })
  assert.deepEqual(
    [shown.direction, shown.from, shown.target, shown.mode, shown.status, shown.unixUser],
    ['in', 'cloud-primary/@operator', 'cloud-primary', 'exec', 'running', username],
  )
  assert.equal((await service.kill(operator, shown.sessionId)).killed, true)
  assert.deepEqual([(await running).exitCode, (await running).exitReason], [null, 'killed'])
  await service.sweep()
  // 刚启动就被终止，审计里也看得到执行的是什么命令
  assert.deepEqual(
    audit().map((e) => [e.event, e.command, e.exitReason]),
    [
      ['exec-requested', 'sleep 300', undefined],
      ['kill', undefined, 'killed-by-operator'],
    ],
  )
})

test('停机时终止还在跑的本机命令；下次启动按登记补审计', async (t) => {
  const first = setup(t)
  const running = first.exec('sleep 300')
  await until(() => first.service.sessions().sessions.length)
  const [{ pid }] = first.ports.sessions.list()
  await first.service.close()
  assert.equal((await running).exitReason, 'canceled')
  assert.equal(alive(pid), false)
  const second = setup(t, { stateDir: first.stateDir })
  await second.service.sweep()
  assert.equal(second.audit().at(-1).exitReason, 'shutdown')
  assert.deepEqual(second.ports.sessions.list(), [])
})

test('守护异常退出留下的本机命令：还在跑的留到时限再终止，已经不在的记为孤儿', async (t) => {
  const { service, ports, audit } = setup(t)
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  t.after(() => child.kill('SIGKILL'))
  const record = (sessionId, over) => ({
    sessionId,
    from: 'cloud-primary/@operator',
    unixUser: username,
    mode: 'exec',
    local: true,
    status: 'running',
    command: 'sleep 300',
    startedAt: new Date(Date.now() - 10000).toISOString(),
    maxSessionMs: 60000,
    pid: child.pid,
    pgid: child.pid,
    ...over,
  })
  ports.sessions.write(record('shl-left0001'))
  ports.sessions.write(record('shl-left0002', { pid: 2 ** 22 + 1, pgid: 2 ** 22 + 1 }))
  await service.sweep()
  assert.deepEqual(
    ports.sessions.list().map((r) => r.sessionId),
    ['shl-left0001'],
  )
  assert.equal(audit().at(-1).exitReason, 'orphaned')
  assert.equal(alive(child.pid), true)
  ports.sessions.update('shl-left0001', { maxSessionMs: 5000 })
  await service.sweep()
  await exited
  assert.equal(audit().at(-1).exitReason, 'max-duration')
  assert.deepEqual(ports.sessions.list(), [])
})

test('本机传文件：就是在本机复制一份', async (t) => {
  const { service, audit, stateDir } = setup(t)
  const payload = Buffer.alloc(3 * 1024 * 1024 + 17, 'mesh传文件')
  const local = join(stateDir, 'local.bin')
  const remote = join(stateDir, "dir with ' quote", 'remote.bin')
  writeFileSync(local, payload)
  const pushed = await service.transfer(operator, { to: 'cloud', direction: 'push', local, remote })
  assert.deepEqual([pushed.node, pushed.bytes], ['cloud-primary', payload.length])
  assert.ok(readFileSync(remote).equals(payload))
  await service.transfer(operator, { to: 'cloud', direction: 'pull', local: join(stateDir, 'back', 'back.bin'), remote })
  assert.ok(readFileSync(join(stateDir, 'back', 'back.bin')).equals(payload))
  assert.deepEqual(
    audit()
      .filter((e) => e.event === 'transfer')
      .map((e) => [e.direction, e.outcome, e.bytes]),
    [
      ['push', 'ok', payload.length],
      ['pull', 'ok', payload.length],
    ],
  )
})
