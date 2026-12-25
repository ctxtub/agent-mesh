import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { decodeFrame } from '../../../packages/channel/channel-feishu/lib/frame.js'
import { createFeishuChannel } from '../../../packages/channel/channel-feishu/lib/inbound.js'
import {
  APP_ID,
  APP_SECRET,
  BOT_OPEN_ID,
  createFakeWebSocketClass,
  createMockFeishuServer,
  makeMessageEvent,
  mdOf,
  OWNER_OPEN_ID,
  STRANGER_OPEN_ID,
  TENANT_TOKEN,
  waitFor,
} from '../../helpers/feishu-server.mjs'

test('filters non-owner, unmentioned group, unsupported message types, and strips mentions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-test-feishu-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const srv = await createMockFeishuServer()
  t.after(() => srv.close())

  const { FakeWebSocket, instances } = createFakeWebSocketClass()
  const messages = []
  const reports = []
  const logs = []
  const alerts = []
  const fixedNow = Date.UTC(2026, 11, 19, 10, 0, 0)

  const channel = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
    {
      stateDir: join(dir, 'state'),
      mediaDir: join(dir, 'media'),
      origin: srv.origin,
      WebSocket: FakeWebSocket,
      now: () => fixedNow,
      onMessage: (m) => messages.push(m),
      alert: (a) => alerts.push(a),
      report: (r) => reports.push(r),
      log: (...entry) => logs.push(entry),
    },
  )
  t.after(() => channel.close())

  assert.equal(channel.status().state, 'stopped')
  channel.start()
  await waitFor(() => channel.status().state === 'connected')
  assert.equal(instances.length, 1)
  const ws = instances[0]

  // 1. Non-owner p2p -> ignored, report only metadata (no body, no full open_id)
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_stranger',
      openId: STRANGER_OPEN_ID,
      content: JSON.stringify({ text: '机密正文不应被记录' }),
    }),
    1n,
  )

  // 2. Owner in group without @bot -> ignored
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_group_nomention',
      chatId: 'oc_group_1',
      chatType: 'group',
      openId: OWNER_OPEN_ID,
      content: JSON.stringify({ text: '群里随口一说' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone_else' }, name: '别人' }],
    }),
    2n,
  )

  // 3. Owner p2p unsupported message type -> replies '暂不支持这种消息', no onMessage
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_sticker',
      messageType: 'sticker',
      content: JSON.stringify({ file_key: 'aud_1' }),
    }),
    3n,
  )

  // 4. Owner in group @bot -> accepted, @_user_1 stripped
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_group_ok',
      chatId: 'oc_group_1',
      chatType: 'group',
      openId: OWNER_OPEN_ID,
      content: JSON.stringify({ text: '@_user_1 帮我看一下任务进度' }),
      mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'MeshBot' }],
    }),
    4n,
  )

  // 5. Owner post message -> plain text paragraphs concatenated
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_post_ok',
      messageType: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '周报标题',
          content: [
            [
              { tag: 'text', text: '第一段：' },
              { tag: 'a', text: '链接文本', href: 'https://example.com' },
            ],
            [{ tag: 'text', text: '第二段内容' }],
          ],
        },
      }),
    }),
    5n,
  )

  await waitFor(() => ws.sent.length >= 6) // 1 ping + 5 acks
  const lastAck = decodeFrame(ws.sent.at(-1))
  assert.deepEqual(JSON.parse(Buffer.from(lastAck.payload).toString('utf8')), { code: 200 })
  assert.equal(messages.length, 2)
  assert.deepEqual(messages[0], {
    text: '帮我看一下任务进度',
    channel: { kind: 'feishu', ref: 'oc_group_1', messageId: 'om_group_ok' },
    sentAt: fixedNow,
  })
  assert.deepEqual(messages[1], {
    text: '周报标题\n第一段：链接文本\n第二段内容',
    channel: { kind: 'feishu', ref: 'oc_chat_1', messageId: 'om_post_ok' },
    sentAt: fixedNow,
  })

  // Unsupported message triggered reply endpoint
  const replyCall = srv.calls.find((c) => c.url === '/open-apis/im/v1/messages/om_sticker/reply')
  assert.ok(replyCall)
  assert.equal(replyCall.body.msg_type, 'post')
  assert.equal(mdOf(replyCall), '暂不支持这种消息')

  // Ignored logs contain metadata only, never body text or full openId
  assert.deepEqual(logs, [
    ['info', '忽略一条消息：不是本人发的（会话 p2p，类型 text）'],
    ['info', '忽略一条消息：群里没有 @ 机器人（会话 group，类型 text）'],
  ])
  const reportDump = JSON.stringify([reports, logs])
  assert.equal(reportDump.includes('机密正文'), false)
  assert.equal(reportDump.includes('群里随口一说'), false)
  assert.equal(reportDump.includes(STRANGER_OPEN_ID), false)
  assert.equal(reportDump.includes(OWNER_OPEN_ID), false)
  assert.equal(alerts.length, 0)
})

