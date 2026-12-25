import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { alive, ends, muxDirs, sshdAvailable, sshPair } from './helpers/sshd.mjs'
import { operator, until } from './helpers.mjs'

// 真实的 sshd、ssh 和入口程序：正常使用时怎么复用连接，超时、取消和终止会影响什么。
// 没有 sshd 的机器上跳过，那里由 shell-remote.test.mjs 用假连接覆盖。断线和停机见 shell-ssh-lost.test.mjs。
const withSshd = sshdAvailable ? test : test.skip

withSshd('共用连接：命令和传文件各登录一次，之后都不再签证书', async (t) => {
  const pair = await sshPair(t)
  const exec = (command, extra = {}) => pair.source.exec(operator, { to: 'target', command, timings: true, ...extra })

  const first = await exec('printf "%s|%s|" "$HOME" "$USER"; echo oops >&2; exit 7')
  assert.equal(first.exitCode, 7)
  assert.equal(first.exitReason, 'exited')
  assert.equal(first.stderr, 'oops\n')
  assert.equal(first.stdout, `${execFileSync('sh', ['-c', `eval echo ~${pair.username}`], { encoding: 'utf8' }).trim()}|${pair.username}|`)
  assert.equal(first.timings.reused, false)
  assert.ok(first.timings.masterMs > 0)

  const second = await exec('cat; pwd; echo "$LANG"', { stdin: Buffer.from('输入\n').toString('base64'), cwd: '/', env: { LANG: 'C' } })
  assert.equal(second.stdout, '输入\n/\nC\n')
  assert.deepEqual({ ...second.timings, sshMs: 0, totalMs: 0 }, { keygenMs: 0, certifyMs: 0, masterMs: 0, sshMs: 0, totalMs: 0, reused: true })

  const payload = Buffer.alloc(3 * 1024 * 1024 + 17, 'mesh传文件')
  const local = join(pair.root, 'local.bin')
  const remote = join(pair.root, "dir with ' quote", 'remote.bin')
  writeFileSync(local, payload)
  const pushed = await pair.source.transfer(operator, { to: 'target', direction: 'push', local, remote })
  assert.equal(pushed.bytes, payload.length)
  assert.ok(readFileSync(remote).equals(payload))
  await pair.source.transfer(operator, { to: 'target', direction: 'pull', local: join(pair.root, 'back.bin'), remote })
  assert.ok(readFileSync(join(pair.root, 'back.bin')).equals(payload))

  assert.equal(pair.certified.length, 2, '两条命令一条连接，两次传文件一条连接')
  // 登录之后密钥和证书已经删掉，只剩控制套接字。
  assert.deepEqual(
    muxDirs(pair).map((dir) => readdirSync(join(pair.dirs.source, 'shell', 'mux', dir))),
    [['c'], ['c']],
  )

  // 不同调用方各用各的连接，授权和审计才分得清。
  const agent = await pair.source.exec({ agentId: 'dsh' }, { to: 'target', command: 'true' })
  assert.equal(agent.exitCode, 0)
  assert.deepEqual(
    pair.certified.map((c) => c.caller),
    ['@operator', '@operator', 'dsh'],
  )
  await pair.target.sweep()
  const finished = pair.audit('target').filter((e) => e.event === 'exec-finished')
  assert.equal(finished.length, 5)
  assert.ok(finished.every((e) => e.exitReason === 'exited' && e.grant === undefined))
  assert.deepEqual(
    pair.sessions
      .list()
      .map((r) => `${r.from} ${r.status} ${r.execCount}`)
      .sort(),
    ['source/@operator leased 2', 'source/@operator leased 2', 'source/dsh leased 1'],
  )
  assert.deepEqual(pair.faults, [])
})

withSshd('同时很多条命令：每条连接最多跑 8 条，超过时再开一条，全部成功', async (t) => {
  const pair = await sshPair(t)
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) => pair.source.exec(operator, { to: 'target', command: `sleep 0.5; echo ${i}`, timeoutMs: 600000 })),
  )
  assert.deepEqual(
    results.map((r) => r.stdout),
    Array.from({ length: 12 }, (_, i) => `${i}\n`),
  )
  assert.equal(pair.certified.length, 2)
  const perLink = Object.values(Object.groupBy(results, (r) => r.sessionId.split('~')[0])).map((list) => list.length)
  assert.deepEqual(
    perLink.sort((a, b) => a - b),
    [4, 8],
  )
})

