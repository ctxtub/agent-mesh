import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isShellRecordId, ShellAuditLog, ShellSessionFiles } from '../packages/device/shell/lib/io/files.js'
import { ShellService } from '../packages/device/shell/lib/service.js'
import { resolveKillTarget } from '../packages/device/shell/lib/sessions.js'
import { memPorts, PUBLIC_KEY } from './helpers/shell.mjs'
import { operator, tmpRoot, until } from './helpers.mjs'

// 登记在本节点的会话：名额、回收、终止和对应的审计。

const FROM = 'mac-primary/@operator'
const ago = (ms) => new Date(Date.now() - ms).toISOString()
const terminal = (sessionId, over = {}) => ({
  sessionId,
  status: 'running',
  from: FROM,
  unixUser: 'root',
  mode: 'pty',
  pid: 999999,
  pgid: 999999,
  startedAt: ago(0),
  maxSessionMs: 28800000,
  idleMs: 1800000,
  ...over,
})
const lease = (sessionId, over = {}) => ({
  sessionId,
  status: 'leased',
  from: FROM,
  unixUser: 'root',
  mode: 'exec-lease',
  createdAt: ago(1000),
  lastUsedAt: ago(1000),
  expiresAt: ago(-60000),
  idleMs: 60000,
  execCount: 0,
  ...over,
})
const command = (leaseId, seq, over = {}) => ({
  sessionId: `${leaseId}~${seq}`,
  leaseId,
  seq,
  status: 'running',
  from: FROM,
  unixUser: 'root',
  mode: 'exec',
  pid: 2000 + seq,
  pgid: 2000 + seq,
  sshdPid: 1000,
  command: `echo ${seq}`,
  startedAt: ago(500),
  ...over,
})
/** 登记若干会话；授权同时放行终端和执行。 */
const registry = (records = [], { conns = {}, ...over } = {}) => {
  const f = memPorts(over)
  f.ports.config.shell.grants = [{ from: 'mac-primary/*', unixUser: 'root', modes: ['pty', 'exec'] }]
  for (const record of records) f.records.set(record.sessionId, record)
  for (const [id, pid] of Object.entries(conns)) f.conns.set(id, pid)
  const service = new ShellService(f.ports)
  /** 某个会话的审计：事件和原因。 */
  const seen = (id) => f.events.filter((e) => e.sessionId === id).map((e) => (e.reason ? `${e.event}:${e.reason}` : e.event))
  return { ...f, service, seen }
}
/** 期间发出的信号只记下来，不真的发。 */
const captureSignals = async (run) => {
  const signals = []
  const { kill } = process
  process.kill = (...args) => signals.push(args) > 0
  try {
    await run(signals)
  } finally {
    process.kill = kill
  }
}

test('登记文件：会话编号和连接编号的格式，连接文件的读写和清理', () => {
  const stateDir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir })
  for (const id of ['shl-1234', 'shl-abcd-efgh-ijkl', 'lease-1234', 'lease-1234~1', 'lease-1234~999999999']) {
    assert.equal(isShellRecordId(id), true, id)
    assert.equal(sessions.fileFor(id), join(stateDir, 'shell', 'sessions', `${id}.json`))
  }
  for (const id of ['../x', '../../etc/passwd', 'lease-abc~0', 'lease-abc~', 'lease-abc~01', 'lease-abc~1000000000', 'shl-..', 'random-id']) {
    assert.equal(isShellRecordId(id), false, id)
    assert.throws(() => sessions.fileFor(id), /Invalid shell session id/)
  }
  for (const id of ['shl-1234', 'lease-1234~1', '../x']) assert.throws(() => sessions.connFileFor(id), /Invalid shell lease id/)

  assert.equal(sessions.readConn('lease-1234'), null)
  mkdirSync(sessions.dir, { recursive: true })
  const file = (name) => join(sessions.dir, name)
  writeFileSync(sessions.connFileFor('lease-1234'), ' 54321 \n')
  writeFileSync(file('lease-1234.conn.4242.tmp'), '1')
  writeFileSync(file('lease-5678.conn.4243.tmp'), '1')
  assert.equal(sessions.readConn('lease-1234'), '54321')
  sessions.removeConn('lease-1234')
  assert.equal(sessions.readConn('lease-1234'), null)
  assert.deepEqual([existsSync(file('lease-1234.conn.4242.tmp')), existsSync(file('lease-5678.conn.4243.tmp'))], [false, true])
  assert.doesNotThrow(() => sessions.removeConn('lease-1234'))
})

