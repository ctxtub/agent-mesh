import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ends, muxDirs, sshdAvailable, sshPair } from './helpers/sshd.mjs'
import { operator, until } from './helpers.mjs'

// 真实的 sshd、ssh 和入口程序：连接断开、登录不上、空闲收回和停机。没有 sshd 的机器上跳过。
const withSshd = sshdAvailable ? test : test.skip

/** 目标机上这条共用连接的 sshd 进程号。 */
const sshdPid = ({ sessions }) => Number(sessions.readConn(sessions.list().find((r) => r.status === 'leased').sessionId))

withSshd('执行途中连接断了：如实报连接断开，不重发；下一条命令自动重新登录', async (t) => {
  const pair = await sshPair(t)
  const marker = join(pair.root, 'runs')
  const running = pair.source.exec(operator, { to: 'target', command: `echo run >> ${marker}; echo partial; sleep 60` })
  await until(() => existsSync(marker), 5000)
  await sleep(300)
  process.kill(sshdPid(pair), 'SIGKILL')
  const lost = await running
  assert.deepEqual({ code: lost.exitCode, reason: lost.exitReason, out: lost.stdout }, { code: null, reason: 'disconnected', out: 'partial\n' })

  const again = await pair.source.exec(operator, { to: 'target', command: `echo run >> ${marker}; wc -l < ${marker} | tr -d ' '` })
  assert.equal(again.stdout, '2\n', '断开的那条只执行过一次')
  assert.equal(pair.certified.length, 2)
  // 目标节点发现连接没了，终止留在那边的命令并收掉登记。
  await until(async () => {
    await pair.target.sweep()
    return ends(pair, 'target').length === 1
  }, 5000)
  assert.equal(ends(pair, 'target')[0].reason, 'disconnected')
  assert.equal(ends(pair, 'source')[0].reason, 'disconnected')
  const cut = pair.audit('target').find((e) => e.event === 'exec-finished' && e.exitReason === 'disconnected')
  assert.ok(cut, '被切断的命令按连接断开记结束')
  assert.equal(pair.sessions.list().filter((r) => r.status === 'leased').length, 1)
})

withSshd('目标节点已经不认这条连接：没有执行，换新连接再试，对调用方没有影响', async (t) => {
  const pair = await sshPair(t)
  const marker = join(pair.root, 'runs')
  const local = join(pair.root, 'pulled')
  const count = async () => (await pair.source.exec(operator, { to: 'target', command: `echo run >> ${marker}; wc -l < ${marker} | tr -d ' '` })).stdout
  const pull = () => pair.source.transfer(operator, { to: 'target', direction: 'pull', local, remote: marker })
  const leased = () =>
    pair.sessions
      .list()
      .filter((r) => r.status === 'leased')
      .map((r) => r.sessionId)

  assert.equal(await count(), '1\n')
  const [commands] = leased()
  pair.sessions.remove(commands)
  assert.equal(await count(), '2\n')
  assert.equal(pair.certified.length, 2)

  const [renewed] = leased()
  await pull()
  const files = leased().find((id) => id !== renewed)
  pair.sessions.remove(files)
  await pull()
  assert.equal(readFileSync(local, 'utf8'), 'run\nrun\n')
  assert.equal(pair.certified.length, 4)
  assert.deepEqual(
    pair
      .audit('target')
      .filter((e) => e.event === 'deny')
      .map((e) => [e.sessionId, e.reason]),
    [
      [commands, 'lease-invalid'],
      [files, 'lease-invalid'],
    ],
  )
})

