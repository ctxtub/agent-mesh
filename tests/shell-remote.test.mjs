import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { poolFixture, ran } from './helpers/shell.mjs'
import { tmpRoot, until } from './helpers.mjs'

// 到其他节点的连接池：什么时候登录、什么时候复用、什么时候断开。连接和命令都是假的，真实的 ssh 见 shell-ssh.test.mjs。

const deferred = () => {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const linkOf = (result) => result.sessionId.split('~')[0]
const lost = () => ran({ code: 255, stdout: '', bytesOut: 0 })
const refused = (reason = 'lease-invalid') => ran({ code: 255, stdout: '', bytesOut: 0, stderr: `agent-mesh: exec lease rejected (${reason})\n`, bytesErr: 50 })

test('同一个调用方到同一个节点共用一条连接，只签一次证书；换调用方或换节点各开一条', async () => {
  const f = poolFixture()
  const dsh = { agentId: 'dsh' }
  const used = []
  for (const [to, scope] of [
    ['mac', undefined],
    ['mac-primary', undefined],
    ['mac', dsh],
    ['laptop', dsh],
    ['mac', dsh],
  ])
    used.push(linkOf(await f.exec('true', { to }, scope)))
  assert.deepEqual(used, ['lease-0001', 'lease-0001', 'lease-0002', 'lease-0003', 'lease-0002'])
  assert.deepEqual(
    f.certified.map(({ peer, node, caller, mode }) => [peer, node, caller, mode]),
    [
      ['mac-primary', 'cloud-primary', '@operator', 'exec-lease'],
      ['mac-primary', 'cloud-primary', 'dsh', 'exec-lease'],
      ['laptop-primary', 'cloud-primary', 'dsh', 'exec-lease'],
    ],
  )
  // 命令前面加上序号，目标节点据此保证每条只执行一次。
  assert.deepEqual(
    f.runs.map((r) => [r.file, ...r.args]),
    [
      ['ssh', '1', '#mesh-exec:1\ntrue'],
      ['ssh', '1', '#mesh-exec:2\ntrue'],
      ['ssh', '2', '#mesh-exec:1\ntrue'],
      ['ssh', '3', '#mesh-exec:1\ntrue'],
      ['ssh', '2', '#mesh-exec:2\ntrue'],
    ],
  )
})

test('分段耗时：登录的时间只算在第一条命令上', async () => {
  let clock = 1000
  const tick = (ms) => {
    clock += ms
  }
  const f = poolFixture({
    now: () => clock,
    certify: () => tick(120),
    login: () => tick(400),
    run: () => tick(300),
  })
  const { link } = f.ports
  f.ports.link = () => {
    tick(50)
    return link()
  }
  const first = await f.exec('echo hi', { timings: true })
  assert.deepEqual(first.timings, { keygenMs: 50, certifyMs: 120, masterMs: 400, sshMs: 300, totalMs: 870, reused: false })
  assert.equal(first.durationMs, 300)
  const second = await f.exec('echo hi', { timings: true })
  assert.deepEqual(second.timings, { keygenMs: 0, certifyMs: 0, masterMs: 0, sshMs: 300, totalMs: 300, reused: true })
  assert.equal((await f.exec()).timings, undefined)
  assert.deepEqual(
    f.events.filter((e) => e.event === 'exec-finished').map((e) => [e.reused, e.timings.totalMs]),
    [
      [false, 870],
      [true, 300],
      [true, 300],
    ],
  )
})

test('同时来的命令等同一次登录；一条连接跑满 8 条才开第二条', async () => {
  const gate = deferred()
  const f = poolFixture({ login: () => sleep(20), run: () => gate.promise })
  const all = Array.from({ length: 11 }, () => f.exec())
  await until(() => f.runs.length === 11)
  assert.equal(f.certified.length, 2)
  gate.resolve()
  const used = (await Promise.all(all)).map(linkOf)
  assert.deepEqual([used.filter((id) => id === 'lease-0001').length, used.filter((id) => id === 'lease-0002').length], [8, 3])
  await f.exec()
  assert.equal(f.certified.length, 2)
})

test('传文件另用连接，命令不用等它；同时传几个时各用一条，开满 3 条才共用，传完接着用', async () => {
  const local = join(tmpRoot(), 'file')
  writeFileSync(local, 'hello')
  const gate = deferred()
  const f = poolFixture({
    run: async (opts) => {
      if (!opts.stdinFile) return undefined
      await gate.promise
      return ran({ bytesIn: 5 })
    },
  })
  const push = () => f.service.transfer({ operator: true }, { to: 'mac', direction: 'push', local, remote: '/tmp/file' })
  const used = () => f.runs.map((r) => Number(r.args[0]))
  await f.exec()
  const sending = [push()]
  await until(() => f.runs.length === 2)
  await f.exec()
  assert.deepEqual(used(), [1, 2, 1])

  sending.push(...Array.from({ length: 4 }, push))
  await until(() => f.runs.length === 7)
  assert.deepEqual(used().slice(3).sort(), [2, 3, 3, 4])
  assert.equal(f.certified.length, 4)
  gate.resolve()
  await Promise.all(sending)
  await push()
  assert.equal(used().at(-1), 2)
  assert.equal(f.certified.length, 4)
})

test('登录失败用同一张证书再试一次；还不行就报错并收回名额，等它的命令都得到结果，下一条重新登录', async () => {
  let broken = 1
  const f = poolFixture({
    login: async () => {
      await sleep(5)
      if (broken-- > 0) throw new Error('SSH login failed: Connection timed out')
    },
  })
  assert.equal((await f.exec()).exitCode, 0)
  assert.deepEqual([f.certified.length, f.links[0].logins, f.faults.length], [1, 2, 1])

  broken = 2
  const waiting = await Promise.allSettled([f.exec('a', {}, { agentId: 'dsh' }), f.exec('b', {}, { agentId: 'dsh' })])
  for (const { reason } of waiting) {
    assert.equal(reason.reason, 'SSH_LOGIN_FAILED')
    assert.equal(reason.message, 'mac-primary: SSH login failed: Connection timed out')
  }
  assert.equal(f.certified.length, 2)
  assert.equal(f.links[1].discarded, true)
  assert.equal(f.runs.length, 1, '没登录成功就不会执行命令')
  assert.deepEqual(f.kills, [
    {
      peer: 'mac-primary',
      node: 'cloud-primary',
      caller: 'dsh',
      sessionId: 'lease-0002',
      abort: true,
      reason: 'handshake-failed',
    },
  ])
  const ended = f.events.find((e) => e.event === 'lease-end')
  assert.deepEqual([ended.sessionId, ended.reason, ended.execCount], ['lease-0002', 'master-failed', 0])
  assert.equal(linkOf(await f.exec('c', {}, { agentId: 'dsh' })), 'lease-0003')
})

test('目标节点拒绝签发：只问一次，原因原样返回并记审计', async () => {
  const f = poolFixture({
    certify: () => {
      throw Object.assign(new Error('Shell access is not granted'), { code: -32004, reason: 'NOT_GRANTED' })
    },
  })
  await assert.rejects(f.exec(), (e) => e.reason === 'NOT_GRANTED')
  assert.deepEqual([f.certified.length, f.kills.length, f.links[0].discarded], [1, 0, true])
  assert.deepEqual(
    f.events.map((e) => [e.event, e.direction, e.reason, e.target.nodeId]),
    [['deny', 'out', 'NOT_GRANTED', 'mac-primary']],
  )
})

test('目标节点不认这条连接：命令没有执行，换新连接再试一次；还不认就报错', async () => {
  let stale = true
  const f = poolFixture({ run: (_opts, _n, link) => (stale && link.n <= 2 ? refused() : undefined) })
  // 先用满两条连接，再让目标节点把两条都忘掉。
  stale = false
  await Promise.all(Array.from({ length: 9 }, () => f.exec()))
  stale = true
  f.runs.length = 0
  const results = await Promise.all(Array.from({ length: 5 }, () => f.exec('once')))
  assert.deepEqual(new Set(results.map(linkOf)), new Set(['lease-0003']), '五条命令换到同一条新连接上')
  assert.equal(f.certified.length, 3)
  assert.equal(f.runs.length, 10)
  await until(() => f.links[0].closes && f.links[1].closes)
  assert.equal(f.service.sessions().sessions.length, 1)
  assert.equal(f.events.filter((e) => e.event === 'exec-finished').length, 14, '被拒的那一次不算执行')

  const g = poolFixture({ run: () => refused('lease-no-sshd') })
  await assert.rejects(g.exec(), (e) => e.reason === 'SHELL_REFUSED' && /lease-no-sshd/.test(e.message))
  assert.equal(g.runs.length, 2)
})

test('命令发出之后连接断开：报连接断开，不重发；退出码恰好是 255 的照实返回', async () => {
  const f = poolFixture({
    run: async (_opts, n, link) => {
      if (n === 1) return ran({ code: 255 })
      link.drop()
      return lost()
    },
  })
  assert.deepEqual(
    [await f.exec('exit 255'), await f.exec('once')].map((r) => [r.exitCode, r.exitReason]),
    [
      [255, 'exited'],
      [null, 'disconnected'],
    ],
  )
  assert.equal(f.runs.length, 2)
  await until(() => f.events.some((e) => e.event === 'lease-end'))
  assert.deepEqual(
    f.events.filter((e) => e.event === 'lease-end').map((e) => [e.reason, e.execCount]),
    [['disconnected', 2]],
  )
  f.ports.run = async () => {
    throw new Error('spawn ssh ENOENT')
  }
  await assert.rejects(f.exec(), /ENOENT/)
  const failed = f.events.findLast((e) => e.event === 'exec-finished')
  assert.deepEqual([failed.exitReason, failed.remoteExitCode, failed.error], ['transport-error', null, 'spawn ssh ENOENT'])
})

test('超时或取消：请目标节点终止那条命令，连接照用；目标节点联系不上时这条连接不再用', async () => {
  let reachable = true
  const gate = deferred()
  const f = poolFixture({
    run: (opts) => (/slow/.test(opts.args[1]) ? ran({ code: 255, timedOut: true }) : /wait/.test(opts.args[1]) ? gate.promise : undefined),
    kill: (params) => {
      if (!reachable) throw Object.assign(new Error('unreachable'), { code: -32006 })
      if (/~3$/.test(params.sessionId)) throw Object.assign(new Error('Unknown shell session'), { code: -32004 })
    },
  })
  const late = await f.exec('slow')
  assert.deepEqual([late.exitCode, late.exitReason], [null, 'timeout'])
  assert.deepEqual(f.kills, [{ peer: 'mac-primary', node: 'cloud-primary', caller: '@operator', sessionId: 'lease-0001~1', reason: 'timeout' }])
  assert.equal(linkOf(await f.exec()), 'lease-0001')
  // 目标节点说命令已经结束，不影响连接。
  await f.exec('slow')
  assert.equal(linkOf(await f.exec()), 'lease-0001')

  const waiting = f.exec('wait')
  await until(() => f.runs.length === 5)
  reachable = false
  await f.exec('slow')
  assert.equal(f.links[0].closes, 0, '上面还有命令在跑，先不断开')
  assert.equal(linkOf(await f.exec()), 'lease-0002')
  gate.resolve()
  assert.equal((await waiting).exitCode, 0)
  assert.equal(f.links[0].closes, 1)
})

test('命令开始之前就取消的，不会发出去', async () => {
  const controller = new AbortController()
  const f = poolFixture({ login: () => controller.abort() })
  await assert.rejects(f.exec('true', {}, { operator: true }, controller.signal), /Canceled before the command started/)
  assert.equal(f.runs.length, 0)
  await f.exec()
  assert.equal(f.certified.length, 1, '已经登录好的连接留给下一条')
})

test('空闲：按目标节点给的时限提前一点断开，正在用的不断', async () => {
  let clock = 1_000_000
  const gate = deferred()
  const f = poolFixture({ now: () => clock, certify: () => ({ idleMs: 100000 }), run: (_opts, n) => (n === 2 ? gate.promise : undefined) })
  await f.exec()
  const long = f.exec()
  await until(() => f.runs.length === 2)
  clock += 3_600_000
  await f.service.sweep()
  assert.equal(f.links[0].closes, 0)
  gate.resolve()
  await long
  clock += 90000
  await f.service.sweep()
  assert.equal(f.links[0].closes, 0)
  clock += 1
  await f.service.sweep()
  assert.equal(f.links[0].closes, 1)
  await until(() => f.events.some((e) => e.event === 'lease-end' && e.reason === 'idle'))
  assert.equal(linkOf(await f.exec()), 'lease-0002')
})

test('在线会话：保持着的连接和正在执行的命令', async () => {
  const gate = deferred()
  const f = poolFixture({ run: () => gate.promise })
  const running = f.exec('sleep 1')
  await until(() => f.runs.length === 1)
  const shown = f.service.sessions().sessions.map(({ startedAt, lastActivity, ...rest }) => rest)
  assert.deepEqual(shown, [
    {
      sessionId: 'lease-0001',
      direction: 'out',
      from: 'cloud-primary/@operator',
      target: 'mac-primary',
      unixUser: 'root',
      mode: 'exec-lease',
      status: 'leased',
      execCount: 1,
    },
    {
      sessionId: 'lease-0001~1',
      leaseId: 'lease-0001',
      direction: 'out',
      from: 'cloud-primary/@operator',
      target: 'mac-primary',
      unixUser: 'root',
      mode: 'exec',
    },
  ])
  gate.resolve()
  await running
  assert.deepEqual(
    f.service.sessions().sessions.map((s) => s.sessionId),
    ['lease-0001'],
  )
})

test('停机：断开连接并记完审计才算结束，正在登录的也一样；连接不肯断时最多等 2 秒', async () => {
  const f = poolFixture({ login: (link) => (link.n === 2 ? new Promise((_, reject) => setTimeout(() => reject(new Error('canceled')), 50)) : undefined) })
  await f.exec()
  const connecting = assert.rejects(f.exec('true', {}, { agentId: 'dsh' }), /Shutting down/)
  await until(() => f.links[1]?.logins === 1)
  await f.service.close()
  await connecting
  assert.deepEqual(
    f.events.filter((e) => e.event === 'lease-end').map((e) => [e.sessionId, e.reason]),
    [
      ['lease-0001', 'shutdown'],
      ['lease-0002', 'master-failed'],
    ],
  )
  assert.equal(f.links[1].logins, 1, '停机时不再重试登录')
  await assert.rejects(f.exec(), /Shutting down/)
  assert.equal(f.certified.length, 2)

  const g = poolFixture()
  await g.exec()
  g.links[0].drop = () => {}
  const started = Date.now()
  const alive = setTimeout(() => {}, 5000)
  await g.service.close()
  clearTimeout(alive)
  const waited = Date.now() - started
  assert.ok(waited >= 1900 && waited < 4000, `waited ${waited} ms`)
})
