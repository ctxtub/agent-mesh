import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { configSections } from '@agent-mesh/base'
import { checkConfig } from '@agent-mesh/infra/config/check'
import { loadEnvFile, parseEnvText, readEnvFile } from '@agent-mesh/infra/env-file'
import { tmpRoot } from './helpers.mjs'

const CLI = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
// 合成密钥值：足够长以过 secret() 的 32 位下限，同时是唯一可识别的标记串，
// 用于断言「任何错误/报告/日志都不回显值」。
const MARK = 'SECRETVALUE-9f8e7d6c5b4a3210fedcba9876543210'
const s = (n) => `synthetic-${n}-${'x'.repeat(40)}`

// parseEnvText

test('parseEnvText accepts a well-formed file, comments, blanks and = inside values', () => {
  const { values, errors } = parseEnvText(
    ['# leading comment', '', 'MESH_A=alpha', 'MESH_B=pre=post=tail', 'MESH_C=', '   ', '# trailing comment', ''].join('\n'),
  )
  assert.deepEqual(errors, [])
  assert.equal(values.get('MESH_A'), 'alpha')
  assert.equal(values.get('MESH_B'), 'pre=post=tail')
  assert.equal(values.get('MESH_C'), '')
  assert.equal(values.size, 3)
})

test('parseEnvText reports every bad line with its number and never echoes the line', () => {
  const { values, errors } = parseEnvText(['lowercase=1', 'MESH_X', 'MESH_DUP=one', `MESH_DUP=${MARK}`, ' export BAD=x', 'MESH_CR=ok\r'].join('\n'))
  assert.deepEqual(errors, [
    'mesh.env line 1: invalid variable name',
    'mesh.env line 2: expected KEY=VALUE',
    'mesh.env line 4: duplicate MESH_DUP (first defined on line 3)',
    'mesh.env line 5: invalid variable name',
    'mesh.env line 6: carriage return is not allowed',
  ])
  const joined = errors.join('\n')
  assert.ok(!joined.includes(MARK) && !joined.includes('pre') && !joined.includes('=one'))
  assert.equal(values.get('MESH_DUP'), 'one')
})

// readEnvFile / loadEnvFile

test('readEnvFile reports mode 0644 without parsing content; loadEnvFile throws', () => {
  const dir = tmpRoot('mesh-test-env-')
  const path = join(dir, 'mesh.env')
  writeFileSync(path, `MESH_A=${MARK}\n`)
  chmodSync(path, 0o644)
  const r = readEnvFile(path)
  assert.equal(r.exists, true)
  assert.deepEqual(r.errors, ['mesh.env must have mode 0600 or stricter'])
  assert.equal(r.values.size, 0)
  assert.throws(
    () => loadEnvFile(path, {}),
    (e) => e.message.includes('mode 0600') && !e.message.includes(MARK),
  )
})

test('loadEnvFile skips a missing file and leaves env untouched', () => {
  const env = { OTHER: 'keep' }
  const r = loadEnvFile(join(tmpRoot('mesh-test-env-'), 'mesh.env'), env)
  assert.deepEqual(r, { loaded: false, keys: [] })
  assert.deepEqual(env, { OTHER: 'keep' })
})