test('handles quotes, image/file attachments with 0700/0600 permissions, and enforces 30 MB limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-test-feishu-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const fileBytes = Buffer.from('hello feishu file content', 'utf8')

  const srv = await createMockFeishuServer({
    handle: async (entry, res) => {
      if (entry.url === '/open-apis/im/v1/messages/om_parent_1') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              items: [
                {
                  message_id: 'om_parent_1',
                  msg_type: 'text',
                  body: { content: JSON.stringify({ text: '被引用的原话' }) },
                },
              ],
            },
          }),
        )
        return true
      }
      if (entry.url === '/open-apis/im/v1/messages/om_parent_missing') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 230001, msg: 'not found' }))
        return true
      }
      if (entry.url === '/open-apis/im/v1/messages/om_img_1/resources/img_key_1?type=image') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.end(imgBytes)
        return true
      }
      if (entry.url === '/open-apis/im/v1/messages/om_file_1/resources/file_key_1?type=file') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(fileBytes)
        return true
      }
      if (entry.url === '/open-apis/im/v1/messages/om_big_1/resources/file_key_big?type=file') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(31 * 1024 * 1024),
          Connection: 'close',
        })
        res.flushHeaders()
        res.write(Buffer.alloc(1024))
        return true
      }
      return false
    },
  })
  t.after(() => srv.close())

  const { FakeWebSocket, instances } = createFakeWebSocketClass()
  const messages = []
  // 2026-12-19T18:30:00Z -> Beijing 2026-12-20 02:30:00 (verifies Beijing date rollover!)
  const fixedNow = Date.UTC(2026, 11, 19, 18, 30, 0)
  const mediaDir = join(dir, 'media')

  const channel = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
    {
      stateDir: join(dir, 'state'),
      mediaDir,
      origin: srv.origin,
      WebSocket: FakeWebSocket,
      now: () => fixedNow,
      onMessage: (m) => messages.push(m),
      alert: () => {},
      report: () => {},
    },
  )
  t.after(() => channel.close())

  channel.start()
  await waitFor(() => channel.status().state === 'connected')
  const ws = instances[0]

  // Quoted text message
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_quote_ok',
      content: JSON.stringify({ text: '针对上面回复一下' }),
      parentId: 'om_parent_1',
    }),
    1n,
  )
  // Quote fetch fails -> skipped cleanly
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_quote_miss',
      content: JSON.stringify({ text: '引用丢了也照常收' }),
      parentId: 'om_parent_missing',
    }),
    2n,
  )
  // Image attachment
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_img_1',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_key_1' }),
    }),
    3n,
  )
  // File attachment with path traversal attempt in filename
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_file_1',
      messageType: 'file',
      content: JSON.stringify({ file_key: 'file_key_1', file_name: '../../报告 2026.txt' }),
    }),
    4n,
  )
  // Oversized file (> 30 MB)
  ws.pushEvent(
    makeMessageEvent({
      messageId: 'om_big_1',
      messageType: 'file',
      content: JSON.stringify({ file_key: 'file_key_big', file_name: 'huge.zip' }),
    }),
    5n,
  )

  await waitFor(() => messages.length === 5)

  assert.equal(messages[0].text, '<quote>被引用的原话</quote>\n针对上面回复一下')
  assert.equal(messages[1].text, '引用丢了也照常收')

  const expectedDayDir = join(mediaDir, '2026-12-20')
  const expectedImgPath = join(expectedDayDir, 'om_img_1-image.png')
  assert.equal(messages[2].text, `[图片] ${expectedImgPath}`)
  assert.equal(statSync(expectedDayDir).mode & 0o777, 0o700)
  assert.equal(statSync(expectedImgPath).mode & 0o777, 0o600)
  assert.deepEqual(readFileSync(expectedImgPath), imgBytes)

  const expectedFilePath = join(expectedDayDir, 'om_file_1-报告 2026.txt')
  assert.equal(messages[3].text, `[文件] ../../报告 2026.txt ${expectedFilePath}`)
  assert.equal(statSync(expectedFilePath).mode & 0o777, 0o600)
  assert.deepEqual(readFileSync(expectedFilePath), fileBytes)

  assert.equal(messages[4].text, '[文件] huge.zip 超过 30 MB 上限，未下载')
})

