// provenance: synthetic — 飞书直发端口、装配、notice.post 渠道与 CLI --channel（不连真实飞书）。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from '../apps/cli/lib/args.js'
import { deliver } from '../packages/collab/notify/lib/deliver.js'
import { FEISHU_DIRECT, feishuSender } from './helpers/feishu-sender.mjs'
import { cliMain, hostFixture, node, operator } from './helpers.mjs'

test('外投：每个渠道只发一次，三种结果原样映射，抛错记 unknown，原因脱敏并截断到 1000 字', async () => {
  const message = { text: '**一切正常**', format: 'markdown' }
  const received = []
  const send = async (message) => {
    received.push(message)
    return { status: 'sent' }
  }
  const senders = new Map([['feishu', send]])
  assert.deepEqual(await deliver(senders, ['feishu', 'inbox'], message), { complete: true, channels: { feishu: 'sent', inbox: 'delivered' } })
  assert.deepEqual(received, [{ text: '**一切正常**', format: 'markdown' }])
  // 只进收件箱时不外投。
  assert.deepEqual(await deliver(senders, ['inbox'], message), { complete: true, channels: { inbox: 'delivered' } })
  assert.equal(received.length, 1)

  const reason = `Bearer secretTokenValue1234567890 ${'错'.repeat(1200)}`
  const cases = [
    ['failed', async () => ({ status: 'failed', error: reason })],
    ['unknown', async () => ({ status: 'unknown', error: reason })],
    [
      'unknown',
      async () => {
        throw new Error(reason)
      },
    ],
  ]
  for (const [status, reply] of cases) {
    const outcome = await deliver(new Map([['feishu', reply]]), ['feishu'], message)
    assert.deepEqual([outcome.complete, outcome.channels], [false, { feishu: status }])
    assert.equal([...outcome.error].length, 1000)
    assert.match(outcome.error, /^\[REDACTED\] 错/)
  }

  // 几个渠道互不影响：没配置的和失败的各记各的，其余照发。
  const mixed = await deliver(new Map([...senders, ['pager', cases[0][1]]]), ['feishu', 'pager', 'absent', 'inbox'], message)
  assert.deepEqual([mixed.complete, mixed.channels], [false, { feishu: 'sent', pager: 'failed', absent: 'failed', inbox: 'delivered' }])
  const absent = await deliver(new Map(), ['absent'], message)
  assert.deepEqual(absent, { complete: false, channels: { absent: 'failed' }, error: '本节点没有配置通知渠道 absent' })
})

async function directFixture(t, { feishu = FEISHU_DIRECT, reply } = {}) {
  const sender = feishuSender(reply)
  const { host } = await hostFixture(t, {
    env: { TEST_TOKEN: 'fixture-secret-value' },
    config: { automation: { enabled: true, tickMs: 300000, feishu, notify: {} } },
    extra: sender.extra,
  })
  return { host, ...sender }
}

test('装配与 notice.post 渠道：feishu 外投回写状态、只 feishu 时 inbox=not_requested、幂等不重发、冲突报错', async (t) => {
  const { host, opened, sent } = await directFixture(t)

  // 渠道包看到的 appSecret 是配置引用（非明文），且拿到节点环境变量。
  const [{ env, config }] = opened
  assert.equal(opened.length, 1)
  assert.deepEqual(config, FEISHU_DIRECT)
  assert.equal(env.TEST_TOKEN, 'fixture-secret-value')

  // 1. 缺省 channels=['inbox']：不调飞书端口。
  const inboxOnly = await host.command(operator, 'notice.post', {
    source: '巡检',
    title: '仅收件箱',
    text: '不外投',
    deliveryId: 'post:inbox-1',
  })
  assert.deepEqual(inboxOnly.channels, { inbox: 'delivered' })
  assert.equal(inboxOnly.created, true)
  assert.equal(sent.length, 0)

  // 2. channels=['feishu']：外投飞书并写回状态，inbox 记 not_requested。
  const feishuOnly = await host.command(operator, 'notice.post', {
    source: '报警',
    title: '仅飞书',
    text: '直发正文',
    format: 'markdown',
    deliveryId: 'post:feishu-1',
    channels: ['feishu'],
  })
  assert.equal(feishuOnly.created, true)
  assert.deepEqual(feishuOnly.channels, { inbox: 'not_requested', feishu: 'sent' })
  assert.deepEqual(sent, [{ title: '仅飞书', text: '直发正文', format: 'markdown', from: '报警' }])
  const storedFeishuOnly = await host.command(operator, 'notice.read', { id: feishuOnly.id })
  assert.deepEqual(storedFeishuOnly.channels, { inbox: 'not_requested', feishu: 'sent' })

  // 3. 重复投递（同 deliveryId 同内容）：返回已有通知与当前渠道状态，不重发。
  const replay = await host.command(operator, 'notice.post', {
    source: '报警',
    title: '仅飞书',
    text: '直发正文',
    format: 'markdown',
    deliveryId: 'post:feishu-1',
    channels: ['feishu'],
  })
  assert.deepEqual(replay, { id: feishuOnly.id, deliveryId: 'post:feishu-1', created: false, channels: { inbox: 'not_requested', feishu: 'sent' } })
  assert.equal(sent.length, 1)

  // 4. 内容不同报 delivery-id conflict，不重发。
  await assert.rejects(
    host.command(operator, 'notice.post', {
      source: '报警',
      title: '仅飞书',
      text: '改动后的正文',
      deliveryId: 'post:feishu-1',
      channels: ['feishu'],
    }),
    (e) => e.code === -32602 && e.message === 'delivery-id conflict',
  )
  assert.equal(sent.length, 1)

  // 5. channels=['feishu','inbox','feishu'] 去重并同时写入收件箱与外投飞书。
  const both = await host.command(operator, 'notice.post', {
    source: '日报',
    title: '双渠道',
    text: '两路正文',
    deliveryId: 'post:both-1',
    channels: ['feishu', 'inbox', 'feishu'],
  })
  assert.equal(both.created, true)
  assert.deepEqual(both.channels, { inbox: 'delivered', feishu: 'sent' })
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1], { title: '双渠道', text: '两路正文', format: 'plain', from: '日报' })

  // 6. 非法 channels 参数拒绝。
  for (const badChannels of [[], ['wechat'], ['feishu', 'wechat'], 'feishu', [123]]) {
    await assert.rejects(host.command(operator, 'notice.post', { source: 's', title: 't', text: 'x', channels: badChannels }), (e) => e.code === -32602)
  }

  // 7. notify.send 走同一个直发端口。
  const notified = await host.command({ id: 'host', agentId: 'one', deliveryMode: 'manual-inbox' }, 'notify.send', {
    title: '宿主提醒',
    text: '已完成',
    dedupeKey: 'direct-1',
  })
  assert.deepEqual(notified.channels, { feishu: 'sent', inbox: 'delivered' })
  assert.equal(sent.length, 3)
  assert.deepEqual(sent[2], { title: '宿主提醒', text: '已完成', format: 'markdown', from: 'test 上的 one' })
})