test('loadEnvFile overwrites same-named variables and returns loaded keys', () => {
  const dir = tmpRoot('mesh-test-env-')
  const path = join(dir, 'mesh.env')
  writeFileSync(path, `MESH_A=${MARK}\nMESH_B=${s('b')}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  const env = { MESH_A: 'old-value', OTHER: 'keep' }
  const r = loadEnvFile(path, env)
  assert.equal(r.loaded, true)
  assert.deepEqual(r.keys, ['MESH_A', 'MESH_B'])
  assert.equal(env.MESH_A, MARK)
  assert.equal(env.MESH_B, s('b'))
  assert.equal(env.OTHER, 'keep')
})

test('loadEnvFile rejects malformed lines with line numbers and no values', () => {
  const dir = tmpRoot('mesh-test-env-')
  const path = join(dir, 'mesh.env')
  writeFileSync(path, `MESH_A=${MARK}\nNOT A LINE\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  assert.throws(
    () => loadEnvFile(path, {}),
    (e) => /line 2/.test(e.message) && !e.message.includes(MARK),
  )
})

// checkConfig

const plugins = (name) => (name === 'fake' ? { connectorRequired: true } : null)
const baseConfig = (dir) => ({
  schemaVersion: 'mesh.config/2',
  nodeId: 'node-a',
  alias: 'alpha',
  stateDir: join(dir, 'state'),
  agents: { one: { plugin: 'fake', connector: 'fake-conn' } },
  peers: { 'peer-b': { alias: 'beta', baseUrl: 'https://beta.invalid', secretEnv: 'MESH_TO_BETA', inboundSecretEnv: 'MESH_FROM_BETA' } },
  scheduler: { decision: { apiKey: 'env:MESH_DECISION_KEY' } },
  pushTargets: [],
})
const baseEnv = () => ({
  MESH_TO_BETA: s('out'),
  MESH_FROM_BETA: s('in'),
  MESH_DECISION_KEY: s('decision'),
})
function writePair(dir, config, env) {
  writeFileSync(join(dir, 'mesh.json'), JSON.stringify(config))
  const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`)
  const path = join(dir, 'mesh.env')
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}
const check = (dir, pluginEnv = []) => checkConfig(join(dir, 'mesh.json'), { plugins, pluginEnv, sections: configSections })

test('checkConfig reports ok for a fully compliant pair', () => {
  const dir = tmpRoot('mesh-test-check-')
  writePair(dir, baseConfig(dir), baseEnv())
  const report = check(dir)
  assert.equal(report.ok, true)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.warnings, [join(dir, 'one-host.json') + ': credential is missing', join(dir, 'state', 'operator.json') + ': credential is missing'])
})

test('checkConfig reports missing and empty variables by name only', () => {
  const dir = tmpRoot('mesh-test-check-')
  const env = baseEnv()
  delete env.MESH_TO_BETA
  env.MESH_FROM_BETA = ''
  writePair(dir, baseConfig(dir), env)
  const report = check(dir)
  assert.equal(report.ok, false)
  assert.ok(report.errors.includes('peers.peer-b.secretEnv: MESH_TO_BETA is missing from mesh.env'))
  assert.ok(report.errors.includes('peers.peer-b.inboundSecretEnv: MESH_FROM_BETA is empty in mesh.env'))
  // 缺失引用补了占位，secret() 不再重复报「Missing or short secret」。
  assert.ok(!report.errors.some((e) => /Missing or short secret: MESH_TO_BETA/.test(e)))
  assert.ok(!JSON.stringify(report).includes(s('conn')))
})

test('checkConfig enforces the peer/decision naming conventions and warns about obsolete connector variables', () => {
  const dir = tmpRoot('mesh-test-check-')
  const config = baseConfig(dir)
  config.peers['peer-b'].secretEnv = 'MESH_OUTBOUND_BETA'
  config.peers['peer-b'].inboundSecretEnv = 'MESH_INBOUND_BETA'
  config.scheduler.decision.apiKey = 'env:MY_KEY'
  const env = { ...baseEnv(), MESH_ONE_CONNECTOR: s('conn'), MESH_OUTBOUND_BETA: s('o'), MESH_INBOUND_BETA: s('i'), MY_KEY: s('m') }
  delete env.MESH_TO_BETA
  delete env.MESH_FROM_BETA
  delete env.MESH_DECISION_KEY
  writePair(dir, config, env)
  const report = check(dir)
  assert.equal(report.ok, false)
  assert.ok(report.warnings.some((warning) => warning.includes('MESH_ONE_CONNECTOR') && warning.includes('not referenced')))
  assert.ok(report.errors.includes('peers.peer-b.secretEnv is MESH_OUTBOUND_BETA; expected MESH_TO_BETA'))
  assert.ok(report.errors.includes('peers.peer-b.inboundSecretEnv is MESH_INBOUND_BETA; expected MESH_FROM_BETA'))
  assert.ok(report.errors.includes('scheduler.decision.apiKey is MY_KEY; expected MESH_DECISION_KEY'))
})

test('checkConfig rejects a decision apiKey that is not an env: reference', () => {
  const dir = tmpRoot('mesh-test-check-')
  const config = baseConfig(dir)
  config.scheduler.decision.apiKey = 'literal-key-in-file'
  writePair(dir, config, baseEnv())
  const report = check(dir)
  assert.equal(report.ok, false)
  assert.ok(report.errors.includes('scheduler.decision.apiKey must be "env:MESH_DECISION_KEY"'))
})

test('checkConfig warns about unreferenced keys but keeps ok true; plugin env exempt', () => {
  const dir = tmpRoot('mesh-test-check-')
  const config = baseConfig(dir)
  const env = { ...baseEnv(), LEFTOVER_KEY: s('left'), PLUGIN_EXTRA_KEY: s('extra') }
  writePair(dir, config, env)
  const report = check(dir, [{ name: 'PLUGIN_EXTRA_KEY', description: 'synthetic plugin key' }])
  assert.equal(report.ok, true)
  assert.deepEqual(
    report.warnings.filter((warning) => warning.startsWith('mesh.env:')),
    ['mesh.env: LEFTOVER_KEY is not referenced by the configuration or any plugin manifest'],
  )
})

test('checkConfig treats same-file envfile references as referenced, but ignores envfile references to other files', () => {
  const dir = tmpRoot('mesh-test-check-')
  const otherDir = tmpRoot('mesh-test-check-other-')
  const otherEnvPath = join(otherDir, 'mesh.env')
  const siblingEnvPath = join(dir, 'other.env')
  writeFileSync(otherEnvPath, 'OTHER_DIR_KEY=synthetic-other-dir\n', { mode: 0o600 })
  writeFileSync(siblingEnvPath, 'SIBLING_FILE_KEY=synthetic-sibling\n', { mode: 0o600 })

  const config = baseConfig(dir)
  // 同目录 mesh.env（直接路径与带 .. 的等价路径）应算作已引用；
  // 指向其他目录同名 mesh.env 或同目录其他 .env 文件的引用不能让本 mesh.env 同名键豁免。
  const brainModel = { provider: 'p', api: 'openai-completions', baseUrl: 'https://model.invalid/v1', id: 'm1' }
  config.automation = {
    enabled: false,
    feishu: { appId: 'app', chatId: 'chat', appSecret: `envfile:${join(dir, 'nested', '..', 'mesh.env')}#NORM_MESH_KEY` },
    assistant: {
      brain: { model: { ...brainModel, apiKey: `envfile:${join(dir, 'mesh.env')}#SAME_MESH_KEY` } },
      voice: { enabled: false, apiKeys: [`envfile:${otherEnvPath}#OTHER_DIR_KEY`] },
      channels: { feishu: { appSecret: `envfile:${siblingEnvPath}#SIBLING_FILE_KEY` } },
    },
  }
  const env = {
    ...baseEnv(),
    SAME_MESH_KEY: s('same'),
    NORM_MESH_KEY: s('norm'),
    OTHER_DIR_KEY: s('other-dir'),
    SIBLING_FILE_KEY: s('sibling'),
  }
  writePair(dir, config, env)

  const report = check(dir)
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  const envWarnings = report.warnings.filter((warning) => warning.startsWith('mesh.env:'))
  assert.deepEqual(envWarnings, [
    'mesh.env: OTHER_DIR_KEY is not referenced by the configuration or any plugin manifest',
    'mesh.env: SIBLING_FILE_KEY is not referenced by the configuration or any plugin manifest',
  ])
})

