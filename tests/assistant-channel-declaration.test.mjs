// provenance: synthetic — 假渠道与隔离配置，不连接飞书、微信或真实宿主。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { channelDeclarations, configSections } from '@agent-mesh/base'
import { channelTable } from '@agent-mesh/contracts/assistant-channel'
import { channelSection } from '@agent-mesh/infra/config/channel-fields'
import { Store } from '@agent-mesh/store'
import { checkConfigFile } from '../apps/cli/lib/daemon.js'
import { sweepAssistantMedia } from '../packages/assistant/assistant/lib/io/files.js'
import { pushFirst } from '../packages/assistant/assistant/lib/push-route.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { assistantHost, CHANNELS as channels, ENV as env } from './helpers/assistant-host.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const feishu = { enabled: true, appId: 'app', appSecret: 'env:APP_SECRET', ownerOpenIds: ['owner', 'owner'] }
const wechat = { enabled: true, baseUrl: 'https://example.invalid', accountId: 'a', ownerUserId: 'owner', token: 'envfile:/tmp/example.env#TOKEN' }
const parse = (channels) => validateAutomation({ assistant: { channels } }, { role: 'primary' }).assistant.channels

test('渠道配置归一化结果逐项一致', () => {
  assert.equal(parse(undefined), undefined)
  assert.deepEqual(parse({}), {})
  // 输出顺序固定飞书在前，与输入顺序无关。
  const both = parse({ wechat, feishu })
  assert.deepEqual(Object.keys(both), ['feishu', 'wechat'])
  assert.deepEqual(both, { feishu: { ...feishu, ownerOpenIds: ['owner'] }, wechat })
  assert.equal(parse({ feishu: { ...feishu, ownerChatId: 'oc_owner' } }).feishu.ownerChatId, 'oc_owner')
  assert.deepEqual(parse({ feishu: {} }).feishu, { enabled: false, appId: '', appSecret: '', ownerOpenIds: [] })
  assert.deepEqual(parse({ wechat: {} }).wechat, { enabled: false, baseUrl: '', accountId: '', ownerUserId: '', token: '' })
})

test('非法渠道配置的错误文案', () => {
  const at = (id, field) => `Invalid automation.assistant.channels.${id}${field ? `.${field}` : ''}`
  const cases = [
    [null, 'Invalid automation.assistant.channels'],
    [[], 'Invalid automation.assistant.channels'],
    [{ extra: {} }, 'automation.assistant.channels.extra is not supported'],
    // 先查各渠道自己的段，再查有没有未知键。
    [{ feishu: null, extra: {} }, at('feishu')],
    [{ feishu: null }, at('feishu')],
    [{ wechat: [] }, at('wechat')],
    [{ wechat: null, feishu: null }, at('feishu')],
    [{ feishu: { ...feishu, enabled: 1, extra: 1 } }, at('feishu', 'enabled')],
    [{ wechat: { ...wechat, enabled: null } }, at('wechat', 'enabled')],
    [{ feishu: { ...feishu, extra: 1, ownerOpenIds: 1 } }, 'automation.assistant.channels.feishu.extra is not supported'],
    [{ wechat: { ...wechat, extra: 1, baseUrl: 1 } }, 'automation.assistant.channels.wechat.extra is not supported'],
    [{ feishu: { ...feishu, ownerOpenIds: [] } }, at('feishu', 'ownerOpenIds')],
    [{ feishu: { ...feishu, ownerOpenIds: 'owner' } }, at('feishu', 'ownerOpenIds')],
    [{ feishu: { ...feishu, ownerOpenIds: [' '] } }, at('feishu', 'ownerOpenIds')],
    [{ feishu: { enabled: false, ownerOpenIds: [1] } }, at('feishu', 'ownerOpenIds')],
    [{ feishu: { ...feishu, appId: undefined, appSecret: 'plain' } }, at('feishu', 'appId')],
    [{ feishu: { ...feishu, appId: ' ' } }, at('feishu', 'appId')],
    [{ feishu: { ...feishu, appSecret: undefined } }, at('feishu', 'appSecret')],
    [{ feishu: { ...feishu, appSecret: 'secret-marker' } }, at('feishu', 'appSecret')],
    [{ feishu: { enabled: false, appSecret: 'secret-marker' } }, at('feishu', 'appSecret')],
    [{ wechat: { ...wechat, baseUrl: undefined } }, at('wechat', 'baseUrl')],
    [{ wechat: { ...wechat, baseUrl: 'http://example.invalid' } }, at('wechat', 'baseUrl')],
    [{ wechat: { ...wechat, accountId: '' } }, at('wechat', 'accountId')],
    [{ wechat: { ...wechat, ownerUserId: 3 } }, at('wechat', 'ownerUserId')],
    [{ wechat: { ...wechat, token: 'secret-marker' } }, at('wechat', 'token')],
    [{ wechat: { enabled: false, token: 'secret-marker' } }, at('wechat', 'token')],
  ]
  for (const ownerChatId of ['', ' ', 'a b', 1, null]) cases.push([{ feishu: { ...feishu, ownerChatId } }, at('feishu', 'ownerChatId')])
  for (const [input, message] of cases) assert.throws(() => parse(input), { code: -32602, message }, JSON.stringify(input))
  assert.throws(
    () => parse({ wechat: { ...wechat, baseUrl: 'invalid' } }),
    (e) => !/secret/.test(e.message),
  )
})