test('notice.post 紧急直发失败写回通知', async (t) => {
  const { host, sent } = await directFixture(t, { reply: async () => ({ status: 'failed', error: '权限不足' }) })
  const urgentFailed = await host.command(operator, 'notice.post', {
    source: '告警',
    title: '紧急失败',
    text: '立刻处理',
    urgency: 'urgent',
    deliveryId: 'direct:urgent',
    channels: ['feishu'],
  })
  // 紧急的只点了群也进收件箱，才有人来提级。
  assert.deepEqual(urgentFailed.channels, { inbox: 'delivered', feishu: 'failed' })
  assert.equal(sent.length, 1)
  assert.deepEqual((await host.command(operator, 'notice.read', { id: urgentFailed.id })).channels, { inbox: 'delivered', feishu: 'failed' })
})

test('CLI：notice post --channel 解析、--help 文本与端到端调用（inbox / feishu / all / 非法值，进程内 main）', async (t) => {
  for (const ch of ['inbox', 'feishu', 'all']) {
    const parsed = parse(['notice', 'post', '--source', 's', '--title', 't', '--text', 'body', '--channel', ch, '--admin-file', '/tmp/op.json'])
    assert.equal(parsed.flags.channel, ch)
  }

  assert.match((await cliMain(['notice', 'post', '--help'])).stdout, /--channel inbox\|all\|ID/)

  // 端到端起完整节点（换上假的直发，不连真实飞书）。
  const { sent, extra } = feishuSender()
  const mesh = await node(t, { config: { automation: { enabled: true, tickMs: 300000, feishu: FEISHU_DIRECT } }, extra })

  const runCli = (...extra) =>
    cliMain([
      'notice',
      'post',
      '--source',
      'cron',
      '--title',
      '标题',
      '--text',
      '正文',
      '--admin-file',
      join(mesh.config.stateDir, 'operator.json'),
      '--socket',
      mesh.socket,
      ...extra,
    ])

  const resInbox = JSON.parse((await runCli('--channel', 'inbox', '--delivery-id', 'cli:inbox')).stdout)
  assert.deepEqual(resInbox.channels, { inbox: 'delivered' })
  assert.equal(sent.length, 0)

  const resFeishu = JSON.parse((await runCli('--channel', 'feishu', '--markdown', '--delivery-id', 'cli:feishu')).stdout)
  assert.deepEqual(resFeishu.channels, { inbox: 'not_requested', feishu: 'sent' })
  assert.deepEqual(sent, [{ title: '标题', text: '正文', format: 'markdown', from: 'cron' }])

  const resAll = JSON.parse((await runCli('--channel', 'all', '--delivery-id', 'cli:all')).stdout)
  assert.deepEqual(resAll.channels, { inbox: 'delivered', feishu: 'sent' })
  assert.equal(sent.length, 2)

  await assert.rejects(runCli('--channel', 'wechat'), /Notice channel is not configured on this node: wechat/)
})

test('notice.post 请求飞书但未配置直发时拒绝，不写通知', async (t) => {
  const { host, opened } = await directFixture(t, { feishu: {} })
  assert.equal(opened.length, 0)
  for (const channels of [['feishu'], ['inbox', 'feishu']])
    await assert.rejects(
      host.command(operator, 'notice.post', { source: 's', title: 't', text: 'x', deliveryId: `direct:${channels.length}`, channels }),
      /Notice channel is not configured on this node: feishu/,
    )
  assert.equal((await host.command(operator, 'notice.list', {})).items.length, 0)
  // 仅收件箱照常可用。
  const inbox = await host.command(operator, 'notice.post', { source: 's', title: 't', text: 'x' })
  assert.equal(inbox.channels.inbox, 'delivered')
})
