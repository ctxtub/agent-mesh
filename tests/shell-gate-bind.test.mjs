import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ShellAuditLog, ShellSessionFiles } from '../packages/device/shell/lib/io/files.js'
import { runShellGate } from '../packages/device/shell/lib/io/gate.js'
import { tmpRoot } from './helpers.mjs'

// 同一条共用连接上最先到的几条命令会同时登记连接绑定（.conn）：
// 登记要一步到位，不能让另一个入口程序读到空文件而误判 lease-conn-mismatch。

const SSHD_PID = 8888
const sshdAncestor = (cmd) => (cmd === 'ps' ? { status: 0, stdout: '1 sshd\n', stderr: '' } : { status: 0, stdout: '', stderr: '' })
const sink = (chunks) => ({ write: (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)) })

const writeLease = (sessions, leaseId) =>
  sessions.write({
    sessionId: leaseId,
    status: 'leased',
    from: 'cloud-primary/dsh',
    unixUser: 'root',
    mode: 'exec-lease',
  })

const runGate = (dir, leaseId, seq, stderrChunks) =>
  runShellGate({
    stateDir: dir,
    env: { SHELL: '/bin/sh', SSH_ORIGINAL_COMMAND: `#mesh-exec:${seq}\nexit 0` },
    session: leaseId,
    ppid: SSHD_PID,
    spawnSync: sshdAncestor,
    stdout: sink([]),
    stderr: sink(stderrChunks),
  })

test('连接绑定：另一个入口程序已建文件但还没写入进程号时，等到内容后正常执行', async () => {
  const dir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir: dir })
  const leaseId = 'lease-race0001'
  writeLease(sessions, leaseId)

  // 模拟并发的另一个入口程序处在 open(O_EXCL) 与 write 之间：文件存在、内容为空，50 ms 后写入同一 PID。
  const connFile = sessions.connFileFor(leaseId)
  writeFileSync(connFile, '', { mode: 0o600 })
  const filler = setTimeout(() => writeFileSync(connFile, String(SSHD_PID), { mode: 0o600 }), 50)

  const stderrChunks = []
  const code = await runGate(dir, leaseId, 1, stderrChunks)
  clearTimeout(filler)

  assert.equal(Buffer.concat(stderrChunks).toString(), '', '不得出现拒绝告警')
  assert.equal(code, 0)
  assert.equal(sessions.read(`${leaseId}~1`)?.status, 'ended')
  assert.equal(sessions.readConn(leaseId), String(SSHD_PID))
  const denies = new ShellAuditLog({ stateDir: dir }).read().filter((r) => r.event === 'deny')
  assert.deepEqual(denies, [])
})

test('连接绑定：文件一直为空时约 1 秒后拒绝，不执行命令', async () => {
  const dir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir: dir })
  const leaseId = 'lease-race0002'
  writeLease(sessions, leaseId)
  writeFileSync(sessions.connFileFor(leaseId), '', { mode: 0o600 })

  const stderrChunks = []
  const started = Date.now()
  const code = await runGate(dir, leaseId, 1, stderrChunks)
  const elapsed = Date.now() - started

  assert.equal(code, 255)
  assert.match(Buffer.concat(stderrChunks).toString(), /lease-conn-mismatch/)
  assert.ok(elapsed >= 900, `应等待约 1 秒再拒绝，实际 ${elapsed} ms`)
  assert.ok(elapsed < 5000, `等待不应过长，实际 ${elapsed} ms`)
  assert.equal(sessions.read(`${leaseId}~1`), null, '被拒时不登记命令')
})

test('连接绑定：已经属于另一条连接时立即拒绝，不等待', async () => {
  const dir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir: dir })
  const leaseId = 'lease-race0003'
  writeLease(sessions, leaseId)
  writeFileSync(sessions.connFileFor(leaseId), '9999', { mode: 0o600 })

  const stderrChunks = []
  const started = Date.now()
  const code = await runGate(dir, leaseId, 1, stderrChunks)
  const elapsed = Date.now() - started

  assert.equal(code, 255)
  assert.match(Buffer.concat(stderrChunks).toString(), /lease-conn-mismatch/)
  assert.ok(elapsed < 500, `应立即拒绝，实际 ${elapsed} ms`)
  assert.equal(sessions.readConn(leaseId), '9999', '已有绑定不得被覆盖')
})

// 真实的多进程并发：每轮 N 个 node 进程同时跑入口程序（同一条连接），等屏障文件出现后一起开始。
const GATE_URL = new URL('../packages/device/shell/lib/io/gate.js', import.meta.url).href
const CHILD = `
import { existsSync } from 'node:fs';
import { runShellGate } from ${JSON.stringify(GATE_URL)};
const [dir, leaseId, seq, barrier] = process.argv.slice(1);
while (!existsSync(barrier)) await new Promise((r) => setTimeout(r, 1));
const code = await runShellGate({
  stateDir: dir,
  env: { SHELL: '/bin/sh', SSH_ORIGINAL_COMMAND: '#mesh-exec:' + seq + '\\nexit 0' },
  session: leaseId,
  ppid: ${SSHD_PID},
  spawnSync: (cmd) => (cmd === 'ps' ? { status: 0, stdout: '1 sshd\\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
  stdout: { write() {} },
  stderr: process.stderr
});
process.exit(code);
`

const runChild = (args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (c) => {
      stderr += c
    })
    child.on('exit', (code) => resolve({ code, stderr }))
  })

test('多进程并发：同一条连接上最先到的 8 条命令一条也不误拒，不留临时文件', { timeout: 120000 }, async () => {
  const ROUNDS = 6
  const N = 8
  const dir = tmpRoot()
  const sessions = new ShellSessionFiles({ stateDir: dir })
  const failures = []
  for (let r = 0; r < ROUNDS; r++) {
    const leaseId = `lease-stress${String(r).padStart(4, '0')}`
    writeLease(sessions, leaseId)
    const barrier = join(dir, `go-${r}`)
    const runs = Array.from({ length: N }, (_, i) => runChild([dir, leaseId, String(i + 1), barrier]))
    // 给子进程启动与加载模块的时间，再同时放行。
    await new Promise((res) => setTimeout(res, 800))
    writeFileSync(barrier, '')
    const results = await Promise.all(runs)
    for (const [i, res] of results.entries()) {
      if (res.code !== 0) failures.push(`round ${r} seq ${i + 1}: exit ${res.code} ${res.stderr.trim()}`)
    }
    assert.equal(sessions.readConn(leaseId), String(SSHD_PID))
    const tmpLeft = readdirSync(sessions.dir).filter((n) => n.startsWith(`${leaseId}.conn.`))
    assert.deepEqual(tmpLeft, [], `round ${r} 残留临时文件`)
  }
  assert.deepEqual(failures, [])
})
