import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkMeshSshdListener } from '../packages/device/shell/lib/io/sshd.js'
import { keygenAvailable } from './helpers/keygen.mjs'
import { node as fixture, operator, tmpRoot } from './helpers.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEPLOY = join(ROOT, 'examples', 'sshd-mesh')
const SHELL = {
  enabled: true,
  sshd: { host: '100.64.0.9', port: 36999, hostKeyFile: '/nonexistent/hostkey.pub' },
  grants: [{ from: 'mac-primary/@operator', unixUser: 'root', modes: ['pty'] }],
}
const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAA host-a'
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKeyBBBBBBBBBBBBBBBBBBBBBBBBBBB host-b'

const scanLines =
  (...lines) =>
  (host, port) =>
    `${host}:${port} ${lines.join(`\n${host}:${port} `)}\n`

test('doctor：专用实例监听与 host key 匹配', async () => {
  // ok：keyscan 应答的 key 与 hostKeyFile 一致。
  const ok = await checkMeshSshdListener(SHELL, {
    scan: scanLines(KEY_A.split(' ')[0] + ' ' + KEY_A.split(' ')[1]),
    readFile: () => KEY_A + '\n',
  })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.hostKeyVerified, true)
  assert.equal(ok.port, 36999)
  // 未监听：keyscan 空输出。
  const down = await checkMeshSshdListener(SHELL, { scan: () => '' })
  assert.equal(down.status, 'not-listening')
  assert.ok(down.reason)
  // 不匹配：应答的 key 与配置不符（监听者可能是系统 sshd）。
  const mismatch = await checkMeshSshdListener(SHELL, { scan: scanLines(KEY_B.split(' ').slice(0, 2).join(' ')), readFile: () => KEY_A })
  assert.equal(mismatch.status, 'hostkey-mismatch')
  assert.ok(mismatch.expected.includes(KEY_A.split(' ')[1]))
  assert.equal(mismatch.offered.length, 1)
  // unverifiable 三分支：未启用 / 工具不可用 / hostKeyFile 不可读。
  for (const off of [undefined, { enabled: false }]) {
    const r = await checkMeshSshdListener(off)
    assert.equal(r.status, 'unverifiable')
    assert.ok(r.reason)
  }
  const noTool = await checkMeshSshdListener(SHELL, { scan: () => null })
  assert.equal(noTool.status, 'unverifiable')
  const unreadable = await checkMeshSshdListener(SHELL, { scan: scanLines(KEY_A.split(' ').slice(0, 2).join(' ')), readFile: () => null })
  assert.equal(unreadable.status, 'unverifiable')
  // 未配置 hostKeyFile：listening 成立但 host key 未比对，如实标注。
  const noKeyFile = await checkMeshSshdListener({ ...SHELL, sshd: { host: 'h', port: 22 } }, { scan: scanLines(KEY_B.split(' ').slice(0, 2).join(' ')) })
  assert.equal(noKeyFile.status, 'ok')
  assert.equal(noKeyFile.hostKeyVerified, false)
})

test('doctor 命令面：shell 段给出两项检查', async (t) => {
  const mesh = await fixture(t, {})
  const doctor = await mesh.host.command(operator, 'doctor', {})
  assert.ok(doctor.shell && typeof doctor.shell === 'object')
  for (const key of ['principals', 'sshd']) {
    assert.ok(doctor.shell[key], `doctor.shell.${key} missing`)
    assert.ok(['ok', 'not-listening', 'hostkey-mismatch', 'inconsistent', 'unverifiable'].includes(doctor.shell[key].status))
  }
  // 夹具没有启用 shell，两项都如实报告无法核对。
  assert.equal(doctor.shell.principals.status, 'unverifiable')
  assert.equal(doctor.shell.sshd.status, 'unverifiable')
})

const fakeCa = (dir) => {
  const sdir = join(dir, 'state', 'shell')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, 'ca.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA agent-mesh-shell-ca\n')
  return join(dir, 'state')
}
const sh = (script, args, opts = {}) => execFileSync('sh', [join(DEPLOY, script), ...args], { encoding: 'utf8', ...opts }).toString()