test('审计日志只取最近几条：从最新的一天往回读，跳过坏行，不碰更早的文件', () => {
  const audit = new ShellAuditLog({ stateDir: tmpRoot() })
  const day = (name, lines) => writeFileSync(join(audit.dir, `${name}.jsonl`), lines.join('\n'))
  mkdirSync(audit.dir, { recursive: true })
  // 目录读不了：读到这一天就会抛错。
  mkdirSync(join(audit.dir, '2026-12-01.jsonl'))
  day('2026-12-02', ['{"n":1}', '{"n":2}', ''])
  day('2026-12-03', ['{"n":3}', '坏行', '{"n":4}', '{"n":'])
  const read = (limit) => audit.read({ limit }).map((e) => e.n)
  assert.deepEqual(read(3), [2, 3, 4])
  assert.deepEqual(read(1), [4])
  assert.throws(() => audit.read(), { code: 'EISDIR' })
})

test('名额：打开着的终端、没连上或正在跑命令的共用连接才占；空闲的连接和本机命令不占', async () => {
  const f = registry(
    [
      terminal('shl-open0001'),
      terminal('shl-done0001', { status: 'ended' }),
      terminal('shl-local001', { mode: 'exec', local: true }),
      lease('lease-idle1'),
      lease('lease-busy1'),
      ...Array.from({ length: 10 }, (_, i) => command('lease-busy1', i + 1)),
    ],
    { conns: { 'lease-idle1': '1000', 'lease-busy1': '1001' } },
  )
  f.ports.config.shell.maxSessions = 3
  const ask = () => f.service.certify('mac-primary', { caller: '@operator', mode: 'exec-lease', publicKey: PUBLIC_KEY })
  // 已经占了两个：一个终端，一条正在跑命令的连接。
  assert.match((await ask()).sessionId, /^lease-/)
  // 刚签发、还没连上的占第三个。
  await assert.rejects(ask(), (e) => e.code === -32004 && e.reason === 'MAX_SESSIONS')
  assert.equal(f.events.at(-1).reason, 'max-sessions')
})

test('回收终端：没连上、进程没了、超过最长时间、空闲太久，和正常结束的', async () => {
  const startedAt = ago(400)
  const endedAt = new Date(Date.parse(startedAt) + 80).toISOString()
  const f = registry(
    [
      terminal('shl-await001', { status: 'awaiting', expiresAt: ago(60000), pid: undefined, startedAt: undefined }),
      terminal('shl-gone0001', { startedAt: ago(60000) }),
      terminal('shl-long0001', { pid: 111, pgid: 111, startedAt: ago(60000), maxSessionMs: 30000 }),
      terminal('shl-idle0001', { pid: 111, pgid: 111, startedAt: ago(60000), idleMs: 30000 }),
      terminal('shl-done0001', { status: 'ended', createdAt: ago(3000), startedAt, endedAt, exitCode: 3 }),
    ],
    { pids: async () => new Set([111]) },
  )
  await captureSignals(() => f.service.sweep())
  assert.deepEqual(f.seen('shl-await001'), ['expired:never-connected'])
  assert.deepEqual(f.seen('shl-gone0001'), ['session-start', 'session-end:orphaned'])
  assert.deepEqual(f.seen('shl-long0001'), ['session-start', 'expired:max-duration'])
  assert.deepEqual(f.seen('shl-idle0001'), ['session-start', 'expired:idle'])
  assert.deepEqual(f.seen('shl-done0001'), ['session-start', 'session-end:exited'])
  const end = f.events.find((e) => e.sessionId === 'shl-done0001' && e.event === 'session-end')
  assert.equal(end.exitCode, 3)
  assert.equal(end.durationMs, 80, '从真正开始算起，不是从签发证书算起')
  assert.equal(f.records.size, 0)
})