test('config check 检查启用渠道的密钥引用，未知渠道指出键名', () => {
  const stateDir = tmpRoot()
  const path = join(stateDir, 'mesh.json')
  const check = (input) => {
    const config = {
      schemaVersion: 'mesh.config/2',
      nodeId: 'node-test',
      alias: 'test',
      stateDir,
      agents: { one: { plugin: 'caller', connector: 'one' } },
      automation: { enabled: true, assistant: { enabled: false, channels: input } },
    }
    writeFileSync(path, JSON.stringify(config))
    return checkConfigFile(path)
  }
  writeFileSync(join(stateDir, 'mesh.env'), '', { mode: 0o600 })
  const missing = check(channels)
  assert.deepEqual(missing.errors, [
    'automation.assistant.channels.feishu.appSecret: FS_SECRET is missing from mesh.env',
    'automation.assistant.channels.wechat.token: WX_KEY is missing from mesh.env',
  ])
  assert.deepEqual(check({ feishu: { enabled: false, appSecret: 'env:FS_SECRET' } }).errors, [])
  assert.deepEqual(check({ telegram: {} }).errors, ['automation.assistant.channels.telegram is not supported'])
})

const PRIVATE = /synthetic|wx-account|wx-owner|cli-id|ou-owner/
/** 只开渠道、不开助理的节点：收到的消息记成留言并回执。 */
const runtime = (t, options) => assistantHost(t, { assistant: { enabled: false, brain: undefined }, ...options })
const actions = (f) => f.events.map(([action, target]) => `${action} ${target.kind ?? target}`)

for (const kind of ['feishu', 'wechat'])
  for (const stage of ['create', 'start', 'close'])
    test(`${kind} ${stage} 抛错时另一渠道照常启停，诊断脱敏`, async (t) => {
      const other = kind === 'feishu' ? 'wechat' : 'feishu'
      const hook = (action, target) => {
        if (action === stage && target === kind) throw new Error(`${stage} ${env.WX_KEY} ${env.FS_SECRET} wx-owner ou-owner`)
      }
      const f = await runtime(t, { hook })
      await f.host.start()
      assert.ok(actions(f).includes(`start ${other}`))
      f.handlers[other].onMessage({ text: '你好', channel: { kind: other, ref: 'r' } })
      await f.host.close()
      assert.ok(actions(f).includes(`send ${other}`))
      assert.ok(actions(f).includes(`close ${other}`))
      const errors = f.store.all('assistant-logs').filter((row) => row.level === 'error')
      assert.ok(errors.length >= 1)
      assert.ok(errors.every((row) => row.text.startsWith(stage)))
      assert.doesNotMatch(JSON.stringify(f.store.all('assistant-logs')), PRIVATE)
      assert.deepEqual(f.host.secrets.list(), [])
    })