test('checkConfig surfaces mesh.env format and mode errors', () => {
  const dir = tmpRoot('mesh-test-check-')
  writePair(dir, baseConfig(dir), baseEnv())
  const path = join(dir, 'mesh.env')
  writeFileSync(path, 'BROKEN LINE\n', { mode: 0o600 })
  chmodSync(path, 0o600)
  const report = check(dir)
  assert.equal(report.ok, false)
  assert.ok(report.errors.includes('mesh.env line 1: expected KEY=VALUE'))
  chmodSync(path, 0o640)
  const modeReport = check(dir)
  assert.equal(modeReport.ok, false)
  assert.ok(modeReport.errors.includes('mesh.env must have mode 0600 or stricter'))
})

test('checkConfig reports unreadable and invalid mesh.json', () => {
  const dir = tmpRoot('mesh-test-check-')
  const missing = check(dir)
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.errors, ['mesh.json cannot be read'])
  writeFileSync(join(dir, 'mesh.json'), '{')
  const invalid = check(dir)
  assert.equal(invalid.ok, false)
  assert.deepEqual(invalid.errors, ['mesh.json is not valid JSON'])
})

test('checkConfig report never contains secret values', () => {
  const dir = tmpRoot('mesh-test-check-')
  const env = { ...baseEnv(), MESH_TO_BETA: MARK }
  delete env.MESH_FROM_BETA
  writePair(dir, baseConfig(dir), env)
  const report = check(dir)
  assert.ok(!JSON.stringify(report).includes(MARK))
})