withSshd('空闲的连接由发起节点先断开；授权撤销后目标节点立即断开', async (t) => {
  const pair = await sshPair(t, { shell: { idleMs: 3000 } })
  const exec = () => pair.source.exec(operator, { to: 'target', command: 'echo ok' })
  await exec()
  await pair.source.sweep()
  assert.equal(pair.source.sessions().sessions.length, 1, '刚用过的不断开')
  await sleep(2800)
  await pair.source.sweep()
  assert.deepEqual(pair.source.sessions().sessions, [])
  await until(async () => {
    await pair.target.sweep()
    return pair.sessions.list().length === 0
  }, 5000)
  assert.equal(ends(pair, 'source')[0].reason, 'idle')

  await exec()
  pair.target.shellConfig().grants = []
  await pair.target.sweep()
  assert.equal(ends(pair, 'target').at(-1).reason, 'revoked')
  await assert.rejects(exec(), (e) => e.reason === 'NOT_GRANTED')
})

withSshd('登录不上：试两次后报错，并请目标节点收回名额；目标节点不可达时直接报错', async (t) => {
  const pair = await sshPair(t)
  const wrong = pair.target.shellConfig()
  const { port } = wrong.sshd
  wrong.sshd.port = 1
  await assert.rejects(pair.source.exec(operator, { to: 'target', command: 'true' }), (e) => e.reason === 'SSH_LOGIN_FAILED' && /refused/i.test(e.message))
  assert.equal(pair.certified.length, 1, '第二次登录用同一张证书')
  assert.equal(pair.faults.length, 1)
  assert.deepEqual(pair.sessions.list(), [])
  assert.deepEqual(muxDirs(pair), [])
  assert.equal(ends(pair, 'source')[0].reason, 'master-failed')
  assert.equal(ends(pair, 'target')[0].reason, 'handshake-failed')

  wrong.sshd.port = port
  assert.equal((await pair.source.exec(operator, { to: 'target', command: 'echo ok' })).stdout, 'ok\n')
  // 命令超时后连目标节点也找不到：这条连接不再用，下一条命令重新登录。
  const late = pair.source.exec(operator, { to: 'target', command: 'sleep 60', timeoutMs: 1000 })
  pair.offline.on = true
  assert.equal((await late).exitReason, 'timeout')
  await assert.rejects(pair.source.exec(operator, { to: 'target', command: 'true' }), (e) => e.reason === 'PEER_UNREACHABLE')
  assert.equal(pair.audit('source').at(-1).reason, 'peer-unreachable')
})

withSshd('停机时断开全部连接，不留 ssh 进程；异常退出留下的连接下次启动时清掉', async (t) => {
  const pair = await sshPair(t)
  await pair.source.exec(operator, { to: 'target', command: 'true' })
  await pair.source.exec({ agentId: 'dsh' }, { to: 'target', command: 'true' })
  const masters = () =>
    execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.includes(join(pair.dirs.source, 'shell', 'mux')) && line.includes(' -M '))
  assert.equal(masters().length, 2)
  await pair.source.close()
  assert.deepEqual(masters(), [])
  assert.deepEqual(muxDirs(pair), [])
  assert.deepEqual(
    ends(pair, 'source').map((e) => e.reason),
    ['shutdown', 'shutdown'],
  )

  // 另一个进程建好连接后被强行终止，ssh 留了下来。
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { prepareLink } from ${JSON.stringify(new URL('../packages/device/shell/lib/io/link.js', import.meta.url).href)}
      const pending = prepareLink(process.argv[1])
      process.stdout.write(pending.publicKey + '\\n')
      process.stdin.once('data', async (issued) => {
        await pending.login(JSON.parse(issued))
        process.stdout.write('ready\\n')
      })`,
      pair.dirs.source,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  await until(() => out.includes('\n'))
  const issued = await pair.target.certify('source', { caller: '@operator', mode: 'exec-lease', publicKey: out.trim() }, { remoteAddress: '127.0.0.1' })
  child.stdin.write(JSON.stringify(issued))
  await until(() => out.includes('ready'))
  child.kill('SIGKILL')
  await sleep(200)
  assert.equal(masters().length, 1)
  pair.source.start({ sweepMs: 60000 })
  await until(() => masters().length === 0, 3000)
  assert.deepEqual(muxDirs(pair), [])
})
