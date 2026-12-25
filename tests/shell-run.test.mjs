import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { clearLinks, prepareLink } from '../packages/device/shell/lib/io/link.js'
import { run } from '../packages/device/shell/lib/io/run.js'
import { tmpRoot, until } from './helpers.mjs'

// 有界执行一个进程，以及保持一条 ssh 连接。真实的 sshd 见 shell-ssh.test.mjs。

const sh = (command, over = {}) => run({ file: 'sh', args: ['-c', command], timeoutMs: 5000, capBytes: 16384, capErrBytes: 16384, ...over })
const payload = Buffer.alloc(3 * 1024 * 1024 + 17, 197)
/** 假的子进程；由 onChild 决定什么时候输出、什么时候退出。 */
const fake = (onChild) => (_file, _args, opts) => {
  const child = new EventEmitter()
  child.stdin = opts.stdio[0] === 'pipe' ? new PassThrough() : null
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.pid = 987654321
  child.done = (code = 0, output) => {
    child.stdout.end(output)
    child.stderr.end()
    child.emit('exit', code, null)
  }
  setImmediate(() => onChild(child))
  return child
}

test('退出码、信号和两路输出照实返回', async () => {
  for (const code of [0, 42, 126, 127, 143, 255]) assert.equal((await sh(`exit ${code}`)).code, code)
  const out = await sh('printf out; printf err >&2')
  assert.deepEqual([out.stdout, out.stderr, out.bytesOut, out.bytesErr, out.timedOut, out.canceled], ['out', 'err', 3, 3, false, false])
  const signaled = await sh('kill -9 $$')
  assert.deepEqual([signaled.code, signaled.signal], [null, 'SIGKILL'])
  await assert.rejects(run({ file: '/nonexistent/shell', args: [], timeoutMs: 1000, capBytes: 10, capErrBytes: 10 }), { code: 'ENOENT' })
})

test('两路输出各按自己的上限截断，字节数记全部', async () => {
  const exact = await sh('head -c 16384 /dev/zero')
  assert.deepEqual([exact.stdout.length, exact.truncatedStdout, exact.bytesOut], [16384, false, 16384])
  const over = await sh('printf 01234567890123456789; printf abcdefghijklmnopqrst >&2', { capBytes: 10, capErrBytes: 15 })
  assert.deepEqual([over.stdout, over.truncatedStdout, over.bytesOut], ['0123456789', true, 20])
  assert.deepEqual([over.stderr, over.truncatedStderr, over.bytesErr], ['abcdefghijklmno', true, 20])
})

test('标准输入写完就关；没有输入时不给；命令没读完就退出不算失败', async () => {
  const echoed = await sh('cat', { stdin: Buffer.from('hello stdin') })
  assert.deepEqual([echoed.stdout, echoed.bytesIn], ['hello stdin', 11])
  assert.equal((await sh('cat')).stdout, '')
  assert.equal((await sh('exit 0', { stdin: payload })).code, 0)
  for (const field of ['stdinFile', 'stdoutFile']) assert.throws(() => sh('true', { stdin: Buffer.from('x'), [field]: '/synthetic' }), /mutually exclusive/)
})

test('超时先发 SIGTERM，宽限过后再发 SIGKILL，整个进程组都终止', async () => {
  const file = join(tmpRoot(), 'pid')
  const started = Date.now()
  const late = await sh(`trap '' TERM; sleep 300 & echo $! > '${file}'; while :; do sleep 1; done`, { timeoutMs: 400, killGraceMs: 300 })
  assert.equal(late.timedOut, true)
  assert.ok(Date.now() - started < 5000)
  assert.throws(() => process.kill(Number(readFileSync(file, 'utf8')), 0), /ESRCH/)
})

test('取消立即终止；还没开始就取消的也一样', async () => {
  const controller = new AbortController()
  const pending = sh('sleep 300', { signal: controller.signal, onSpawn: () => setImmediate(() => controller.abort()) })
  assert.equal((await pending).canceled, true)
  assert.equal((await sh('sleep 300', { signal: controller.signal })).canceled, true)
})

test('登记失败时终止刚启动的进程，按失败返回', async () => {
  let pid
  const failed = sh('sleep 300', {
    onSpawn: (value) => {
      pid = value
      throw new Error('synthetic registry failure')
    },
  })
  await assert.rejects(failed, /synthetic registry failure/)
  await until(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  })
})