for (const { name, reason, ...scenario } of [
  { name: '最近有输入输出的终端不算空闲', tty: '/dev/synthetic', activity: Date.now() },
  { name: '很久没有输入输出的终端', tty: '/dev/synthetic', activity: 1, reason: 'idle' },
  { name: '读不到活动时间的终端按开始时间算', tty: '/dev/synthetic', reason: 'idle' },
  { name: '没有登记终端设备的按开始时间算', reason: 'idle' },
  { name: '执行命令不看空闲', record: { mode: 'exec' } },
  { name: '执行命令有最长时间', record: { mode: 'exec', maxSessionMs: 1000 }, reason: 'max-duration' },
])
  test(`空闲判断：${name}`, async () => {
    const f = registry([terminal('shl-abc1234', { startedAt: ago(60000), idleMs: 30000, tty: scenario.tty, ...scenario.record })], {
      ttyActivity: () => scenario.activity ?? null,
    })
    await captureSignals(() => f.service.sweep())
    assert.equal(f.records.has('shl-abc1234'), !reason)
    if (reason) assert.equal(f.events.at(-1).reason, reason)
  })

test('没有会话时不查进程；查进程期间登记、连上或结束的会话不会被判成进程已死', async () => {
  let during = () => {}
  let looked = 0
  const f = registry([], {
    pids: async () => {
      looked++
      during()
      return new Set([1])
    },
  })
  await f.service.sweep()
  assert.equal(looked, 0)

  f.records.set('shl-ending01', terminal('shl-ending01', { pid: 501 }))
  f.records.set('lease-fresh01', lease('lease-fresh01'))
  during = () => {
    f.records.set('shl-ending01', { ...f.records.get('shl-ending01'), status: 'ended', exitCode: 0, endedAt: ago(0) })
    f.records.set('shl-started1', terminal('shl-started1', { pid: 502 }))
    f.conns.set('lease-fresh01', '503')
    during = () => {}
  }
  await f.service.sweep()
  assert.deepEqual([...f.records.keys()].sort(), ['lease-fresh01', 'shl-ending01', 'shl-started1'])
  assert.deepEqual(f.seen('shl-ending01'), ['session-start'])
  // 下一轮按登记里的真实结局收尾；进程真的不在了的才算孤儿。
  await f.service.sweep()
  assert.deepEqual(f.seen('shl-ending01'), ['session-start', 'session-end:exited'])
  assert.deepEqual(f.seen('shl-started1'), ['session-start', 'session-end:orphaned'])
  assert.deepEqual(f.seen('lease-fresh01'), ['lease-end:disconnected'])
})

test('授权撤销、停用或整段删掉后，在线会话立即终止', async () => {
  const other = { enabled: true, grants: [{ from: 'mac-primary/dsh', unixUser: 'runner', modes: ['pty', 'exec'] }] }
  for (const shell of [other, undefined, { enabled: false }, { enabled: true }, { enabled: true, grants: [] }]) {
    const f = registry([terminal('shl-gone0001'), lease('lease-gone1'), command('lease-gone1', 1)], {
      conns: { 'lease-gone1': '1000' },
      reload: () => ({ shell }),
    })
    await captureSignals(() => f.service.sweep())
    assert.deepEqual(f.seen('shl-gone0001'), ['session-start', 'grant-revoked:grant-revoked'], JSON.stringify(shell))
    assert.equal(f.seen('lease-gone1').at(-1), 'lease-end:revoked')
    assert.deepEqual([f.records.size, f.conns.size], [0, 0])
  }
})

test('回收共用连接：没连上、已断开、空闲太久；用着就一直保持', async () => {
  const f = registry(
    [
      lease('lease-never1', { expiresAt: ago(1000) }),
      lease('lease-await1'),
      lease('lease-dropped1'),
      lease('lease-idle1', { lastUsedAt: ago(61000) }),
      // 建了一天、刚用过的，和空闲够久但有命令在跑的都保留。
      lease('lease-old1', { createdAt: ago(86400000), lastUsedAt: ago(1000) }),
      lease('lease-busy1', { lastUsedAt: ago(3600000) }),
      command('lease-busy1', 1),
    ],
    {
      conns: { 'lease-dropped1': '9999', 'lease-idle1': '1000', 'lease-old1': '1000', 'lease-busy1': '1000' },
      pids: async () => new Set([1000, 2001]),
      procName: () => null,
    },
  )
  await f.service.sweep()
  assert.deepEqual(f.seen('lease-never1'), ['lease-end:never-connected'])
  assert.deepEqual(f.seen('lease-dropped1'), ['lease-end:disconnected'])
  assert.deepEqual(f.seen('lease-idle1'), ['lease-end:idle'])
  assert.deepEqual([...f.records.keys()].sort(), ['lease-await1', 'lease-busy1', 'lease-busy1~1', 'lease-old1'])
  assert.deepEqual([...f.conns.keys()].sort(), ['lease-busy1', 'lease-old1'])
})

