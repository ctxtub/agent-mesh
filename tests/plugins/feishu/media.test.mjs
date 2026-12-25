// provenance: synthetic — 假飞书开放平台与合成附件；消息和接口的形状照官方文档写：
// 收到的 audio、post：https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
// 下载消息里的资源：https://open.feishu.cn/document/server-docs/im-v1/message/get-2
// 上传图片、文件：https://open.feishu.cn/document/server-docs/im-v1/image/create 、 https://open.feishu.cn/document/server-docs/im-v1/file/create
// 发出的 image、file：https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { notSent } from '@agent-mesh/contracts/assistant-channel'
import { createFeishuChannel } from '../../../packages/channel/channel-feishu/lib/inbound.js'
import {
  APP_ID,
  APP_SECRET,
  createFakeWebSocketClass,
  createMockFeishuServer,
  makeMessageEvent,
  mdOf,
  OWNER_OPEN_ID,
  TENANT_TOKEN,
  waitFor,
} from '../../helpers/feishu-server.mjs'
import { tmpRoot } from '../../helpers.mjs'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const OWNER_CHAT = 'oc_owner_fixture'
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
  return true
}

/** 连上假飞书的渠道。resources 按 file_key 给出下载结果：Buffer、'too-large' 或 'fail'；handle 可先应答别的接口。 */
async function connect(t, { resources = {}, handle, config, ...deps } = {}) {
  const srv = await createMockFeishuServer({
    handle: async (entry, res) => {
      if (await handle?.(entry, res)) return true
      const key = /\/resources\/([^?]+)\?type=(\w+)$/.exec(entry.url)
      if (!key) return false
      const found = resources[key[1]]
      if (found === 'too-large') {
        res.writeHead(200, { 'Content-Length': String(31 * 1024 * 1024), Connection: 'close' })
        res.flushHeaders()
        res.write(Buffer.alloc(16))
        return true
      }
      if (!Buffer.isBuffer(found)) return json(res, 400, { code: 234003, msg: 'File not in msg.' })
      res.writeHead(200, { 'Content-Type': key[2] === 'image' ? 'image/png' : 'application/octet-stream' })
      res.end(found)
      return true
    },
  })
  t.after(() => srv.close())
  const { FakeWebSocket, instances } = createFakeWebSocketClass()
  const dir = tmpRoot()
  const f = { srv, messages: [], replied: [], reports: [], dir }
  const channel = createFeishuChannel(
    { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID], ownerChatId: OWNER_CHAT, ...config },
    {
      stateDir: join(dir, 'state'),
      mediaDir: join(dir, 'media'),
      origin: srv.origin,
      WebSocket: FakeWebSocket,
      now: () => Date.UTC(2026, 11, 20, 2),
      onMessage: (m) => f.messages.push(m),
      onReply: (to) => f.replied.push(to),
      alert: () => {},
      log: () => {},
      report: (e) => f.reports.push(e.message),
      ...deps,
    },
  )
  t.after(() => channel.close())
  channel.start()
  await waitFor(() => channel.status().state === 'connected')
  let seq = 0n
  const push = async (event) => {
    const ws = instances[0]
    const before = ws.sent.length
    ws.pushEvent(makeMessageEvent(event), ++seq)
    await waitFor(() => ws.sent.length > before)
  }
  const replies = () => srv.calls.filter((c) => c.url.endsWith('/reply')).map((c) => (c.body.msg_type === 'post' ? mdOf(c) : c.body))
  return Object.assign(f, { channel, push, replies })
}

const audio = (messageId = 'om_voice') => ({
  messageId,
  chatId: OWNER_CHAT,
  messageType: 'audio',
  content: JSON.stringify({ file_key: 'voice_key', duration: 2000 }),
})