test('deduplicates message_id within session and across channel restarts via 0600 feishu.json', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-test-feishu-dedup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const srv = await createMockFeishuServer()
  t.after(() => srv.close())

  const stateDir = join(dir, 'state')
  const mediaDir = join(dir, 'media')
  const { FakeWebSocket: WS1, instances: inst1 } = createFakeWebSocketClass()
  const received1 = []

  const ch1 = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
    {
      stateDir,
      mediaDir,
      origin: srv.origin,
      WebSocket: WS1,
      now: () => 1_700_000_000_000,
      onMessage: (m) => received1.push(m),
      alert: () => {},
      report: () => {},
    },
  )
  ch1.start()
  await waitFor(() => ch1.status().state === 'connected')

  inst1[0].pushEvent(makeMessageEvent({ messageId: 'om_dup_1', content: JSON.stringify({ text: '第一遍' }) }), 1n)
  inst1[0].pushEvent(makeMessageEvent({ messageId: 'om_dup_1', content: JSON.stringify({ text: '重复一遍' }) }), 2n)
  await waitFor(() => inst1[0].sent.length >= 3) // 1 ping + 2 acks
  assert.equal(received1.length, 1)
  await ch1.close()

  const stateFile = join(stateDir, 'feishu.json')
  assert.equal(statSync(stateFile).mode & 0o777, 0o600)
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.deepEqual(saved.seenMessageIds, ['om_dup_1'])
  assert.equal(saved.lastInboundAt, 1_700_000_000_000)

  // Restart with a brand new channel instance sharing stateDir
  const { FakeWebSocket: WS2, instances: inst2 } = createFakeWebSocketClass()
  const received2 = []
  const ch2 = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
    {
      stateDir,
      mediaDir,
      origin: srv.origin,
      WebSocket: WS2,
      now: () => 1_700_000_050_000,
      onMessage: (m) => received2.push(m),
      alert: () => {},
      report: () => {},
    },
  )
  t.after(() => ch2.close())
  assert.equal(ch2.status().lastInboundAt, 1_700_000_000_000)

  ch2.start()
  await waitFor(() => ch2.status().state === 'connected')
  inst2[0].pushEvent(makeMessageEvent({ messageId: 'om_dup_1', content: JSON.stringify({ text: '重启后重投' }) }), 1n)
  inst2[0].pushEvent(makeMessageEvent({ messageId: 'om_fresh_2', content: JSON.stringify({ text: '新消息' }) }), 2n)
  await waitFor(() => inst2[0].sent.length >= 3)

  assert.equal(received2.length, 1)
  assert.equal(received2[0].text, '新消息')
  assert.equal(ch2.status().lastInboundAt, 1_700_000_050_000)
})