// CLI：真实 bin 入口（生产注册表）

const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
const callerConfig = (dir) => ({
  schemaVersion: 'mesh.config/2',
  nodeId: 'node-cli',
  alias: 'cli-node',
  stateDir: join(dir, 'state'),
  agents: { caller: { plugin: 'caller', connector: 'caller-conn' } },
  peers: { 'peer-b': { alias: 'beta', inboundSecretEnv: 'MESH_FROM_BETA' } },
  pushTargets: [],
})

test('agent-mesh config check exits 0 on a compliant pair and 1 with names but no values', () => {
  const dir = tmpRoot('mesh-test-cli-')
  writeFileSync(join(dir, 'mesh.json'), JSON.stringify(callerConfig(dir)))
  const envPath = join(dir, 'mesh.env')
  writeFileSync(envPath, `MESH_CALLER_CONNECTOR=${MARK}\nMESH_FROM_BETA=${s('peer')}\n`, { mode: 0o600 })
  chmodSync(envPath, 0o600)
  const ok = cli(['config', 'check', '--config', join(dir, 'mesh.json')])
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).ok, true)

  writeFileSync(envPath, `MESH_CALLER_CONNECTOR=${MARK}\n`, { mode: 0o600 })
  chmodSync(envPath, 0o600)
  const missing = cli(['config', 'check', '--config', join(dir, 'mesh.json')])
  assert.equal(missing.status, 1)
  const report = JSON.parse(missing.stdout)
  assert.equal(report.ok, false)
  assert.ok(report.errors.some((e) => e.includes('MESH_FROM_BETA')))
  assert.ok(!missing.stdout.includes(MARK) && !missing.stderr.includes(MARK))
})

test('agent-mesh start and web load mesh.env before anything else', () => {
  const dir = tmpRoot('mesh-test-cli-')
  // mesh.json 故意非法：万一 env 没被先加载，也会在 JSON 解析处失败而不会起守护。
  writeFileSync(join(dir, 'mesh.json'), '{')
  const envPath = join(dir, 'mesh.env')
  writeFileSync(envPath, `MESH_A=${MARK}\n`)
  chmodSync(envPath, 0o644)
  for (const cmd of ['start', 'web']) {
    const r = cli([cmd, '--config', join(dir, 'mesh.json')])
    assert.equal(r.status, 1, `${cmd} should fail`)
    assert.match(r.stderr, /mesh\.env must have mode 0600/)
    assert.ok(!r.stderr.includes(MARK))
  }
  writeFileSync(envPath, `MESH_A=${MARK}\nNOT A LINE\n`, { mode: 0o600 })
  chmodSync(envPath, 0o600)
  for (const cmd of ['start', 'web']) {
    const r = cli([cmd, '--config', join(dir, 'mesh.json')])
    assert.equal(r.status, 1, `${cmd} should fail`)
    assert.match(r.stderr, /line 2/)
    assert.ok(!r.stderr.includes(MARK))
  }
})