test('语音：按 type=file 下载，转写后当作本人说的话并标明是语音，录音存下来给网页听', async (t) => {
  const heard = []
  const f = await connect(t, { resources: { voice_key: Buffer.from('OggS-fixture') }, transcribe: async (a) => (heard.push(a), '明天提醒我带合同') })
  await f.push(audio())
  assert.equal(f.messages.length, 1)
  assert.equal(f.messages[0].text, '[语音转写] 明天提醒我带合同')
  assert.deepEqual(f.messages[0].channel, { kind: 'feishu', ref: OWNER_CHAT, messageId: 'om_voice' })
  assert.deepEqual([heard[0].name, heard[0].type, Buffer.from(heard[0].data).toString()], ['voice.ogg', 'audio/ogg', 'OggS-fixture'])
  assert.ok(f.srv.calls.some((c) => c.url === '/open-apis/im/v1/messages/om_voice/resources/voice_key?type=file'))
  const path = join(f.dir, 'media', '2026-12-20', 'om_voice-voice.ogg')
  assert.deepEqual(f.messages[0].files, [{ kind: 'audio', name: '语音.ogg', path, seconds: 2 }])
  assert.deepEqual([readFileSync(path).toString(), statSync(path).mode & 0o777], ['OggS-fixture', 0o600])
  assert.deepEqual([f.replies(), f.replied], [[], []])
})

test('消息带上本人发出的时间：转写、下载和排队的时间不算在内，比平台时间写早 2 秒', async (t) => {
  const start = Date.UTC(2026, 11, 20, 2)
  let now = start
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const f = await connect(t, {
    resources: { voice_key: Buffer.from('x'), img: PNG },
    now: () => now,
    transcribe: async () => (await gate, '可以'),
  })
  const pushes = [
    f.push({ ...audio(), createTime: start - 500 }),
    f.push({ messageId: 'om_queued', chatId: OWNER_CHAT }),
    f.push({ messageId: 'om_img', chatId: OWNER_CHAT, messageType: 'image', content: '{"image_key":"img"}', createTime: start - 100 }),
    f.push({ messageId: 'om_future', chatId: OWNER_CHAT, createTime: start + 3600_000 }),
    f.push({ messageId: 'om_bad', chatId: OWNER_CHAT, createTime: 'x' }),
  ]
  await waitFor(() => f.srv.calls.some((c) => c.url.includes('/resources/voice_key')))
  now = start + 60_000
  release()
  await waitFor(() => f.messages.length === 5)
  assert.deepEqual(
    f.messages.map((m) => m.sentAt - start),
    [-2500, 0, -2100, 0, 0],
  )
  await Promise.all(pushes)
})

test('发送失败时说清楚是不是确定没发出去；前面已经发出过一段的不算', async (t) => {
  let sends = 0
  let respond
  const f = await connect(t, { handle: (entry, res) => entry.url.includes('/messages?receive_id_type') && respond(res, ++sends) })
  const failure = (text) => f.channel.send({ kind: 'feishu', ref: OWNER_CHAT }, text).then(assert.fail, (e) => e)
  respond = (res) => json(res, 400, { code: 230002, msg: '不行' })
  assert.equal(notSent(await failure('短')), true)
  respond = (res) => json(res, 503, {})
  assert.equal(notSent(await failure('短')), false)
  sends = 0
  respond = (res, n) => json(res, 200, n === 1 ? { code: 0, msg: 'ok' } : { code: 230002, msg: '不行' })
  assert.equal(notSent(await failure('长'.repeat(5000))), false)
})

test('语音没转成文字时一定回用户一句，不当成消息处理', async (t) => {
  const ok = { voice_key: Buffer.from('x') }
  for (const [name, options, pattern, reported] of [
    ['没听到说话', { resources: ok, transcribe: async () => '' }, /没听到说话/, 0],
    ['没有配置转写', { resources: ok }, /还没有配置语音转写/, 0],
    ['下载失败', { transcribe: async () => '不该到这里' }, /没能转成文字/, 1],
    ['太大', { resources: { voice_key: 'too-large' }, transcribe: async () => '不该到这里' }, /没能转成文字/, 1],
    [
      '转写出错',
      {
        resources: ok,
        transcribe: async () => {
          throw Error('上游不可用')
        },
      },
      /没能转成文字/,
      1,
    ],
  ])
    await t.test(name, async (sub) => {
      const f = await connect(sub, options)
      await f.push(audio())
      assert.deepEqual(f.messages, [])
      assert.equal(f.replies().length, 1)
      assert.match(f.replies()[0], pattern)
      // 插件自己回的话也算插话。
      assert.deepEqual(f.replied, [{ kind: 'feishu', ref: OWNER_CHAT, messageId: 'om_voice' }])
      assert.equal(f.reports.length, reported)
    })
})

