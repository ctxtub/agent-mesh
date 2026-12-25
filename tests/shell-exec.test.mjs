import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { main as cliMain } from '../apps/cli/lib/index.js'
import { SHELL_OUTPUT_BUDGET } from '../packages/device/shell/lib/exec.js'
import { ShellAuditLog } from '../packages/device/shell/lib/io/files.js'
import { keygenAvailable } from './helpers/keygen.mjs'
import { poolFixture, ran } from './helpers/shell.mjs'
import { node as fixture, link, operator, tmpRoot, until } from './helpers.mjs'

// shell.exec 的参数、返回值和命令行。连接怎么建、怎么复用见 shell-remote.test.mjs。

const withKeygen = keygenAvailable() ? test : test.skip
const commandOf = (opts) => opts.args[1].replace(/^#mesh-exec:\d+\n/, '')

test('工作目录和环境变量拼在命令前面，带引号也不会错；不在名单里的变量不收', async () => {
  const f = poolFixture()
  const result = await f.exec("pwd && echo 'x'", { cwd: "/w dir's", env: { TZ: 'UTC', CI: 'true' } })
  assert.equal(commandOf(f.runs[0]), `cd '/w dir'\\''s' && export TZ='UTC' CI='true' && pwd && echo 'x'`)
  const { durationMs, ...rest } = result
  assert.ok(durationMs >= 0)
  assert.deepEqual(rest, {
    sessionId: 'lease-0001~1',
    exitCode: 0,
    stdout: 'ok\n',
    stderr: '',
    truncated: { stdout: false, stderr: false },
    exitReason: 'exited',
  })
  for (const env of [{ PATH: '/x' }, { SSH_AUTH_SOCK: '/s' }, { LD_PRELOAD: '/l.so' }, { HOME: '/h' }, { FOO: 'bar' }, { '1BAD': 'x' }, { TZ: 'a\0b' }])
    await assert.rejects(f.exec('uname', { env }), (e) => (e.code === -32602 && e.reason === 'ENV_NOT_ALLOWED') || /env value is invalid/.test(e.message))
  assert.equal(f.runs.length, 1)
})

test('命令长度、超时、输出上限和标准输入都有范围；超出的不会发出去', async () => {
  const f = poolFixture()
  const accepted = [
    ['a'.repeat(32768), {}],
    ['x', { timeoutMs: 1000 }],
    ['x', { timeoutMs: 600000, maxOutputBytes: 2097152 }],
    ['x', { stdin: Buffer.alloc(2097152).toString('base64') }],
    ['x', { stdin: ' aGVs\nbG8= ' }],
  ]
  for (const [command, extra] of accepted) await f.exec(command, extra)
  assert.deepEqual(
    f.runs.map((r) => [r.timeoutMs, r.capBytes, r.capErrBytes, r.stdin?.length]),
    [
      [60000, 65536, 65536, undefined],
      [1000, 65536, 65536, undefined],
      [600000, 2097152, 65536, undefined],
      [60000, 65536, 65536, 2097152],
      [60000, 65536, 65536, 5],
    ],
  )
  assert.equal(SHELL_OUTPUT_BUDGET, 65536)
  for (const [command, extra] of [
    ['', {}],
    ['a'.repeat(32769), {}],
    ['x', { timeoutMs: 999 }],
    ['x', { timeoutMs: 600001 }],
    ['x', { maxOutputBytes: 1023 }],
    ['x', { maxOutputBytes: 2097153 }],
    ['x', { stdin: 'not base64!' }],
    ['x', { stdin: Buffer.alloc(2097153).toString('base64') }],
    ['x', { to: '' }],
  ])
    await assert.rejects(f.exec(command, extra), { code: -32602 })
  await assert.rejects(f.exec('x', { to: 'nowhere' }), /Target is not allowlisted/)
  await assert.rejects(f.exec('x', {}, { id: 'bare' }), /Invalid shell caller/)
  assert.equal(f.runs.length, accepted.length)
})

test('输出超过上限时截断并标记；审计里命令先脱敏，另记三路字节数', async () => {
  const f = poolFixture({
    run: () => ran({ stdout: 'abc', truncatedStdout: true, bytesIn: 5, bytesOut: 9000, bytesErr: 2 }),
    safe: (value) => String(value).replaceAll('synthetic-secret', '***'),
  })
  const { truncated } = await f.exec('echo synthetic-secret')
  assert.deepEqual(truncated, { stdout: true, stderr: false })
  const finished = f.events.find((e) => e.event === 'exec-finished')
  assert.deepEqual([finished.command, finished.bytesIn, finished.bytesOut, finished.bytesErr], ['echo ***', 5, 9000, 2])
})

/** PATH 上的假 ssh：登录时建好控制套接字并一直等着，执行命令时在本机跑。 */
const withFakeSsh = async (run) => {
  const bin = join(tmpRoot(), 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
for last; do :; done
case " $* " in
  *" -M "*) while [ "$1" != -S ]; do shift; done; : > "$2"; exec sleep 300 ;;
esac
exec sh -c "$last"
`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  const { PATH } = process.env
  process.env.PATH = `${bin}:${PATH}`
  try {
    return await run()
  } finally {
    process.env.PATH = PATH
  }
}
/** 两个真实的节点，经 HTTP 签发和终止；目标节点只给管理员执行授权。 */
const twoNodes = async (t) => {
  const a = await fixture(t, { root: tmpRoot('a-'), config: { nodeId: 'mac-primary', alias: 'mac' } })
  const b = await fixture(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: { enabled: true, sshd: { host: '100.64.0.9', port: 2222 }, grants: [{ from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty', 'exec'] }] },
    },
  })
  link(a, 'cloud', b)
  const audit = (n) => new ShellAuditLog({ stateDir: n.config.stateDir }).read()
  return { a, b, audit, exec: (command, extra, scope = operator, signal) => a.host.command(scope, 'shell.exec', { to: 'cloud', command, ...extra }, signal) }
}

withKeygen('两个节点之间：一张证书执行多条命令，两边都有审计；没有授权的调用方两边都记拒绝', async (t) => {
  const { a, b, audit, exec } = await twoNodes(t)
  await withFakeSsh(async () => {
    const results = [await exec('exit 0'), await exec('exit 42'), await exec('printf hello && exit 127')]
    assert.deepEqual(
      results.map((r) => [r.exitCode, r.stdout, r.exitReason]),
      [
        [0, '', 'exited'],
        [42, '', 'exited'],
        [127, 'hello', 'exited'],
      ],
    )
    const issued = audit(b).filter((e) => e.event === 'certify')
    assert.deepEqual(
      issued.map((e) => [e.target.mode, e.from]),
      [['exec-lease', 'mac-primary/@operator']],
    )
    assert.deepEqual(
      audit(a)
        .filter((e) => e.event === 'exec-finished')
        .map((e) => [e.direction, e.command, e.remoteExitCode, e.leaseId]),
      [
        ['out', 'exit 0', 0, issued[0].sessionId],
        ['out', 'exit 42', 42, issued[0].sessionId],
        ['out', 'printf hello && exit 127', 127, issued[0].sessionId],
      ],
    )
    // 对外给的是目标节点的名字，不是内部的路由键。
    const { sessions } = await a.host.command(operator, 'shell.sessions', {})
    assert.deepEqual(
      sessions.map((s) => [s.mode, s.direction, s.target]),
      [['exec-lease', 'out', 'cloud-primary']],
    )
  })
  await assert.rejects(exec('id', {}, { id: 'cap', agentId: 'dsh' }), (e) => e.code === -32004)
  assert.ok(audit(a).some((e) => e.event === 'deny' && e.direction === 'out'))
  assert.ok(audit(b).some((e) => e.event === 'deny' && e.reason === 'not-granted'))
})

withKeygen('两个节点之间：取消后本机的 ssh 立即终止，并请目标节点终止命令', async (t) => {
  const { a, b, audit, exec } = await twoNodes(t)
  const dir = tmpRoot()
  await withFakeSsh(async () => {
    const controller = new AbortController()
    const running = exec(`echo $$ > ${dir}/pid; sleep 300; touch ${dir}/finished`, { timeoutMs: 600000 }, operator, controller.signal)
    const pid = await until(() => existsSync(join(dir, 'pid')) && Number(readFileSync(join(dir, 'pid'), 'utf8')))
    controller.abort()
    const result = await running
    assert.deepEqual([result.exitCode, result.exitReason], [null, 'canceled'])
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
    assert.equal(existsSync(join(dir, 'finished')), false)
    // 目标节点上已经没有这条命令的登记，连接还是对方自己的：当作已经结束，不记成拒绝。
    const asked = audit(a).at(-1)
    assert.deepEqual([asked.event, asked.reason, asked.sessionId], ['kill', 'canceled', result.sessionId])
    assert.ok(!audit(b).some((e) => e.event === 'deny'))
  })
})

withKeygen('命令行 shell exec：远端的退出码只写在 JSON 里，命令行自己仍以 0 退出', async (t) => {
  const { a } = await twoNodes(t)
  const admin = join(a.test.directory, 'admin.json')
  writeFileSync(admin, `${JSON.stringify({ token: a.adminToken, socket: a.socket })}\n`, { mode: 0o600 })
  const printed = t.mock.method(console, 'log', () => {})
  await withFakeSsh(async () => {
    assert.equal(await cliMain(['shell', 'exec', 'cloud', '--json', '--admin-file', admin, '--', 'printf hi; exit 42']), 0)
  })
  const result = JSON.parse(printed.mock.calls.at(-1).arguments[0])
  assert.deepEqual([result.exitCode, result.stdout], [42, 'hi'])
  await assert.rejects(cliMain(['shell', 'exec', 'cloud', '--admin-file', admin, '--json']))
})
