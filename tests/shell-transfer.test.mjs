import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { connect } from '@agent-mesh/infra/ipc'
import { main as cliMain } from '../apps/cli/lib/index.js'
import { parseTarget } from '../apps/cli/lib/shell.js'
import { poolFixture, ran } from './helpers/shell.mjs'
import { node as meshFixture, operator, tmpRoot, until } from './helpers.mjs'

const payload = Buffer.alloc(3 * 1024 * 1024 + 17, 197)

/** 传文件用的连接池；run 收到执行参数、去掉序号的命令和第几条。 */
const setup = (run, over = {}) => {
  const dir = tmpRoot()
  const f = poolFixture({ run: (opts, n, link) => run(opts, commandOf(opts), n, link), ...over })
  const args = { to: 'mac', direction: 'push', local: join(dir, 'data.bin'), remote: "/synthetic/path with ' quote" }
  return {
    ...f,
    dir,
    local: args.local,
    transfer: (over = {}, signal) => f.service.transfer(operator, { ...args, ...over }, signal),
    audits: () => f.events.filter((e) => e.event === 'transfer'),
    leftovers: () => readdirSync(dir, { recursive: true }).filter((name) => name.includes('.mesh-pull.')),
  }
}
const commandOf = (opts) => opts.args[1].replace(/^#mesh-exec:\d+\n/, '')
const received = (opts, content = payload) => {
  writeFileSync(opts.stdoutFile, content)
  return ran({ stdout: '', bytesOut: content.length, stderr: `MESH-SIZE:${content.length}\n` })
}
const sent = (opts, over = {}) => ran({ stdout: '', bytesOut: 0, bytesIn: readFileSync(opts.stdinFile).length, ...over })

test('发送：文件一次流过去，核对字节数后改名；返回值和审计各一份', async () => {
  const f = setup((opts, command) => {
    assert.match(command, /cat > .*mesh-push\.[a-f0-9]{8}/)
    assert.match(command, /'\\''/)
    return sent(opts)
  })
  writeFileSync(f.local, payload)
  const result = await f.transfer()
  assert.deepEqual(Object.keys(result).sort(), ['bytes', 'direction', 'durationMs', 'localPath', 'node', 'remotePath', 'sessionId', 'transferId'])
  assert.match(result.transferId, /^xfr-/)
  assert.deepEqual([result.bytes, result.node, result.sessionId], [payload.length, 'mac-primary', 'lease-0001~1'])
  assert.equal(f.runs[0].timeoutMs, 600000)
  assert.deepEqual(
    f.audits().map((e) => [e.direction, e.outcome, e.bytes, e.node, e.from]),
    [['push', 'ok', payload.length, 'mac-primary', 'cloud-primary/@operator']],
  )
  // 传一小时的大文件也走同一条连接，不另签证书。
  assert.equal((await f.transfer({ timeoutMs: 3600000 })).sessionId, 'lease-0001~2')
  assert.equal(f.certified.length, 1)
})

test('发送：目标的上级目录不存在时先建好，写完不留临时文件；空文件也能传', async () => {
  const f = setup((opts, command) => {
    execFileSync('sh', ['-c', command], { input: readFileSync(opts.stdinFile) })
    return sent(opts)
  })
  for (const [name, content] of [
    ['remote.bin', payload],
    ['empty.bin', Buffer.alloc(0)],
  ]) {
    const remote = join(f.dir, name, 'a', 'b', name)
    writeFileSync(f.local, content)
    assert.equal((await f.transfer({ remote })).bytes, content.length)
    assert.ok(readFileSync(remote).equals(content))
    assert.deepEqual(readdirSync(dirname(remote)), [name])
  }
})

test('发送失败：另发一条限时的命令清掉目标上的临时文件，清理结果写进审计', async () => {
  const denied = setup((_opts, _command, n) => (n === 1 ? ran({ code: 70, stderr: 'synthetic denied', bytesIn: 19 }) : undefined))
  writeFileSync(denied.local, payload)
  await assert.rejects(denied.transfer(), /exit code 70: synthetic denied/)
  assert.match(commandOf(denied.runs[1]), /^rm -f -- .*mesh-push\.[a-f0-9]{8}/)
  assert.deepEqual([denied.runs[1].timeoutMs, denied.runs[1].stdinFile], [15000, undefined])
  assert.deepEqual(
    denied.audits().map((e) => [e.outcome, e.cleanup, e.bytes]),
    [['failed', 'ok', 19]],
  )

  const short = setup((_opts, _command, n) => (n === 1 ? ran({ bytesIn: payload.length - 1 }) : ran({ code: 1 })))
  writeFileSync(short.local, payload)
  await assert.rejects(short.transfer(), /Transfer size mismatch: expected 3145745, got 3145744/)
  assert.equal(short.audits()[0].cleanup, 'failed')

  const killed = setup((_opts, _command, n, link) => {
    if (n > 1) return undefined
    link.drop()
    return ran({ code: 255, bytesIn: 5 })
  })
  writeFileSync(killed.local, payload)
  await assert.rejects(killed.transfer(), /failed with disconnected/)
  assert.deepEqual([killed.audits()[0].cleanup, killed.certified.length], ['ok', 2])
})

test('取回：先写临时文件，字节数对上再替换；上级目录不存在时先建好；空文件也能取', async () => {
  const contents = [payload, Buffer.alloc(0)]
  const f = setup((opts, command) => {
    assert.match(command, /printf 'MESH-SIZE:%s\\n'/)
    return received(opts, contents.shift())
  })
  writeFileSync(f.local, 'old synthetic data')
  assert.equal((await f.transfer({ direction: 'pull' })).bytes, payload.length)
  assert.ok(readFileSync(f.local).equals(payload))
  const nested = join(f.dir, 'x', 'y', 'z.bin')
  assert.equal((await f.transfer({ direction: 'pull', local: nested })).bytes, 0)
  assert.equal(readFileSync(nested).length, 0)
  assert.deepEqual(f.leftovers(), [])
})

test('取回失败：本地原来的文件不动，不留临时文件', async () => {
  for (const [run, expected] of [
    [(opts) => ({ ...received(opts), bytesOut: payload.length - 1 }), /Transfer size mismatch/],
    [(opts) => ({ ...received(opts), stderr: 'synthetic diagnostic' }), /MESH-SIZE/],
    [(opts) => ({ ...received(opts), ioError: 'synthetic disk full' }), /synthetic disk full/],
    [() => ran({ code: 1, stderr: `synthetic missing ${'x'.repeat(800)}` }), /exit code 1: synthetic missing x{400,500}$/],
    // 报大小的那一行是内部标记，不写进报错
    [() => ran({ code: 1, stderr: 'synthetic a\nMESH-SIZE:\nsynthetic b\n' }), /exit code 1: synthetic a\nsynthetic b$/],
    [() => ran({ code: 1, stderr: 'MESH-SIZE:12\n' }), /exit code 1$/],
  ])
    for (const existing of [false, true]) {
      const f = setup(run)
      if (existing) writeFileSync(f.local, 'original')
      await assert.rejects(f.transfer({ direction: 'pull' }), expected)
      assert.equal(existsSync(f.local) && readFileSync(f.local, 'utf8'), existing && 'original')
      assert.deepEqual(f.leftovers(), [])
      assert.equal(f.audits()[0].outcome, 'failed')
    }
})

test('目标节点不认旧连接时整个重传：输入从头读，输出从头写', async () => {
  const refused = ran({ code: 255, stdout: '', bytesOut: 0, stderr: 'agent-mesh: exec lease rejected (lease-invalid)\n' })
  const push = setup((opts, _command, n) => (n === 1 ? refused : sent(opts)))
  writeFileSync(push.local, payload)
  assert.equal((await push.transfer()).bytes, payload.length)
  assert.deepEqual([push.certified.length, push.audits().length], [2, 1])
  const pull = setup((opts, _command, n) => (n === 1 ? refused : received(opts)))
  await pull.transfer({ direction: 'pull' })
  assert.equal(pull.runs[0].stdoutFile, pull.runs[1].stdoutFile)
  assert.ok(readFileSync(pull.local).equals(payload))
})

for (const direction of ['push', 'pull'])
  test(`${direction === 'push' ? '发送' : '取回'}途中取消或超时：两边的临时文件都清掉`, async () => {
    for (const canceled of [true, false]) {
      const controller = new AbortController()
      const f = setup((opts, _command, n) => {
        if (n > 1) return undefined
        if (direction === 'pull') writeFileSync(opts.stdoutFile, 'partial')
        if (canceled) controller.abort()
        return ran({ code: 255, bytesIn: 7, bytesOut: 7, canceled, timedOut: !canceled })
      })
      writeFileSync(f.local, payload)
      await assert.rejects(f.transfer({ direction }, controller.signal), canceled ? /aborted/ : /timed out/)
      const [audit] = f.audits()
      assert.deepEqual([audit.outcome, audit.bytes], [canceled ? 'aborted' : 'failed', 7])
      if (direction === 'push') {
        assert.match(commandOf(f.runs[1]), /^rm -f --/)
        assert.equal(f.runs[1].signal, undefined, '清理不受取消影响')
      } else assert.deepEqual(f.leftovers(), [])
    }
  })

test('参数不对或没有授权：什么都不执行，照样记一条失败', async () => {
  for (const patch of [
    { local: 'relative' },
    { remote: 'relative' },
    { remote: '/a\0b' },
    { direction: 'invalid' },
    { timeoutMs: 999 },
    { timeoutMs: 3600001 },
  ]) {
    const f = setup(() => assert.fail('must not run'))
    await assert.rejects(f.transfer(patch), { code: -32602 })
    assert.deepEqual([f.audits().map((e) => e.outcome), f.certified.length], [['failed'], 0])
  }
  const f = setup(() => assert.fail('must not run'), {
    certify: () => {
      throw new Error('synthetic certify denied')
    },
  })
  writeFileSync(f.local, payload)
  await assert.rejects(f.transfer(), /synthetic certify denied/)
  assert.deepEqual(
    f.audits().map((e) => e.outcome),
    ['failed'],
  )
  assert.ok(f.events.some((e) => e.event === 'deny'))
})

test('命令行：目标写成 节点:绝对路径', () => {
  assert.deepEqual(parseTarget('node:/synthetic:a'), { node: 'node', remotePath: '/synthetic:a' })
  assert.throws(() => parseTarget('missing'), /Target must be in format NODE:REMOTE_ABS_PATH/)
  assert.throws(() => parseTarget('node:relative'), /Remote path must be absolute/)
})

for (const direction of ['push', 'pull'])
  test(`命令行 shell ${direction}：本地路径换成绝对路径，超时可以写 1m，结果是一行 JSON`, async (t) => {
    const mesh = await meshFixture(t)
    const admin = join(mesh.test.directory, 'admin.json')
    writeFileSync(admin, JSON.stringify({ token: mesh.adminToken, socket: mesh.socket }), { mode: 0o600 })
    const observed = []
    mesh.ctx.meshShell.transfer = async (_scope, args) => {
      observed.push(args)
      return { synthetic: true }
    }
    const printed = t.mock.method(console, 'log', () => {})
    const positionals = direction === 'push' ? ['synthetic.bin', 'remote:/synthetic'] : ['remote:/synthetic', 'synthetic.bin']
    assert.equal(await cliMain(['shell', direction, ...positionals, '--admin-file', admin]), 0)
    assert.equal(await cliMain(['shell', direction, ...positionals, '--timeout', '1m', '--admin-file', admin]), 0)
    const args = { to: 'remote', direction, local: resolve(process.cwd(), 'synthetic.bin'), remote: '/synthetic' }
    assert.deepEqual(observed, [
      { ...args, timeoutMs: 600000 },
      { ...args, timeoutMs: 60000 },
    ])
    assert.deepEqual(
      printed.mock.calls.map((c) => c.arguments),
      [['{"synthetic":true}'], ['{"synthetic":true}']],
    )
  })

test('控制连接断开时，正在传的文件随之取消', async (t) => {
  const mesh = await meshFixture(t)
  let observed
  mesh.ctx.meshShell.transfer = (_scope, _args, signal) => {
    observed = signal
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true }))
  }
  const peer = await connect(mesh.socket, { role: 'operator', token: mesh.adminToken })
  const args = { to: 'remote', direction: 'push', local: '/synthetic/a', remote: '/synthetic/b' }
  const lost = assert.rejects(peer.request('command', { method: 'shell.transfer', args }), /disconnected/)
  await until(() => observed)
  assert.equal(observed.aborted, false)
  peer.close()
  await lost
  await until(() => observed.aborted)
})
