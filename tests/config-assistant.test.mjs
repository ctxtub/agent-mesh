// 助理与飞书直发的配置校验：渠道、语音、直发，以及不认识的键。
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkConfigFile } from '../apps/cli/lib/daemon.js'
import { validateAutomation } from './config.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

// 渠道
{
  // provenance: synthetic — 隔离配置与环境变量。

  const feishu = { ownerOpenIds: ['owner'], enabled: true, appId: 'app', appSecret: 'env:APP_SECRET' }
  const wechat = { enabled: true, baseUrl: 'https://example.invalid', accountId: 'a', ownerUserId: 'owner', token: 'envfile:/tmp/example.env#TOKEN' }
  const config = (channels) => validateAutomation({ enabled: true, assistant: { channels } }, { role: 'primary' }).assistant.channels

  test('渠道配置校验本人、密钥引用、必填字段和未知键', () => {
    assert.equal(config(undefined), undefined)
    assert.deepEqual(config({ feishu, wechat }), { feishu, wechat })
    assert.throws(() => config({ feishu: { ...feishu, ownerOpenIds: undefined } }), /ownerOpenIds/)
    assert.equal(config({ feishu: { enabled: false } }).feishu.enabled, false)
    for (const input of [
      null,
      [],
      { extra: {} },
      { feishu: null },
      { feishu: { ...feishu, extra: 1 } },
      { feishu: { ...feishu, ownerOpenIds: [' '] } },
      { wechat: { ...wechat, baseUrl: 'invalid' } },
      { wechat: { ...wechat, enabled: 1 } },
      { wechat: { ...wechat, ownerUserId: '' } },
      { wechat: { ...wechat, extra: 1 } },
    ])
      assert.throws(() => config(input))
    for (const enabled of [true, false]) {
      for (const channels of [{ feishu: { ...feishu, enabled, appSecret: 'secret-marker' } }, { wechat: { ...wechat, enabled, token: 'secret-marker' } }])
        assert.throws(
          () => config(channels),
          (e) => /appSecret|token/.test(e.message) && !e.message.includes('secret-marker'),
        )
    }
  })

  test('config check 复用渠道校验，不回显明文，识别 mesh.env 引用', () => {
    const stateDir = tmpRoot()
    const path = join(stateDir, 'mesh.json')
    function check(channels) {
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 'mesh.config/2',
          nodeId: 'fixture',
          alias: 'test',
          stateDir,
          listen: { host: '127.0.0.1', port: 0 },
          agents: { one: { plugin: 'caller', connector: 'one' } },
          automation: {
            enabled: true,
            assistant: { enabled: true, brain: fakeBrainConfig({ model: { apiKey: 'envfile:/tmp/example.env#GATEWAY_API_KEY' } }), channels },
          },
        }),
      )
      return checkConfigFile(path)
    }
    writeFileSync(join(stateDir, 'mesh.env'), 'APP_SECRET=synthetic-value\n', { mode: 0o600 })
    const report = check({ feishu, wechat })
    assert.deepEqual(report.errors, [])
    assert.doesNotMatch(JSON.stringify(report), /APP_SECRET|synthetic-value/)
    for (const channels of [{ feishu: { ...feishu, appSecret: 'secret-marker' } }, { wechat: { ...wechat, token: 'secret-marker' } }]) {
      const invalid = check(channels)
      assert.equal(invalid.ok, false)
      assert.doesNotMatch(JSON.stringify(invalid), /secret-marker/)
    }
  })
}