test('send() chunks long text at 4,000 chars in order, routes reply vs chat, and redacts secrets on error', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-test-feishu-send-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let failSend = false
  const srv = await createMockFeishuServer({
    handle: async (entry, res) => {
      if (failSend && entry.url?.startsWith('/open-apis/im/v1/messages')) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 230002,
            msg: `拒绝请求 appSecret=${APP_SECRET} token=${TENANT_TOKEN} ${'长'.repeat(350)}`,
          }),
        )
        return true
      }
      return false
    },
  })
  t.after(() => srv.close())

  const reports = []
  const channel = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
    {
      stateDir: join(dir, 'state'),
      mediaDir: join(dir, 'media'),
      origin: srv.origin,
      now: () => 1_700_000_000_000,
      onMessage: () => {},
      alert: () => {},
      report: (r) => reports.push(r),
    },
  )
  t.after(() => channel.close())

  // 9,500 chars with emoji (surrogate pairs) -> 3 sequential chunks each <= 4,000 code points
  const longText = 'A'.repeat(3999) + '🚀' + 'B'.repeat(4000) + 'C'.repeat(1500)
  await channel.send({ kind: 'feishu', ref: 'oc_chat_1', messageId: 'om_target_1' }, longText)

  const replyCalls = srv.calls.filter((c) => c.url === '/open-apis/im/v1/messages/om_target_1/reply')
  assert.equal(replyCalls.length, 3)
  const sentChunks = replyCalls.map((c) => {
    assert.equal(c.body.msg_type, 'post')
    return mdOf(c)
  })
  for (const chunk of sentChunks) {
    assert.ok(Array.from(chunk).length <= 4000)
  }
  assert.equal(sentChunks.join(''), longText)

  // Without messageId -> sends to chat_id endpoint
  await channel.send({ kind: 'feishu', ref: 'oc_chat_direct' }, '直接发群消息')
  const directCalls = srv.calls.filter((c) => c.url === '/open-apis/im/v1/messages?receive_id_type=chat_id')
  assert.equal(directCalls.length, 1)
  assert.equal(directCalls[0].body.receive_id, 'oc_chat_direct')
  assert.equal(directCalls[0].body.msg_type, 'post')
  assert.equal(mdOf(directCalls[0]), '直接发群消息')

  // Error path redacts AppSecret & tenant token and truncates to <= 300 chars
  failSend = true
  await assert.rejects(channel.send({ kind: 'feishu', ref: 'oc_chat_direct' }, '触发错误'), (err) => {
    assert.equal(err.message.includes(APP_SECRET), false)
    assert.equal(err.message.includes(TENANT_TOKEN), false)
    assert.equal(err.message.includes('[REDACTED]'), true)
    assert.ok(Array.from(err.message).length <= 300)
    return true
  })
  const status = channel.status()
  assert.ok(status.lastError)
  assert.equal(status.lastError.includes(APP_SECRET), false)
  assert.equal(status.lastError.includes(TENANT_TOKEN), false)
  assert.ok(Array.from(status.lastError).length <= 300)
  assert.equal(JSON.stringify(reports).includes(APP_SECRET), false)
  assert.equal(JSON.stringify(reports).includes(TENANT_TOKEN), false)
})

test('startup auth failure transitions to error state, alerts once, and leaks no secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-test-feishu-authfail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const srv = await createMockFeishuServer({
    handle: async (entry, res) => {
      if (entry.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 10003, msg: `invalid secret ${APP_SECRET}`, tenant_access_token: TENANT_TOKEN }))
        return true
      }
      return false
    },
  })
  t.after(() => srv.close())

  const alerts = []
  const reports = []
  const channel = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
    {
      stateDir: join(dir, 'state'),
      mediaDir: join(dir, 'media'),
      origin: srv.origin,
      now: () => 1_700_000_000_000,
      onMessage: () => {},
      alert: (a) => alerts.push(a),
      report: (r) => reports.push(r),
    },
  )
  t.after(() => channel.close())

  channel.start()
  await waitFor(() => channel.status().state === 'error')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].includes(APP_SECRET), false)
  assert.equal(alerts[0].includes(TENANT_TOKEN), false)
  assert.equal(channel.status().lastError.includes(APP_SECRET), false)
  assert.equal(channel.status().lastError.includes(TENANT_TOKEN), false)
  assert.equal(JSON.stringify(reports).includes(APP_SECRET), false)
  assert.equal(JSON.stringify(reports).includes(TENANT_TOKEN), false)
})