const post = (content, extra = {}) => ({
  messageId: 'om_post',
  chatId: OWNER_CHAT,
  messageType: 'post',
  content: JSON.stringify({ title: '', content }),
  ...extra,
})
const img = (image_key) => ({ tag: 'img', image_key, width: 10, height: 10 })
const text = (value) => ({ tag: 'text', text: value, style: [] })

test('图文混发：图片按原位置写进正文，同一张只下一次，单张失败写明', async (t) => {
  const f = await connect(t, { resources: { a: PNG, b: Buffer.from('second'), big: 'too-large' } })
  await f.push(
    post([
      [text('先看这张')],
      [img('a')],
      [text('左边'), img('b'), text('右边')],
      [img('gone')],
      [img('big')],
      [img('a')],
      [{ tag: 'media', file_key: 'v', image_key: 'c' }],
    ]),
  )
  const dir = join(f.dir, 'media', '2026-12-20')
  const [a, b] = [join(dir, 'om_post-1-image.png'), join(dir, 'om_post-2-image.png')]
  assert.equal(
    f.messages[0].text,
    [
      '先看这张',
      `[图片] ${a}`,
      '左边',
      `[图片] ${b}`,
      '右边',
      '[图片] 下载失败',
      '[图片] 超过 30 MB 上限，未下载',
      `[图片] ${a}`,
      '[视频] 暂不支持，未下载',
    ].join('\n'),
  )
  assert.deepEqual([readFileSync(a), readFileSync(b).toString()], [PNG, 'second'])
  // 下载成的图片另外列成清单。
  assert.deepEqual(
    f.messages[0].files,
    [a, b].map((path) => ({ kind: 'image', name: '图片.png', path })),
  )
  assert.equal(statSync(a).mode & 0o777, 0o600)
  assert.equal(f.srv.calls.filter((c) => c.url.includes('/resources/a?type=image')).length, 1)
  assert.equal(f.reports.length, 1)
})

test('富文本只有图片也照常送到助理；空的富文本回一句', async (t) => {
  const f = await connect(t, { resources: { a: PNG } })
  await f.push(post([[img('a')]]))
  assert.match(f.messages[0].text, /^\[图片\] .*om_post-1-image\.png$/)
  await f.push(post([[]], { messageId: 'om_empty' }))
  assert.equal(f.messages.length, 1)
  assert.deepEqual(f.replies(), ['暂不支持这种消息'])
})

test('引用的富文本里有图片时写 [图片]，不下载', async (t) => {
  const f = await connect(t, {
    handle: (entry, res) =>
      entry.url === '/open-apis/im/v1/messages/om_parent' &&
      json(res, 200, {
        code: 0,
        data: { items: [{ msg_type: 'post', body: { content: JSON.stringify({ title: '', content: [[text('原话')], [img('q')]] }) } }] },
      }),
  })
  await f.push({ messageId: 'om_reply', chatId: OWNER_CHAT, content: JSON.stringify({ text: '看这个' }), parentId: 'om_parent' })
  assert.equal(f.messages[0].text, '<quote>原话\n[图片]</quote>\n看这个')
  assert.ok(!f.srv.calls.some((c) => c.url.includes('/resources/')))
})

test('ownerChatId 误填成群时，群里的消息一律不处理', async (t) => {
  const f = await connect(t, { config: { ownerChatId: 'oc_group' } })
  const mentions = [{ key: '@_user_1', id: { open_id: 'ou_bot_self_001' } }]
  await f.push({ messageId: 'om_group', chatId: 'oc_group', chatType: 'group', mentions })
  assert.deepEqual(f.messages, [])
  assert.match(f.reports[0], /ownerChatId 填成了群/)
  await f.push({ messageId: 'om_other', chatId: 'oc_other', chatType: 'group', mentions })
  assert.equal(f.messages.length, 1)
})