// 语音
{
  // provenance: synthetic — 临时配置和假密钥。

  const parse = (voice) =>
    validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), voice } }, { role: 'primary' }).assistant.voice
  const ref = { enabled: true, apiKeys: ['env:TEST_LIVE', 'env:TEST_LIVE_2'] }
  test('语音配置只接受密钥引用，重复的只留一个，拒绝代理、未知字段和越界值', () => {
    assert.deepEqual(parse(ref), { ...ref, voice: 'Aoede', model: 'gemini-live-1', bargeIn: 'auto', silenceMs: 1200, maxCallMs: 1800000 })
    assert.equal(parse({ enabled: false }).enabled, false)
    assert.deepEqual(parse({ ...ref, apiKeys: [...ref.apiKeys, ...ref.apiKeys] }).apiKeys, ref.apiKeys)
    assert.equal(parse({ ...ref, apiKeys: ['envfile:/tmp/fixture.env#LIVE'], bargeIn: 'off', voice: 'Puck' }).voice, 'Puck')
    for (const patch of [
      { apiKeys: ['env:TEST_LIVE', 'plain'] },
      { apiKeys: ['plain'], enabled: false },
      { apiKeys: ['envfile:relative#X'] },
      { apiKeys: 'env:TEST_LIVE' },
      { apiKeys: [''] },
      { apiKeys: [] },
      { enabled: 0 },
      { model: '  ' },
      { voice: 'puck' },
      { bargeIn: true },
      { proxy: '' },
      { silenceMs: 399 },
      { silenceMs: 5001 },
      { maxCallMs: 0 },
      { other: true },
    ])
      assert.throws(
        () => parse({ ...ref, ...patch }),
        (e) => e.code === -32602 && !e.message.includes('plain'),
      )
  })
  test('config check 校验语音引用和 mesh.env，拒绝明文且不回显', () => {
    const stateDir = tmpRoot(),
      file = join(stateDir, 'mesh.json')
    function check(voice) {
      writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 'mesh.config/2',
          nodeId: 'fixture',
          alias: 'test',
          stateDir,
          listen: { host: '127.0.0.1', port: 0 },
          agents: { one: { plugin: 'caller', connector: 'one' } },
          automation: { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), voice } },
        }),
      )
      return checkConfigFile(file)
    }
    assert.equal(check(ref).ok, false)
    // 大脑密钥引用 TEST_TOKEN，一并写进 mesh.env。
    const env = 'TEST_LIVE=synthetic-marker\nTEST_TOKEN=synthetic-brain\n'
    writeFileSync(join(stateDir, 'mesh.env'), env, { mode: 0o600 })
    assert.deepEqual(check(ref).errors, ['automation.assistant.voice.apiKeys.1: TEST_LIVE_2 is missing from mesh.env'])
    writeFileSync(join(stateDir, 'mesh.env'), `${env}TEST_LIVE_2=synthetic-marker-2\n`, { mode: 0o600 })
    assert.deepEqual(check(ref).errors, [])
    for (const patch of [{ apiKeys: ['synthetic-marker'] }, { apiKey: 'synthetic-marker' }, { proxy: 'synthetic-marker' }]) {
      const report = check({ ...ref, ...patch })
      assert.equal(report.ok, false)
      assert.doesNotMatch(JSON.stringify(report), /synthetic-marker/)
    }
  })
}