test('进程退出后等两路输出收完；后台进程一直占着管道时最多再等 2 秒', async (t) => {
  let child
  let settled = false
  const pending = sh('', {
    spawn: fake((c) => {
      child = c
      c.emit('exit', 42, null)
    }),
  }).finally(() => {
    settled = true
  })
  await until(() => child)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  child.stdout.end('hi')
  child.stderr.end('last stderr')
  const result = await pending
  assert.deepEqual([result.code, result.stdout, result.stderr], [42, 'hi', 'last stderr'])

  t.mock.timers.enable({ apis: ['setTimeout'] })
  settled = false
  const held = sh('', { spawn: () => child }).finally(() => {
    settled = true
  })
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.emit('exit', 0, null)
  t.mock.timers.tick(1999)
  await Promise.resolve()
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  assert.equal((await held).code, 0)
})

test('超时或取消后只收已经到了的输出，不等还占着管道的进程', async () => {
  const controller = new AbortController()
  const startedAt = Date.now()
  const result = await sh('', {
    signal: controller.signal,
    spawn: fake((child) => {
      child.stdout.write('begin')
      controller.abort()
      child.emit('exit', null, 'SIGKILL')
    }),
  })
  assert.deepEqual([result.canceled, result.stdout], [true, 'begin'])
  assert.ok(Date.now() - startedAt < 1500)
})

test('从文件读输入、把输出写进文件：不截断，也不进内存；写完才返回', async () => {
  const dir = tmpRoot()
  const input = join(dir, 'input')
  const output = join(dir, 'output')
  writeFileSync(input, payload)
  const sent = await sh(`cat > '${output}'`, { stdinFile: input })
  assert.equal(sent.bytesIn, payload.length)
  assert.ok(readFileSync(output).equals(payload))
  // 目标文件已经存在时整个换掉：连接断开后重试会再写一次。
  writeFileSync(output, Buffer.alloc(payload.length + 100, 1))
  const received = await sh('', {
    stdoutFile: output,
    spawn: fake((child) => {
      child.emit('exit', 0, null)
      setImmediate(() => {
        child.stdout.end(payload)
        child.stderr.end()
      })
    }),
  })
  assert.deepEqual([received.bytesOut, received.stdout, received.truncatedStdout], [payload.length, '', false])
  assert.ok(readFileSync(output).equals(payload))
})

test('读写本机文件出错：终止进程组，返回出错原因', async (t) => {
  const dir = tmpRoot()
  for (const [field, file, expected] of [
    ['stdinFile', join(dir, 'missing'), /ENOENT/],
    ['stdoutFile', dir, /EISDIR/],
  ]) {
    let child
    const kill = t.mock.method(process, 'kill', () => {
      setImmediate(() => child.done(255))
      return true
    })
    const result = await sh('', { [field]: file, spawn: (...args) => (child = fake(() => {})(...args)) })
    assert.deepEqual(kill.mock.calls[0].arguments, [-987654321, 'SIGKILL'])
    assert.match(result.ioError, expected)
    kill.mock.restore()
  }
})

const ISSUED = {
  sessionId: 'lease-test1',
  certificate: 'cert-fixture',
  unixUser: 'root',
  sshdHost: '100.64.0.9',
  sshdPort: 36999,
  hostPublicKey: 'ssh-ed25519 AAAAhost',
}
/** 假 ssh：记下参数和登录时的目录内容，再按 body 行事。$S 是控制套接字的路径。 */
const fakeSsh = (body) => {
  const dir = tmpRoot()
  const file = join(dir, 'ssh')
  writeFileSync(
    file,
    `#!/bin/sh
printf '%s\\n' "$@" > '${dir}/argv'
while [ "$1" != -S ]; do shift; done
S=$2
D=$(dirname "$S")
cp "$D/known_hosts" "$D/id-cert.pub" '${dir}/'
${body}
`,
  )
  chmodSync(file, 0o755)
  return { ssh: file, saved: (name) => readFileSync(join(dir, name), 'utf8') }
}
/** 路径短一点，控制套接字的路径有长度上限。 */
const shortRoot = () => tmpRoot('l-')
const mux = (stateDir) => join(stateDir, 'shell', 'mux')