test('共用连接上的命令：开始和结束各记一条审计，进程没了的和不属于这条连接的都清掉', async () => {
  const id = 'lease-cmds1'
  const f = registry(
    [
      lease(id, { lastUsedAt: ago(10000) }),
      command(id, 1),
      command(id, 2, { startedAudited: true }),
      command(id, 3, { status: 'ended', endedAt: ago(100), exitCode: 0, bytesOut: 3, bytesErr: 0, exitReason: 'exited' }),
      command(id, 4, { sshdPid: 5555 }),
    ],
    { conns: { [id]: '1000' }, pids: async () => new Set([1000, 2001]) },
  )
  await captureSignals(() => f.service.sweep())
  assert.deepEqual(f.seen(`${id}~1`), ['exec-requested'])
  assert.deepEqual(f.seen(`${id}~2`), ['exec-finished:orphaned'])
  assert.deepEqual(f.seen(`${id}~3`), ['exec-requested', 'exec-finished:exited'])
  assert.deepEqual(f.seen(`${id}~4`), ['exec-requested', 'exec-finished:lease-orphan'])
  const finished = f.events.find((e) => e.sessionId === `${id}~3` && e.event === 'exec-finished')
  assert.deepEqual(
    [finished.leaseId, finished.seq, finished.command, finished.remoteExitCode, finished.bytesOut, finished.exitCode],
    [id, 3, 'echo 3', 0, 3, undefined],
  )
  assert.deepEqual([...f.records.keys()], [id, `${id}~1`])
  const kept = f.records.get(id)
  assert.equal(kept.execCount, 2, '正在跑的和刚结束的各算一条，之前记过的不重复算')
  assert.ok(Date.now() - Date.parse(kept.lastUsedAt) < 5000, '有命令在跑，最近使用时间跟着走')
})

test('断开共用连接：确认进程还是 sshd 才发信号', async () => {
  for (const [name, expected] of [
    [
      '/usr/sbin/sshd',
      [
        [8888, 'SIGTERM'],
        [8888, 'SIGKILL'],
      ],
    ],
    ['python3', []],
    [null, []],
  ]) {
    const f = registry([lease('lease-kill1')], { conns: { 'lease-kill1': '8888' }, procName: () => name })
    await captureSignals(async (signals) => {
      await f.service.kill(operator, 'lease-kill1')
      assert.deepEqual(signals, expected)
    })
    assert.equal(f.events.at(-1).sshdKill, expected.length ? undefined : 'skipped')
  }
})

test('终止一条命令时连接保留；终止连接时上面的命令一起结束', async () => {
  const id = 'lease-kill2'
  const f = registry([lease(id, { execCount: 1 }), command(id, 1, { startedAudited: true }), command(id, 2)], { conns: { [id]: '5000' } })
  const shown = f.service.sessions().sessions
  assert.deepEqual(
    shown.map((s) => [s.sessionId, s.mode, s.status, s.execCount, s.leaseId]),
    [
      [id, 'exec-lease', 'leased', 1, undefined],
      [`${id}~1`, 'exec', 'running', undefined, id],
      [`${id}~2`, 'exec', 'running', undefined, id],
    ],
  )
  await captureSignals(async (signals) => {
    assert.equal((await f.service.kill(operator, `${id}~1`)).killed, true)
    assert.deepEqual([...f.records.keys()], [id, `${id}~2`])
    assert.deepEqual(signals, [
      [-2001, 'SIGHUP'],
      [-2001, 'SIGKILL'],
    ])
    signals.length = 0
    assert.deepEqual(await f.service.killRpc('mac-primary', { caller: '@operator', sessionId: id }), { killed: true, sessionId: id, unixUser: 'root' })
    assert.deepEqual(signals, [
      [-2002, 'SIGHUP'],
      [-2002, 'SIGKILL'],
    ])
  })
  assert.deepEqual([f.records.size, f.conns.size], [0, 0])
  assert.deepEqual(f.seen(`${id}~1`), ['kill:killed-by-operator'])
  assert.deepEqual(f.seen(`${id}~2`), ['exec-requested', 'exec-finished:killed'])
  assert.deepEqual([f.events.at(-1).event, f.events.at(-1).reason, f.events.at(-1).execCount], ['lease-end', 'killed', 2])
  // 重复终止返回成功。
  assert.deepEqual(await f.service.kill(operator, id), { killed: true, sessionId: id, already: true })
})

