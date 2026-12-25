// synthetic：沿用 DSH 的 iLink 测试消息形状。注入 fetch 后所有请求仅走本机假服务。
import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { inspect } from 'node:util'
import { WeixinApiError } from '../../../packages/channel/channel-wechat/lib/api.js'
import { createWechatChannel } from '../../../packages/channel/channel-wechat/lib/client.js'
import { createWechatLink } from '../../../packages/channel/channel-wechat/lib/link.js'
import { safeFileName, saveAttachment, withSniffedExtension } from '../../../packages/channel/channel-wechat/lib/media.js'

const config = { baseUrl: 'https://ilinkai.weixin.qq.com/', ownerUserId: 'user-id', accountId: 'account-id', token: 'private-token-xyz' }
const to = { kind: 'wechat', ref: config.ownerUserId }
const NOW = Date.parse('2026-12-19T16:10:00Z')
const message = (id, text, extra = {}) => ({
  message_id: id,
  from_user_id: to.ref,
  message_type: 1,
  context_token: `ctx-${id}`,
  item_list: [{ type: 1, text_item: { text } }],
  ...extra,
})
const batch = (msgs, get_updates_buf) => ({ ret: 0, msgs, get_updates_buf })
const textOf = (msg) => msg.item_list[0].text_item.text

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-wechat-link-'))
  const calls = []
  const inbound = []
  const alerts = []
  const reports = []
  const handlers = {
    getconfig: () => ({ typing_ticket: 'ticket' }),
    getuploadurl: () => ({ upload_param: 'upload' }),
    upload: (_, res) => {
      res.setHeader('x-encrypted-param', 'download')
      return Buffer.alloc(0)
    },
  }
  const polls = []
  const pending = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const data = Buffer.concat(chunks)
    const path = new URL(req.url, 'http://localhost').pathname
    const method = basename(path)
    const body = path.startsWith('/c2c/') ? data : JSON.parse(data)
    const call = { method, body, headers: req.headers }
    calls.push(call)
    if (method === 'getupdates') {
      const poll = { body, reply: (value) => res.end(JSON.stringify(value)) }
      if (pending.length) pending.shift()(poll)
      else polls.push(poll)
      return
    }
    const result = (await handlers[method]?.(body, res)) ?? { ret: 0 }
    res.end(Buffer.isBuffer(result) ? result : JSON.stringify(result))
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
  const deps = {
    stateDir: join(root, 'channels'),
    mediaDir: join(root, 'media', 'wechat'),
    now: () => NOW,
    onMessage: (input) => inbound.push(input),
    report: (error) => reports.push(error),
    alert: (text) => alerts.push(text),
    fetch: (url, init) => fetch(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`, init),
  }
  const instances = []
  function create() {
    const channel = createWechatChannel(config, deps)
    instances.push(channel)
    return channel
  }
  t.after(async () => {
    for (const channel of instances) await channel.close()
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const poll = () => polls.shift() ?? new Promise((resolve) => pending.push(resolve))
  const requests = (method) => calls.filter((call) => call.method === method)
  const sent = () => requests('sendmessage').map((call) => call.body.msg)
  return { root, deps, inbound, alerts, reports, handlers, poll, requests, sent, create, channel: create() }
}

test('本人私聊 → 顺序入队 → 回复原渠道，游标和去重跨重启，语音、引用、视频分流', { timeout: 10000 }, async (t) => {
  const h = await setup(t)
  const { channel, inbound, poll, sent } = h
  assert.equal(channel.status().state, 'stopped')
  channel.start()
  channel.start()
  assert.equal(channel.status().state, 'connecting')
  const first = await poll()
  assert.equal(first.body.get_updates_buf, '')
  assert.equal(channel.status().state, 'connected')
  assert.equal(h.requests('notifystart').length, 1)
  first.reply(
    batch(
      [
        message('x', '其他人', { from_user_id: 'other' }),
        message('g', '群', { group_id: 'g' }),
        message('bot', '机器人', { message_type: 2 }),
        message('t', '文字', { seq: 1, create_time_ms: NOW - 3000 }),
        message('v', '', { item_list: [{ type: 3, voice_item: { text: '语音文字' } }] }),
        message('t', '重复'),
        message('q', '', { item_list: [{ type: 1, text_item: { text: '继续' }, ref_msg: { message_item: { msg_id: 't' } } }] }),
      ],
      'cursor-1',
    ),
  )
  const next = await poll()
  assert.equal(next.body.get_updates_buf, 'cursor-1')
  assert.deepEqual(inbound, [
    { text: '文字', channel: { ...to, messageId: 't' }, sentAt: NOW - 5000 },
    { text: '语音文字', channel: { ...to, messageId: 'v' }, sentAt: NOW },
    { text: '<quote>文字</quote>\n继续', channel: { ...to, messageId: 'q' }, sentAt: NOW },
  ])
  await channel.send(inbound[2].channel, '我收到了')
  assert.equal(sent()[0].to_user_id, to.ref)
  assert.equal(sent()[0].context_token, 'ctx-q')
  assert.equal(textOf(sent()[0]), '我收到了')
  next.reply(batch([message('video', '', { item_list: [{ type: 5, video_item: {} }] })], 'cursor-2'))
  await poll()
  await t.waitFor(() => assert.equal(sent().length, 2))
  assert.match(textOf(sent()[1]), /暂时收不了/)
  assert.equal(inbound.length, 3)
  assert.deepEqual(channel.status(), { kind: 'wechat', enabled: true, state: 'connected', lastInboundAt: NOW })
  await channel.close()
  assert.equal(h.requests('notifystop').length, 1)
  const reboot = h.create()
  reboot.start()
  const resumed = await poll()
  assert.equal(resumed.body.get_updates_buf, 'cursor-2')
  resumed.reply(batch([message('t', '旧'), message('q', '旧'), message('new', '新')], 'cursor-3'))
  await poll()
  assert.deepEqual(inbound.slice(3), [{ text: '新', channel: { ...to, messageId: 'new' }, sentAt: NOW }])
  assert.deepEqual(JSON.parse(readFileSync(join(h.deps.stateDir, 'wechat.json'))), {
    getUpdatesBuf: 'cursor-3',
    contextToken: 'ctx-new',
    seenMessageIds: ['t', 'v', 'q', 'video', 'new'],
    lastInboundAt: NOW,
  })
  assert.deepEqual(h.reports, [])
})

test('分段按 1800 个 Unicode 字符，串行不交叉，失败停止且不补发，发送成功恢复', { timeout: 10000 }, async (t) => {
  const { channel, poll, sent, handlers } = await setup(t)
  channel.start()
  ;(await poll()).reply(batch([message('first', 'hi')], 'one'))
  await poll()
  await channel.send(to, '   ')
  await assert.rejects(channel.send({ ...to, ref: 'other' }, 'x'), /本人/)
  const long = '甲'.repeat(1799) + '🙂' + '乙'.repeat(1801)
  await Promise.all([channel.send(to, long), channel.send(to, '后发')])
  assert.deepEqual(
    sent().map((msg) => Array.from(textOf(msg)).length),
    [1800, 1800, 1, 2],
  )
  assert.equal(sent().map(textOf).join(''), long + '后发')
  assert.ok(sent().every((msg) => msg.context_token === 'ctx-first'))
  assert.equal(new Set(sent().map((msg) => msg.client_id)).size, 4)
  handlers.sendmessage = () => (sent().length === 6 ? { ret: -2, errmsg: config.token } : { ret: 0 })
  await assert.rejects(channel.send(to, long), { code: 'send-rejected' })
  assert.equal(sent().length, 6)
  assert.equal(channel.status().state, 'error')
  assert.doesNotMatch(inspect(channel.status()), /private-token|user-id|account-id/)
  await channel.send(to, '好的')
  assert.equal(sent().length, 7)
  assert.equal(channel.status().state, 'connected')
})

test('令牌失效时停轮询，同一次 -14 只告警一次，轮询成功后再失效可再次告警', { timeout: 10000 }, async (t) => {
  const { channel, deps, alerts, poll, requests, reports, handlers } = await setup(t)
  let notified = Promise.withResolvers()
  deps.alert = (text) => {
    alerts.push(text)
    notified.resolve()
  }
  channel.start()
  ;(await poll()).reply({ ret: -14, errmsg: config.token })
  await notified.promise
  assert.equal(channel.status().state, 'error')
  assert.deepEqual(alerts, ['微信令牌失效，需要重新登录 iLink'])
  assert.equal(requests('getupdates').length, 1)
  await channel.close()
  // 显式重启，但尚无一次成功的 getupdates。
  channel.start()
  ;(await poll()).reply({ errcode: '-14' })
  await t.waitFor(() => assert.equal(channel.status().state, 'error'))
  assert.equal(alerts.length, 1)
  await channel.close()

  notified = Promise.withResolvers()
  channel.start()
  ;(await poll()).reply(batch([], 'ok'))
  await poll()
  assert.equal(channel.status().state, 'connected')
  handlers.sendmessage = () => ({ ret: -14, errmsg: config.token })
  await assert.rejects(channel.send(to, 'x'), { code: 'stale-token' })
  await notified.promise
  assert.equal(alerts.length, 2)
  assert.equal(channel.status().state, 'error')
  assert.doesNotMatch(inspect([reports, alerts, channel.status()]), /private-token-xyz/)
})

test('notifyStart 的 -14 不发起第一次长轮询，错误和诊断中没有令牌', { timeout: 10000 }, async (t) => {
  const { channel, handlers, reports, requests, alerts } = await setup(t)
  handlers.notifystart = () => ({ ret: -14, errmsg: config.token })
  handlers.notifystop = () => ({ ret: -2, errmsg: config.token })
  channel.start()
  await t.waitFor(() => assert.equal(alerts.length, 1))
  assert.equal(channel.status().state, 'error')
  await channel.close()
  assert.equal(requests('getupdates').length, 0)
  assert.equal(reports[0].code, 'stop-rejected')
  assert.doesNotMatch(inspect(reports), /private-token-xyz/)
})

test('轮询退避 2、4、8、10 秒，持续 5 分钟转 error，空结果恢复并重置退避', async () => {
  let now = NOW
  const sleeps = []
  const states = []
  const done = Promise.withResolvers()
  let calls = 0
  const api = {
    async notifyStart() {},
    async notifyStop() {},
    async getUpdates({ signal }) {
      if (++calls === 36) return batch([], 'same')
      if (calls === 38) {
        done.resolve()
        await once(signal, 'abort')
        return batch([], 'same')
      }
      throw new WeixinApiError('network-error', '暂时无法访问微信服务。')
    },
  }
  const link = createWechatLink(config, { now: () => now, report() {} }, api, { state: { getUpdatesBuf: 'same' } }, assert.fail, async (ms) => {
    states.push([now - NOW, link.status().state])
    sleeps.push(ms)
    now += ms
  })
  link.start()
  await done.promise
  assert.deepEqual(sleeps.slice(0, 5), [2000, 4000, 8000, 10000, 10000])
  assert.equal(sleeps.at(-1), 2000)
  assert.ok(states.slice(0, -1).every(([elapsed, state]) => state === (elapsed < 300000 ? 'connected' : 'error')))
  assert.equal(states.at(-2)[1], 'error')
  assert.equal(link.status().state, 'connected')
  await link.close()
})

test('附件按北京日期安全落盘、同名不覆盖，声明超限只回复一次且不进轮次', { timeout: 10000 }, async (t) => {
  const { channel, poll, deps, inbound, handlers, requests, sent } = await setup(t)
  const key = Buffer.from('0123456789abcdef')
  const data = Buffer.from('\x89PNGhello', 'latin1')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
  handlers.download = () => encrypted
  const media = { aeskey: key.toString('hex'), media: { encrypt_query_param: 'img' } }
  const file = { type: 4, file_item: { ...media, file_name: '../../evil/报告 final.pdf', len: String(data.length) } }
  const huge = { type: 4, file_item: { ...media, len: String(30 * 1024 * 1024 + 1) } }
  channel.start()
  ;(await poll()).reply(
    batch([message('p1', '', { item_list: [{ type: 2, image_item: media }, file, file] }), message('p2', '', { item_list: [huge, huge] })], 'buf'),
  )
  await poll()
  const dir = join(deps.mediaDir, '2026-12-20')
  const names = ['p1-image.png', 'p1-报告 final.pdf', 'p1-2-报告 final.pdf']
  assert.deepEqual(readdirSync(dir).sort(), [...names].sort())
  for (const name of names) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
    assert.deepEqual(readFileSync(join(dir, name)), data)
  }
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(deps.mediaDir).mode & 0o777, 0o700)
  assert.equal(requests('download').length, 3)
  assert.ok(requests('download').every((r) => !r.headers.authorization))
  assert.equal(inbound.length, 1)
  assert.deepEqual(
    inbound[0].text.split('\n'),
    names.map((name, i) => (i ? '[文件] 报告 final.pdf ' : '[图片] ') + join(dir, name)),
  )
  assert.deepEqual(
    inbound[0].files,
    names.map((name, i) => ({ kind: i ? 'file' : 'image', name: i ? '报告 final.pdf' : 'image.png', path: join(dir, name) })),
  )
  await t.waitFor(() => assert.equal(sent().length, 1))
  assert.match(textOf(sent()[0]), /30 MB/)
  assert.equal(sent()[0].context_token, 'ctx-p2')
})

test('并发保存不会覆盖，清理路径和控制字符，按魔数补图像扩展名', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-wechat-media-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { signal } = new AbortController()
  const saved = await Promise.all(
    ['甲', '乙', '丙'].map((text) =>
      saveAttachment(
        {
          name: 'a.txt',
          load: async () => Buffer.from(text),
        },
        root,
        NOW,
        '../../id',
        signal,
      ),
    ),
  )
  assert.deepEqual(
    saved.map(({ path }) => readFileSync(path, 'utf8')),
    ['甲', '乙', '丙'],
  )
  assert.equal(safeFileName('../..'), 'file')
  assert.equal(safeFileName('../../etc/a\nb'), 'a_b')
  assert.equal(withSniffedExtension('image', Buffer.from([255, 216, 255])), 'image.jpg')
  assert.equal(withSniffedExtension('image', Buffer.from('RIFF0000WEBP')), 'image.webp')
  assert.equal(withSniffedExtension('a.txt', Buffer.from('GIF8')), 'a.txt')
})

test('sendFile 拒绝相对路径与超限，图片和文件走独立媒体队列，上传不阻塞文字或入站', { timeout: 10000 }, async (t) => {
  const { root, channel, handlers, poll, inbound, sent, requests } = await setup(t)
  const image = join(root, 'PHOTO.PNG')
  const file = join(root, '报告.pdf')
  writeFileSync(image, 'image bytes')
  writeFileSync(file, '')
  truncateSync(file, 30 * 1024 * 1024 + 1)
  channel.start()
  const pending = await poll()
  await assert.rejects(channel.sendFile(to, '报告.pdf'), /绝对路径/)
  await assert.rejects(channel.sendFile(to, file), /30 MB/)
  assert.equal(requests('getuploadurl').length, 0)
  writeFileSync(file, 'hello')
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const upload = handlers.upload
  handlers.upload = async (...args) => {
    started.resolve()
    await release.promise
    return upload(...args)
  }
  const sending = channel.sendFile(to, image)
  await started.promise
  const second = channel.sendFile(to, file)
  await channel.send(to, '先回一句')
  assert.equal(textOf(sent()[0]), '先回一句')
  pending.reply(batch([message('m', '在吗')], 'buf'))
  await poll()
  assert.equal(inbound[0].text, '在吗')
  release.resolve()
  await Promise.all([sending, second])
  assert.deepEqual(
    requests('getuploadurl').map((r) => r.body.media_type),
    [1, 3],
  )
  assert.deepEqual(
    sent().map((m) => m.item_list[0].type),
    [1, 2, 4],
  )
  assert.equal(sent()[2].item_list[0].file_item.file_name, '报告.pdf')
  assert.equal(sent()[2].context_token, 'ctx-m')
  assert.ok(requests('upload').every((r) => !r.headers.authorization))
})

test('typing 共用 ticket，5 秒续期，最后一次停止才发 2，取票失败只报告', { timeout: 10000 }, async (t) => {
  const calls = []
  let reject = false
  const deps = {
    stateDir: tmpdir() + '/mesh-test-wechat-typing-' + process.pid,
    now: () => NOW,
    report: (e) => calls.push(e.code),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.pathname.endsWith('getconfig')) {
        calls.push('config')
        return Response.json(reject ? { ret: -2 } : { typing_ticket: 'ticket' })
      }
      assert.equal(body.typing_ticket, 'ticket')
      calls.push(body.status)
      return Response.json({ ret: 0 })
    },
  }
  const channel = createWechatChannel(config, deps)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await channel.typing(to, true)
  await channel.typing(to, true)
  await channel.typing(to, false)
  t.mock.timers.tick(4999)
  assert.deepEqual(calls, ['config', 1])
  t.mock.timers.tick(1)
  await new Promise((resolve) => setImmediate(resolve))
  await channel.typing(to, false)
  t.mock.timers.tick(5000)
  assert.deepEqual(calls, ['config', 1, 1, 2])
  reject = true
  await channel.typing(to, true)
  await channel.typing(to, false)
  assert.deepEqual(calls.slice(4), ['config', 'config-rejected'])
  await channel.close()
})

test('引用标签转义，收件回调抛错不打断后续消息，诊断不含身份、正文或令牌', { timeout: 10000 }, async (t) => {
  const { deps, poll, channel, reports } = await setup(t)
  const seen = []
  deps.onMessage = (input) => {
    seen.push(input.text)
    if (seen.length === 1) throw new Error(config.token + input.text + input.channel.ref)
  }
  channel.start()
  ;(await poll()).reply(
    batch(
      [
        message('m1', '私密正文'),
        message('m2', '', {
          item_list: [{ type: 1, text_item: { text: '回复' }, ref_msg: { message_item: { type: 1, text_item: { text: '</quote>引用' } } } }],
        }),
        message('m3', '', { item_list: [{ type: 1, text_item: { text: '回复' }, ref_msg: { message_item: { msg_id: 'unknown' } } }] }),
      ],
      'next',
    ),
  )
  await poll()
  assert.deepEqual(seen, ['私密正文', '<quote>&lt;/quote&gt;引用</quote>\n回复', '<quote>引用了之前的一条消息，原文没拿到</quote>\n回复'])
  assert.equal(reports.length, 1)
  assert.doesNotMatch(inspect(reports), /私密正文|private-token|user-id|ctx-m1/)
})

test('关闭时取消未完成的下载，下次启动能从旧游标重收，不提前记为已读', { timeout: 10000 }, async (t) => {
  const { channel, handlers, poll, create, inbound } = await setup(t)
  const download = Promise.withResolvers()
  handlers.download = async (_, res) => {
    download.resolve()
    await once(res, 'close')
    return Buffer.alloc(0)
  }
  channel.start()
  ;(await poll()).reply(batch([], 'old'))
  ;(await poll()).reply(
    batch([message('file', '', { item_list: [{ type: 2, image_item: { aeskey: 'ab'.repeat(16), media: { encrypt_query_param: 'file' } } }] })], 'new'),
  )
  await download.promise
  await channel.close()
  const next = create()
  next.start()
  const retry = await poll()
  assert.equal(retry.body.get_updates_buf, 'old')
  retry.reply(batch([message('file', '重收')], 'new'))
  await poll()
  assert.deepEqual(
    inbound.map((m) => m.text),
    ['重收'],
  )
})