// 飞书直发
{
  // provenance: synthetic — 隔离配置与临时 mesh.env，校验 automation.feishu 直发配置与 config check。

  const primary = { role: 'primary', primary: null }
  const direct = { appId: 'cli_fixture', appSecret: 'env:FEISHU_DIRECT_SECRET', chatId: 'oc_fixture' }

  test('automation.feishu 直发配置：三项齐全通过、缺项报错、明文 appSecret 拒绝且不回显、未知键拒绝', () => {
    assert.deepEqual(validateAutomation({ feishu: {} }, primary).feishu, {})
    assert.deepEqual(validateAutomation({ feishu: direct }, primary).feishu, direct)
    const fromFile = { ...direct, appSecret: 'envfile:/tmp/channels.env#FEISHU_APP_SECRET' }
    assert.deepEqual(validateAutomation({ feishu: fromFile }, primary).feishu, fromFile)

    // 三项缺一或多项报错。
    for (const partial of [
      { appId: 'cli_1' },
      { appSecret: 'env:FEISHU_DIRECT_SECRET' },
      { chatId: 'oc_1' },
      { appId: 'cli_1', appSecret: 'env:FEISHU_DIRECT_SECRET' },
      { appId: 'cli_1', chatId: 'oc_1' },
      { appSecret: 'env:FEISHU_DIRECT_SECRET', chatId: 'oc_1' },
    ]) {
      assert.throws(() => validateAutomation({ feishu: partial }, primary), /appId, appSecret and chatId must be configured together/)
    }

    // 明文 appSecret 或非法引用拒绝且错误不回显密钥值。
    for (const badSecret of ['plaintext-secret-marker', 'envfile:relative.env#SECRET', 'env:123BAD', '']) {
      assert.throws(
        () => validateAutomation({ feishu: { ...direct, appSecret: badSecret } }, primary),
        (e) => e.code === -32602 && /appSecret/.test(e.message) && (!badSecret || !e.message.includes(badSecret)),
      )
    }
    assert.throws(
      () => validateAutomation({ feishu: { appSecret: 'solo-plaintext-marker' } }, primary),
      (e) => e.code === -32602 && /appSecret/.test(e.message) && !e.message.includes('solo-plaintext-marker'),
    )

    // 空 appId/chatId 与未知键拒绝。
    for (const bad of [
      { ...direct, appId: '' },
      { ...direct, appId: '   ' },
      { ...direct, chatId: '' },
      { ...direct, chatId: '   ' },
      { ...direct, extra: 1 },
    ]) {
      assert.throws(
        () => validateAutomation({ feishu: bad }, primary),
        (e) => e.code === -32602,
      )
    }
  })

  test('config check 校验 automation.feishu.appSecret 的 mesh.env 引用与明文拒绝（不回显值）', () => {
    const stateDir = tmpRoot()
    const path = join(stateDir, 'mesh.json')
    function check(feishu) {
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 'mesh.config/2',
          nodeId: 'fixture',
          alias: 'test',
          stateDir,
          listen: { host: '127.0.0.1', port: 0 },
          agents: { one: { plugin: 'caller', connector: 'one' } },
          automation: { enabled: true, feishu },
        }),
      )
      return checkConfigFile(path)
    }

    writeFileSync(join(stateDir, 'mesh.env'), 'FEISHU_DIRECT_SECRET=synthetic-direct-value\n', { mode: 0o600 })
    const okReport = check(direct)
    assert.deepEqual(okReport.errors, [])
    assert.deepEqual(
      okReport.warnings.filter((w) => w.includes('FEISHU_DIRECT_SECRET')),
      [],
    )
    assert.doesNotMatch(JSON.stringify(okReport), /synthetic-direct-value/)

    // 缺失变量报错且不泄露。
    const missingReport = check({ ...direct, appSecret: 'env:MISSING_FEISHU_KEY' })
    assert.equal(missingReport.ok, false)
    assert.ok(missingReport.errors.some((e) => e.includes('automation.feishu.appSecret') && e.includes('MISSING_FEISHU_KEY')))

    // 明文密钥拒绝且不回显。
    const plainReport = check({ ...direct, appSecret: 'raw-secret-never-echo' })
    assert.equal(plainReport.ok, false)
    assert.doesNotMatch(JSON.stringify(plainReport), /raw-secret-never-echo/)

    // envfile 引用通过校验。
    const envfileReport = check({ ...direct, appSecret: 'envfile:/tmp/channels.env#FEISHU_APP_SECRET' })
    assert.deepEqual(envfileReport.errors, [])
  })
}

test('各层不认识的键都拒绝，只报键名不回显取值', () => {
  const automation = (extra) => ({ enabled: true, ...extra })
  const assistant = (extra) => automation({ assistant: { enabled: true, brain: fakeBrainConfig(), ...extra } })
  for (const [input, key] of [
    [automation({ extra: 'secret-marker' }), 'automation.extra'],
    [automation({ feishu: { extra: 'secret-marker' } }), 'automation.feishu.extra'],
    [assistant({ extra: { apiKey: 'secret-marker' } }), 'automation.assistant.extra'],
    [assistant({ brain: { ...fakeBrainConfig(), extra: 'secret-marker' } }), 'automation.assistant.brain.extra'],
  ])
    assert.throws(() => validateAutomation(input, { role: 'primary' }), { code: -32602, message: `${key} is not supported` })
})

test('助理模型默认能看图，写 images: false 关掉，只收布尔值', () => {
  const parse = (model) =>
    validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig({ model }) } }, { role: 'primary' }).assistant.brain.model.images
  assert.equal(parse({}), true)
  assert.equal(parse({ images: false }), false)
  assert.throws(() => parse({ images: 'no' }), /model\.images/)
})