test('收回名额：没连上的立即清掉，已经连上的不动', async () => {
  const f = registry([lease('lease-new1'), lease('lease-used1')], { conns: { 'lease-used1': '5000' } })
  const abort = (sessionId, reason) => f.service.killRpc('mac-primary', { caller: '@operator', sessionId, abort: true, reason })
  assert.deepEqual(await abort('lease-new1', 'handshake-failed'), { aborted: true, sessionId: 'lease-new1' })
  assert.deepEqual(f.seen('lease-new1'), ['lease-end:handshake-failed'])
  assert.deepEqual(await abort('lease-used1'), { aborted: false, sessionId: 'lease-used1', status: 'leased' })
  assert.deepEqual([...f.records.keys()], ['lease-used1'])
})

test('重启机器之前登记的会话：进程号可能已经属于别的程序，一个信号也不发', async () => {
  const before = { startedAt: ago(3600000), startedAudited: true }
  const f = registry(
    [
      terminal('shl-boot0001', { ...before, pid: 111, pgid: 111 }),
      lease('lease-boot1', { createdAt: ago(3600000) }),
      command('lease-boot1', 1, { ...before, pid: 111, pgid: 111 }),
    ],
    { conns: { 'lease-boot1': '1000' }, pids: async () => new Set([111, 1000]), procName: () => 'sshd', bootedAt: () => Date.now() - 60000 },
  )
  await captureSignals(async (signals) => {
    await f.service.sweep()
    assert.deepEqual(signals, [])
  })
  assert.deepEqual(f.seen('shl-boot0001'), ['session-end:orphaned'])
  assert.deepEqual(f.seen('lease-boot1~1'), ['exec-finished:orphaned'])
  assert.deepEqual(f.seen('lease-boot1'), ['lease-end:disconnected'])
  assert.equal(f.records.size, 0)
})

test('shell kill：终止进程组并写审计；已经结束的不改结局；没有的报未知', async () => {
  const stateDir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir })
  const audit = new ShellAuditLog({ stateDir })
  const service = new ShellService(memPorts({ sessions, audit }).ports)
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)))
  try {
    sessions.write(terminal('shl-kill0001', { pid: child.pid, pgid: child.pid }))
    assert.deepEqual(await service.kill(operator, 'shl-kill0001'), { killed: true, sessionId: 'shl-kill0001', unixUser: 'root' })
    assert.equal(await exited, 'SIGHUP')
    const kill = audit.read().find((e) => e.event === 'kill')
    assert.deepEqual([kill.sessionId, kill.reason, kill.exitReason], ['shl-kill0001', 'killed-by-operator', 'killed-by-operator'])
    assert.equal(sessions.read('shl-kill0001'), null)
  } finally {
    child.kill('SIGKILL')
  }
  sessions.write(terminal('shl-done0001', { status: 'ended', exitCode: 7 }))
  assert.deepEqual(await service.kill(operator, 'shl-done0001'), { killed: true, sessionId: 'shl-done0001', already: true, exitCode: 7 })
  assert.equal(sessions.read('shl-done0001').status, 'ended', '留给回收按真实结局记审计')
  await assert.rejects(service.kill(operator, 'shl-nope0001'), (e) => e.code === -32004 && /Unknown shell session/.test(e.message))
})