test('停用渠道不创建实例和状态目录，关闭后无密钥登记', async (t) => {
  const f = await runtime(t, { channels: { feishu: { enabled: false }, wechat: channels.wechat } })
  await f.host.start()
  assert.deepEqual(actions(f), ['create wechat', 'start wechat'])
  assert.deepEqual(f.host.secrets.list(), [env.WX_KEY])
  assert.equal(existsSync(join(f.stateDir, 'assistant', 'media', 'feishu')), false)
  await f.close()
  assert.deepEqual(actions(f), ['create wechat', 'start wechat', 'close wechat'])
  assert.deepEqual(f.host.secrets.list(), [])
})

test('声明表：标识重复、格式非法、保留名在装配时失败，结果不可变', () => {
  const spec = (id) => ({ id, name: id, secretField: 'token', parse: () => ({ enabled: false }) })
  assert.throws(() => channelTable([spec('a'), spec('a')]), /Duplicate assistant channel id: a/)
  for (const id of ['', 'A', '1a', '-a', 'a/b', '../a', 'a.b', 'a:b', 'a_b', 'a'.repeat(33), undefined])
    assert.throws(() => channelTable([spec(id)]), /Invalid assistant channel id/, String(id))
  for (const id of ['web', 'voice', 'inbox', 'direct']) assert.throws(() => channelTable([spec(id)]), /Reserved/)
  const table = channelTable([spec('loop-2')])
  assert.ok(Object.isFrozen(table) && Object.isFrozen(table[0]) && Object.isFrozen(channelDeclarations))
  assert.deepEqual(
    channelDeclarations.map((d) => [d.id, d.name, d.secretField, d.fileTool?.name]),
    [
      ['feishu', '飞书', 'appSecret', 'feishu_send_file'],
      ['wechat', '微信', 'token', 'wechat_send_file'],
    ],
  )
})

test('能力声明与插件实例实际提供的方法一致', async () => {
  const deps = { stateDir: tmpRoot(), mediaDir: tmpRoot(), now: () => 0, onMessage() {}, alert() {}, report() {}, log() {} }
  const samples = {
    feishu: { appId: 'a', appSecret: 'b', ownerOpenIds: ['o'] },
    wechat: { baseUrl: 'https://ilinkai.weixin.qq.com', accountId: 'a', ownerUserId: 'o', token: 't' },
  }
  for (const declaration of channelDeclarations) {
    const client = declaration.create(samples[declaration.id], deps)
    assert.equal(client.kind, declaration.id)
    assert.equal(Boolean(client.sendFile), Boolean(declaration.fileTool))
    await client.close()
  }
})

test('渠道键只由已登记的配置段决定：没登记的按未知键拒绝，登记新渠道后即可配置', () => {
  const run = (input, sections) => validateAutomation({ assistant: { channels: input } }, { role: 'primary' }, sections).assistant.channels
  const none = configSections.filter(({ key }) => !key.startsWith('automation.assistant.channels.'))
  assert.throws(() => run({ feishu }, none), { code: -32602, message: 'automation.assistant.channels.feishu is not supported' })
  const loop = { id: 'loop', name: '回环', secretField: 'key', parse: (raw, enabled) => ({ enabled, key: raw.key ?? '' }) }
  const extended = [...configSections, channelSection(loop)]
  assert.deepEqual(run({ loop: { key: 'env:K' } }, extended), { loop: { enabled: false, key: 'env:K' } })
  assert.throws(() => run({ other: {} }, extended), { message: 'automation.assistant.channels.other is not supported' })
})