const MB = 1024 * 1024
const uploads = (srv) => srv.calls.filter((c) => /\/im\/v1\/(images|files)$/.test(c.url))
const field = (call, name) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`).exec(call.raw.toString('latin1'))?.[1]
/** 接受上传；rejectImage 时图片接口拒收。 */
const accept =
  ({ rejectImage } = {}) =>
  (entry, res) => {
    if (entry.url === '/open-apis/im/v1/images')
      return rejectImage ? json(res, 400, { code: 234011, msg: "Can't recognize image format." }) : json(res, 200, { code: 0, data: { image_key: 'img_up' } })
    return entry.url === '/open-apis/im/v1/files' && json(res, 200, { code: 0, data: { file_key: 'file_up' } })
  }

test('发文件：图片走图片接口，其余按文件发；回复原消息，没有原消息就发到会话', async (t) => {
  const f = await connect(t, { handle: accept() })
  const file = (name, size = 8) => {
    const path = join(f.dir, name)
    writeFileSync(path, 'fixture!')
    if (size !== 8) truncateSync(path, size)
    return path
  }
  const to = { kind: 'feishu', ref: OWNER_CHAT, messageId: 'om_ask' }
  await f.channel.sendFile(to, file('图.png'))
  const [image] = uploads(f.srv)
  assert.equal(image.url, '/open-apis/im/v1/images')
  assert.equal(field(image, 'image_type'), 'message')
  assert.match(image.headers['content-type'], /^multipart\/form-data; boundary=/)
  assert.equal(image.headers.authorization, `Bearer ${TENANT_TOKEN}`)
  assert.ok(image.raw.includes('fixture!'))
  assert.deepEqual(f.replies(), [{ msg_type: 'image', content: '{"image_key":"img_up"}' }])
  assert.equal(f.srv.calls.at(-1).url, '/open-apis/im/v1/messages/om_ask/reply')

  // 视频和 Opus 用 stream，才能按文件发出。
  for (const [name, type] of [
    ['a.pdf', 'pdf'],
    ['b.DOCX', 'doc'],
    ['c.xlsx', 'xls'],
    ['d.pptx', 'ppt'],
    ['e.mp4', 'stream'],
    ['f.opus', 'stream'],
    ['g', 'stream'],
    ['h.svg', 'stream'],
  ]) {
    await f.channel.sendFile({ kind: 'feishu', ref: OWNER_CHAT }, file(name))
    const call = uploads(f.srv).at(-1)
    assert.deepEqual([call.url, field(call, 'file_type')], ['/open-apis/im/v1/files', type], name)
    assert.deepEqual(f.srv.calls.at(-1).body, { receive_id: OWNER_CHAT, msg_type: 'file', content: '{"file_key":"file_up"}' })
  }

  // 图片上限 10 MB，超过的按文件发；文件上限 30 MB。
  for (const [size, url] of [
    [10 * MB, 'images'],
    [10 * MB + 1, 'files'],
    [30 * MB, 'files'],
  ]) {
    await f.channel.sendFile(to, file('big.jpg', size))
    assert.equal(uploads(f.srv).at(-1).url, `/open-apis/im/v1/${url}`, String(size))
  }
  const count = f.srv.calls.length
  mkdirSync(join(f.dir, 'dir'))
  for (const [path, reason] of [
    [file('over.zip', 30 * MB + 1), /超过 30 MB/],
    [file('empty.txt', 0), /空的/],
    [join(f.dir, 'dir'), /普通文件/],
    [join(f.dir, 'missing'), /不存在/],
    ['relative.txt', /绝对路径/],
  ])
    await assert.rejects(f.channel.sendFile(to, path), reason)
  assert.equal(f.srv.calls.length, count)
})

test('飞书不收的图片改按文件发；上传结果不确定或文件被拒时报错，不发消息', async (t) => {
  const path = join(tmpRoot(), 'a.png')
  writeFileSync(path, PNG)
  const to = { kind: 'feishu', ref: OWNER_CHAT }
  const f = await connect(t, { handle: accept({ rejectImage: true }) })
  await f.channel.sendFile(to, path)
  assert.deepEqual(
    uploads(f.srv).map((c) => c.url),
    ['/open-apis/im/v1/images', '/open-apis/im/v1/files'],
  )
  assert.equal(f.srv.calls.at(-1).body.msg_type, 'file')

  for (const [status, expected] of [
    [500, 1],
    [403, 2],
  ]) {
    const g = await connect(t, {
      handle: (entry, res) => /\/(images|files)$/.test(entry.url) && json(res, status, { code: 99991672, msg: `denied ${TENANT_TOKEN}` }),
    })
    await assert.rejects(g.channel.sendFile(to, path), (e) => !e.message.includes(TENANT_TOKEN))
    assert.equal(uploads(g.srv).length, expected)
    assert.ok(!g.srv.calls.some((c) => c.url.startsWith('/open-apis/im/v1/messages')))
  }
})