test('对方来终止时命令已经结束：连接是它自己的就当作终止成功，别人的连接照样拒绝', async () => {
  const f = registry([lease('lease-mine01', { from: 'mac-primary/dsh' })])
  const kill = (caller, sessionId) => f.service.killRpc('mac-primary', { node: 'mac-primary', caller, sessionId, reason: 'timeout' })
  for (const caller of ['dsh', '@operator'])
    assert.deepEqual(await kill(caller, 'lease-mine01~3'), { killed: true, sessionId: 'lease-mine01~3', already: true })
  assert.deepEqual(f.seen('lease-mine01~3'), [])
  for (const [caller, sessionId] of [
    ['coder', 'lease-mine01~3'],
    ['dsh', 'lease-gone01~3'],
  ]) {
    await assert.rejects(kill(caller, sessionId), (e) => e.code === -32004 && /Unknown shell session/.test(e.message))
    assert.deepEqual(f.seen(sessionId).at(-1), 'deny:unknown-session')
  }
})

test('终止目标：进程组号或进程号不合法时一律不发信号', () => {
  assert.deepEqual(resolveKillTarget({ pgid: 4242 }), { pgid: 4242, pid: null })
  assert.deepEqual(resolveKillTarget({ pid: 4242 }), { pgid: 4242, pid: null })
  assert.deepEqual(resolveKillTarget({ pgid: 4242, pid: 5000 }), { pgid: 4242, pid: 5000 })
  // 1 会变成 kill(-1)，发给当前用户的全部进程。
  for (const bad of [undefined, null, 0, 1, -7, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4242']) {
    assert.equal(resolveKillTarget({ pgid: bad }), null, `pgid=${String(bad)}`)
    assert.equal(resolveKillTarget({ pid: bad }), null, `pid=${String(bad)}`)
  }
  assert.deepEqual(resolveKillTarget({ pgid: 1, pid: 5000 }), { pgid: null, pid: 5000 })
  // 守护自己永远不是目标。
  assert.equal(resolveKillTarget({ pid: process.pid }), null)
  assert.equal(resolveKillTarget({ pgid: process.pid }), null)
  assert.deepEqual(resolveKillTarget({ pgid: 4242, pid: process.pid }), { pgid: 4242, pid: null })
})

test('终止目标不合法：会话照样收掉，并多记一条审计', async () => {
  for (const { ids, expected, skipped } of [
    { ids: { pid: 1, pgid: 1 }, expected: [], skipped: true },
    { ids: { pid: 424242, pgid: 1 }, expected: [[424242, 'SIGKILL']] },
    {
      ids: { pid: 424242, pgid: 424242 },
      expected: [
        [-424242, 'SIGHUP'],
        [-424242, 'SIGKILL'],
      ],
    },
  ])
    await captureSignals(async (signals) => {
      const f = registry([terminal('shl-bad00001', ids)])
      assert.equal((await f.service.kill(operator, 'shl-bad00001')).killed, true)
      assert.deepEqual(signals, expected)
      assert.deepEqual(f.seen('shl-bad00001'), [
        'session-start',
        ...(skipped ? ['kill-skipped-invalid-target:kill-skipped-invalid-target'] : []),
        'kill:killed-by-operator',
      ])
      assert.equal(f.events.at(-1).exitReason, skipped ? 'kill-skipped-invalid-target' : 'killed-by-operator')
      assert.equal(f.records.size, 0)

      signals.length = 0
      const g = registry([terminal('shl-bad00002', ids)], { reload: () => ({ shell: { enabled: false } }) })
      await g.service.sweep()
      assert.deepEqual(signals, expected)
      assert.equal(g.seen('shl-bad00002').at(-1), 'grant-revoked:grant-revoked')
      assert.equal(g.records.size, 0)
    })
})

test('一条会话处理出错，不影响其他会话的回收', async () => {
  const f = registry([lease('lease-bad1'), lease('lease-idle1', { lastUsedAt: ago(61000) })], {
    conns: { 'lease-bad1': '1000', 'lease-idle1': '1000' },
    procName: () => null,
  })
  const { read } = f.ports.sessions
  f.ports.sessions.read = (id) => {
    if (id === 'lease-bad1') throw new Error('synthetic read failure')
    return read(id)
  }
  await f.service.sweep()
  assert.deepEqual(f.seen('lease-idle1'), ['lease-end:idle'])
  assert.match(f.faults[0].message, /synthetic read failure/)
  await until(() => !f.records.has('lease-idle1'))
})