test('主动回复先推哪里只看配置：不写就走个人对话，写了要有本人私聊', () => {
  const [, wechatDeclaration] = channelDeclarations
  const direct = { kind: 'feishu', ref: 'oc_owner' }
  assert.equal(pushFirst(channelDeclarations, undefined, direct), undefined)
  assert.equal(pushFirst([]), undefined)
  // 指定的渠道就是个人对话所在的渠道，不用先推一遍。
  assert.equal(pushFirst(channelDeclarations, 'feishu', direct), undefined)
  assert.equal(pushFirst(channelDeclarations, 'wechat', direct), wechatDeclaration)
  assert.throws(() => pushFirst([{ id: 'loop' }], 'loop', direct), /requires a channel with an owner chat: loop/)
  assert.throws(() => pushFirst(channelDeclarations, 'removed', direct), /requires a channel with an owner chat: removed/)
})

test('已移除渠道的历史媒体照样到期清理，链接目录不跟随', () => {
  const stateDir = tmpRoot()
  const media = join(stateDir, 'assistant', 'media')
  const outside = tmpRoot()
  for (const dir of [join(media, 'removed'), join(media, 'retired'), outside]) mkdirSync(join(dir, '2026-01-01'), { recursive: true })
  symlinkSync(outside, join(media, 'linked'))
  assert.equal(sweepAssistantMedia(stateDir, Date.parse('2026-12-18T00:00:00Z'), 100), 2)
  assert.deepEqual(readdirSync(join(media, 'removed')), [])
  assert.deepEqual(readdirSync(join(media, 'retired')), [])
  assert.ok(existsSync(join(outside, '2026-01-01')))
})

function bareAssistant(t, store, ports = {}) {
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant
  const assistant = new Assistant({
    ...recordPorts(store),
    config,
    stateDir: tmpRoot(),
    signal: new AbortController().signal,
    now: () => Date.parse('2026-12-18T03:00:00Z'),
    timers: { set: () => 0, clear: () => {} },
    brain: createScriptedBrain(async () => ({ content: '好的', toolCalls: [] })),
    declarations: channelDeclarations,
    report: () => {},
    ...ports,
  })
  t.after(async () => {
    await assistant.close()
    store.close()
  })
  return assistant
}

test('台账里的未注册渠道照常读取显示，入站拒绝', async (t) => {
  const store = new Store(':memory:')
  const turn = (id, channel) => ({ id, origin: 'user', input: '旧消息', reply: '旧回复', at: 1, quiet: false, channel })
  store.put('assistant-conversations', 'main', {
    updatedAt: 1,
    turns: [turn('a', { kind: 'feishu', ref: 'chat' }), turn('b', { kind: 'wechat', ref: 'owner' }), turn('c', { kind: 'removed', ref: 'x' })],
  })
  const assistant = bareAssistant(t, store)
  await assistant.ready
  const { turns } = assistant.view().conversation
  assert.deepEqual(
    turns.map((v) => [v.channel.kind, v.channelName]),
    [
      ['feishu', '飞书'],
      ['wechat', '微信'],
      ['removed', undefined],
    ],
  )
  assert.throws(() => assistant.fromChannel({ text: '新消息', channel: { kind: 'removed', ref: 'x' } }), { code: -32602, message: '无效的渠道' })
})

test('守护视图带渠道显示名，未注册标识不带', async (t) => {
  const statuses = [
    { kind: 'wechat', enabled: true, state: 'error' },
    { kind: 'removed', enabled: false, state: 'stopped' },
  ]
  const assistant = bareAssistant(t, new Store(':memory:'), { channels: { get: () => undefined, statuses: () => statuses } })
  await assistant.ready
  const settings = await assistant.view({ panel: 'settings' })
  assert.deepEqual(settings.channels, [{ kind: 'wechat', name: '微信', enabled: true, state: 'error' }, statuses[1]])
})