test('install.sh --prefix：全部写入落在 prefix 下且幂等', () => {
  const dir = tmpRoot()
  const state = fakeCa(dir)
  const prefix = join(dir, 'prefix')
  const args = [
    '--platform',
    'linux',
    '--listen',
    '127.0.0.1',
    '--port',
    '36998',
    '--state-dir',
    state,
    '--repo',
    ROOT,
    '--node',
    process.execPath,
    '--prefix',
    prefix,
    '--no-check',
  ]
  const out = sh('install.sh', args)
  // 每个写动作的目标都必须位于 prefix 内——脚本对系统路径零接触的可证伪断言。
  for (const line of out.split('\n')) {
    const m = line.match(/^(install|mkdir|keygen): (\S+)/)
    if (m) assert.ok(m[2].startsWith(prefix), `write outside prefix: ${line}`)
  }
  const meshDir = join(prefix, 'etc/ssh/mesh-shell')
  assert.equal(readFileSync(join(meshDir, 'ca.pub'), 'utf8').trim().split(' ')[1], 'AAAAC3NzaC1lZDI1NTE5AAAAICaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
  assert.ok(existsSync(join(meshDir, 'trusted_cas')))
  assert.ok(existsSync(join(meshDir, 'principals')))
  if (keygenAvailable()) {
    assert.ok(existsSync(join(meshDir, 'ssh_host_ed25519_key')), 'dedicated host key generated')
    assert.ok(existsSync(join(meshDir, 'ssh_host_ed25519_key.pub')))
  }
  const cfg = readFileSync(join(prefix, 'etc/ssh/sshd_mesh_config'), 'utf8')
  assert.match(cfg, /Port 36998\n/)
  assert.match(cfg, /ListenAddress 127\.0\.0\.1\n/)
  assert.match(cfg, /ForceCommand \/[^\n]*usr\/local\/bin\/agent-mesh-gate/)
  assert.match(cfg, /AuthorizedKeysFile none/)
  assert.ok(!cfg.includes('@'), `unrendered placeholder in config: ${cfg}`)
  const gate = readFileSync(join(prefix, 'usr/local/bin/agent-mesh-gate'), 'utf8')
  assert.match(gate, /shell-gate --state-dir/)
  assert.ok(gate.includes(state))
  assert.ok(existsSync(join(prefix, 'etc/systemd/system/sshd-mesh.service')))
  // 幂等：第二次运行全部 unchanged，零 install/mkdir/keygen 写动作。
  const out2 = sh('install.sh', args)
  assert.ok(!/^install:|^mkdir:|^keygen:/m.test(out2), `second run rewrote files: ${out2}`)
  // --dry-run：全新 prefix 上不产生任何文件。
  const dryPrefix = join(dir, 'dry')
  sh('install.sh', [...args.filter((a, i) => args[i - 1] !== '--prefix' && a !== prefix), '--prefix', dryPrefix, '--dry-run'])
  assert.ok(!existsSync(dryPrefix), 'dry-run must not create the prefix tree')
})

test('uninstall.sh --prefix：删掉服务和配置，授权默认保留，--purge 才清掉', () => {
  const dir = tmpRoot()
  const prefix = join(dir, 'prefix')
  const install = ['--listen', '127.0.0.1', '--port', '36998', '--state-dir', fakeCa(dir), '--repo', ROOT, '--node', process.execPath, '--no-check']
  sh('install.sh', ['--platform', 'linux', '--prefix', prefix, ...install])
  const at = (path) => existsSync(join(prefix, path))
  const uninstall = (...args) => sh('uninstall.sh', ['--platform', 'linux', '--prefix', prefix, ...args])
  uninstall('--dry-run')
  assert.ok(at('etc/ssh/sshd_mesh_config') && at('etc/systemd/system/sshd-mesh.service'))
  uninstall()
  assert.ok(!at('etc/ssh/sshd_mesh_config') && !at('etc/systemd/system/sshd-mesh.service'))
  assert.ok(at('etc/ssh/mesh-shell/trusted_cas') && at('usr/local/bin/agent-mesh-gate'))
  // 重复执行不报错。
  assert.match(uninstall(), /unchanged/)
  uninstall('--purge')
  assert.ok(!at('etc/ssh/mesh-shell') && !at('usr/local/bin/agent-mesh-gate'))
})