withSshd('超时和取消只终止那一条命令，连接照用', async (t) => {
  const pair = await sshPair(t)
  const exec = (command, extra, signal) => pair.source.exec(operator, { to: 'target', command, ...extra }, signal)
  const pidFile = join(pair.root, 'pid')
  assert.equal((await exec('true')).exitCode, 0)
  const late = await exec(`echo $$ > ${pidFile}; echo begin; sleep 60`, { timeoutMs: 2500 })
  assert.deepEqual({ code: late.exitCode, reason: late.exitReason, out: late.stdout }, { code: null, reason: 'timeout', out: 'begin\n' })
  assert.ok(late.durationMs < 4300, `到时间就停，不等保持连接的进程放开管道：${late.durationMs}`)
  await until(() => !alive(Number(readFileSync(pidFile, 'utf8'))), 3000)

  const controller = new AbortController()
  const canceled = exec(`echo $$ > ${pidFile}.2; sleep 60`, {}, controller.signal)
  await until(() => existsSync(`${pidFile}.2`) && readFileSync(`${pidFile}.2`, 'utf8').trim(), 5000)
  controller.abort()
  assert.equal((await canceled).exitReason, 'canceled')
  await until(() => !alive(Number(readFileSync(`${pidFile}.2`, 'utf8'))), 3000)

  assert.equal((await exec('echo still')).stdout, 'still\n')
  assert.equal(pair.certified.length, 1)
  assert.deepEqual(
    pair
      .audit('target')
      .filter((e) => e.event === 'kill')
      .map((e) => [e.reason, e.killedBy]),
    [
      ['timeout', 'source/@operator'],
      ['canceled', 'source/@operator'],
    ],
  )
})

withSshd('shell kill：发起节点和目标节点都能终止命令或整条连接', async (t) => {
  const pair = await sshPair(t)
  const start = () => pair.source.exec(operator, { to: 'target', command: 'sleep 60' })
  const runningId = () => pair.source.sessions().sessions.find((s) => s.mode === 'exec')?.sessionId
  const registered = (id) => pair.sessions.read(id)?.status === 'running'

  // 从发起节点终止一条命令，连接还在。
  let run = start()
  let id = await until(runningId, 5000)
  await until(() => registered(id), 5000)
  assert.deepEqual(await pair.source.kill(operator, id), { killed: true, sessionId: id, unixUser: pair.username })
  assert.deepEqual({ reason: (await run).exitReason, code: (await run).exitCode }, { reason: 'killed', code: null })
  assert.equal((await pair.source.exec(operator, { to: 'target', command: 'echo ok' })).stdout, 'ok\n')
  assert.equal(pair.certified.length, 1)

  // 从目标节点终止整条连接：上面的命令一起结束。
  run = start()
  id = await until(runningId, 5000)
  await until(() => registered(id), 5000)
  const lease = id.split('~')[0]
  await pair.target.kill(operator, lease)
  assert.equal((await run).exitCode, null)
  assert.deepEqual(pair.sessions.list(), [])
  await until(() => muxDirs(pair).length === 0, 3000)
  assert.equal(ends(pair, 'source')[0].reason, 'disconnected')

  // 从发起节点断开连接。
  assert.equal((await pair.source.exec(operator, { to: 'target', command: 'echo ok' })).stdout, 'ok\n')
  const link = pair.source.sessions().sessions.find((s) => s.mode === 'exec-lease').sessionId
  assert.deepEqual(await pair.source.kill(operator, link), { killed: true, sessionId: link })
  assert.deepEqual(await pair.source.kill(operator, link), { killed: true, sessionId: link, already: true })
  await until(() => muxDirs(pair).length === 0, 3000)
  await until(async () => {
    await pair.target.sweep()
    return pair.sessions.list().length === 0
  }, 5000)
})

withSshd('证书只能用在一条连接上；终端证书不能执行命令，也不能用第二次', async (t) => {
  const pair = await sshPair(t)
  const key = join(pair.root, 'k')
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
  const publicKey = readFileSync(`${key}.pub`, 'utf8').trim()
  writeFileSync(join(pair.root, 'known'), `[127.0.0.1]:${pair.port} ${pair.hostKey}\n`)
  const login = async (mode) => {
    const issued = await pair.target.certify('source', { caller: '@operator', mode, publicKey }, { remoteAddress: '127.0.0.1' })
    writeFileSync(`${key}-cert.pub`, `${issued.certificate}\n`)
    return issued
  }
  const args = ['-F', 'none', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', `UserKnownHostsFile=${join(pair.root, 'known')}`, '-o', 'BatchMode=yes']
  const ssh = (extra, command) =>
    spawnSync('ssh', [...args, ...extra, '-p', String(pair.port), `${pair.username}@127.0.0.1`, ...(command ? [command] : [])], {
      encoding: 'utf8',
      input: 'exit 5\n',
      timeout: 15000,
    })

  await login('exec-lease')
  assert.equal(ssh([], '#mesh-exec:1\necho first').stdout, 'first\n')
  const stolen = ssh([], '#mesh-exec:2\necho second')
  assert.deepEqual([stolen.status, stolen.stdout, stolen.stderr], [255, '', 'agent-mesh: exec lease rejected (lease-conn-mismatch)\n'])

  await login('pty')
  const command = ssh([], 'echo hi')
  assert.deepEqual([command.status, command.stdout, command.stderr], [255, '', 'agent-mesh: session rejected (terminal-only)\n'])
  assert.equal(ssh(['-tt']).status, 5)
  const twice = ssh(['-tt'])
  assert.equal(twice.status, 255)
  assert.match(twice.stdout + twice.stderr, /session rejected \(session-used\)/)
})