test('登录：套接字出现就算成功，随后删掉密钥和证书；断开后目录整个删掉', async () => {
  const stateDir = shortRoot()
  const { ssh, saved } = fakeSsh('sleep 0.1; : > "$S"; exec sleep 300')
  const pending = prepareLink(stateDir, { ssh })
  assert.match(pending.publicKey, /^ssh-ed25519 \S+ mesh-shell$/)
  const link = await pending.login(ISSUED)
  const [dir] = readdirSync(mux(stateDir))
  assert.deepEqual(readdirSync(join(mux(stateDir), dir)), ['c'])
  assert.equal(saved('id-cert.pub'), 'cert-fixture\n')
  assert.equal(saved('known_hosts'), '[100.64.0.9]:36999 ssh-ed25519 AAAAhost\n')
  const master = saved('argv').trim().split('\n')
  assert.deepEqual([master.includes('-M'), master.includes('-N'), master.at(-1)], [true, true, 'root@100.64.0.9'])
  assert.ok(master.includes('StrictHostKeyChecking=yes'))
  // 执行命令时只认这条连接：断了就失败，不另外登录。
  const argv = link.argv('#mesh-exec:1\ntrue')
  assert.ok(argv.includes('ProxyCommand=false') && argv.includes('ControlMaster=no'))
  assert.deepEqual([argv[argv.indexOf('-S') + 1], argv.at(-1)], [join(mux(stateDir), dir, 'c'), '#mesh-exec:1\ntrue'])
  assert.equal(link.dead, false)
  link.close()
  await link.closed
  assert.equal(link.dead, true)
  assert.deepEqual(readdirSync(mux(stateDir)), [])
})

test('登录失败：带上 ssh 给出的原因，可以用同一张证书再试；没有回应的到时间就放弃', async () => {
  const stateDir = shortRoot()
  const refused = fakeSsh('echo "Connection refused" >&2; exit 255')
  const pending = prepareLink(stateDir, { ssh: refused.ssh })
  await assert.rejects(pending.login({ ...ISSUED, sshdPort: 22, hostPublicKey: null }), { message: 'SSH login failed: Connection refused' })
  assert.ok(refused.saved('argv').includes('StrictHostKeyChecking=accept-new'))
  await assert.rejects(pending.login(ISSUED), /Connection refused/)
  assert.equal(readdirSync(mux(stateDir)).length, 1, '还可以再试')
  pending.discard()
  assert.deepEqual(readdirSync(mux(stateDir)), [])

  const silent = prepareLink(stateDir, { ssh: fakeSsh('exec sleep 300').ssh, loginMs: 200 })
  await assert.rejects(silent.login(ISSUED), { message: 'SSH login failed: no answer within 0.2s' })
  silent.discard()
  const missing = prepareLink(stateDir, { ssh: '/nonexistent/ssh' })
  await assert.rejects(missing.login(ISSUED), /ENOENT/)
  missing.discard()
})

test('登录途中不要了：立即终止 ssh', async () => {
  const stateDir = shortRoot()
  const pending = prepareLink(stateDir, { ssh: fakeSsh('exec sleep 300').ssh })
  const login = assert.rejects(pending.login(ISSUED), { message: 'SSH login failed: canceled' })
  setTimeout(() => pending.discard(), 50)
  await login
  assert.deepEqual(readdirSync(mux(stateDir)), [])
})

test('状态目录太深放不下控制套接字：直接说明，不留目录', () => {
  const stateDir = join(shortRoot(), 'x'.repeat(80))
  assert.throws(() => prepareLink(stateDir), /too long for an SSH control socket/)
  assert.deepEqual(readdirSync(mux(stateDir)), [])
})

test('启动时清掉上次留下的连接目录；没有目录时什么也不做', () => {
  const stateDir = shortRoot()
  clearLinks(stateDir)
  for (const name of ['c-old1', 'c-old2']) mkdirSync(join(mux(stateDir), name), { recursive: true })
  writeFileSync(join(mux(stateDir), 'c-old1', 'id'), 'synthetic')
  clearLinks(stateDir)
  assert.deepEqual(readdirSync(mux(stateDir)), [])
  assert.ok(existsSync(mux(stateDir)))
})
