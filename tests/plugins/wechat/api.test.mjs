import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv } from 'node:crypto'
import test from 'node:test'

import {
  createWeixinApi,
  extractWeixinFiles,
  extractWeixinImages,
  extractWeixinReplyReference,
  extractWeixinText,
  normalizeWeixinApiBaseUrl,
  orderWeixinMessages,
  WeixinApiError,
} from '../../../packages/channel/channel-wechat/lib/api.js'

const BASE = 'https://ilinkai.weixin.qq.com/'

function jsonResponse(value, { status = 200 } = {}) {
  return Response.json(value, { status })
}

function bytesResponse(buffer, { status = 200, headers = {} } = {}) {
  return new Response(buffer, { status, headers })
}

function encrypt(plain, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

/** 假定时器：回调保存，由测试手动触发。 */
function fakeTimers() {
  const pending = new Map()
  let next = 1
  return {
    setTimeout: (fn, ms) => {
      const id = next++
      pending.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => {
      pending.delete(id)
    },
    fireAll() {
      for (const [id, t] of [...pending]) {
        pending.delete(id)
        t.fn()
      }
    },
    count: () => pending.size,
  }
}

function makeApi(handler, extra = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init, calls.length)
  }
  const sleeps = []
  const api = createWeixinApi({
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...extra,
  })
  return { api, calls, sleeps }
}

const bodyOf = (call) => JSON.parse(call.init.body)

test('getUpdates 带上一次的游标并把令牌放进请求头', async () => {
  const { api, calls } = makeApi(() => jsonResponse({ ret: 0, msgs: [], get_updates_buf: 'next' }))
  const result = await api.getUpdates({ baseUrl: BASE, token: 'tok-abc', getUpdatesBuf: 'cursor-1' })
  assert.equal(result.get_updates_buf, 'next')
  assert.equal(calls[0].url, `${BASE}ilink/bot/getupdates`)
  assert.equal(bodyOf(calls[0]).get_updates_buf, 'cursor-1')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-abc')
})

test('getUpdates 超时当空结果并原样带回游标', async () => {
  const timers = fakeTimers()
  const fetchImpl = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    })
  const api = createWeixinApi({ fetchImpl, timers })
  const pending = api.getUpdates({ baseUrl: BASE, token: 't', getUpdatesBuf: 'keep-me' })
  await new Promise((r) => setImmediate(r))
  timers.fireAll()
  assert.deepEqual(await pending, { ret: 0, msgs: [], get_updates_buf: 'keep-me' })
})

test('地址白名单：非微信域名被拒，不发请求', async () => {
  const { api, calls } = makeApi(() => jsonResponse({}))
  await assert.rejects(api.getUpdates({ baseUrl: 'https://evil.example.com/', token: 't' }), { code: 'untrusted-base-url' })
  await assert.rejects(api.getUpdates({ baseUrl: 'http://ilinkai.weixin.qq.com/', token: 't' }), { code: 'untrusted-base-url' })
  assert.equal(calls.length, 0)
  assert.equal(normalizeWeixinApiBaseUrl('https://a.weixin.qq.com'), 'https://a.weixin.qq.com/')
})

test('sendText 只对 network-error 重试，且每次用同一个 client_id', async () => {
  const { api, calls, sleeps } = makeApi((url, init, n) => {
    if (n <= 2) throw new TypeError('fetch failed')
    return jsonResponse({ ret: 0 })
  })
  const result = await api.sendText({ baseUrl: BASE, token: 't', toUserId: 'u1', text: '你好', contextToken: 'ctx', clientId: 'cid-1' })
  assert.equal(calls.length, 3)
  assert.deepEqual(sleeps, [400, 1200])
  assert.deepEqual(
    calls.map((c) => bodyOf(c).msg.client_id),
    ['cid-1', 'cid-1', 'cid-1'],
  )
  assert.equal(bodyOf(calls[0]).msg.context_token, 'ctx')
  assert.deepEqual(result.providerMessageIds, ['cid-1'])
})

test('sendText 网络错误重试用尽后抛出 network-error', async () => {
  const { api, calls } = makeApi(() => {
    throw new TypeError('fetch failed')
  })
  await assert.rejects(api.sendText({ baseUrl: BASE, token: 't', toUserId: 'u', text: 'x' }), { code: 'network-error' })
  assert.equal(calls.length, 3)
})

test('sendText 的 http-error / send-rejected / timeout 都不重试，平台原话带出', async () => {
  let h = makeApi(() => jsonResponse({}, { status: 502 }))
  await assert.rejects(h.api.sendText({ baseUrl: BASE, token: 't', toUserId: 'u', text: 'x' }), (e) => e.code === 'http-error' && e.status === 502)
  assert.equal(h.calls.length, 1)

  h = makeApi(() => jsonResponse({ ret: -2, errmsg: 'session expired' }))
  await assert.rejects(
    h.api.sendText({ baseUrl: BASE, token: 't', toUserId: 'u', text: 'x' }),
    (e) => e.code === 'send-rejected' && e.providerCode === '-2' && e.providerMessage === 'session expired',
  )
  assert.equal(h.calls.length, 1)

  const timers = fakeTimers()
  const calls = []
  const fetchImpl = (url, init) =>
    new Promise((resolve, reject) => {
      calls.push(1)
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    })
  const api = createWeixinApi({ fetchImpl, timers, sleep: async () => {} })
  const pending = api.sendText({ baseUrl: BASE, token: 't', toUserId: 'u', text: 'x' })
  await new Promise((r) => setImmediate(r))
  timers.fireAll()
  await assert.rejects(pending, { code: 'timeout' })
  assert.equal(calls.length, 1)
})

test('getConfig 取 typing_ticket，sendTyping 校验 status', async () => {
  const { api, calls } = makeApi((url) => (url.endsWith('getconfig') ? jsonResponse({ ret: 0, typing_ticket: 'tk' }) : jsonResponse({ ret: 0 })))
  assert.deepEqual(await api.getConfig({ baseUrl: BASE, token: 't', toUserId: 'u', contextToken: 'c' }), { typingTicket: 'tk' })
  await api.sendTyping({ baseUrl: BASE, token: 't', toUserId: 'u', typingTicket: 'tk', status: 1 })
  assert.equal(bodyOf(calls[1]).status, 1)
  assert.equal(bodyOf(calls[1]).typing_ticket, 'tk')
  await assert.rejects(api.sendTyping({ baseUrl: BASE, token: 't', toUserId: 'u', typingTicket: 'tk', status: 3 }), TypeError)
})

test('notifyStart 遇 -14 报 stale-token，其他拒绝报 start-rejected；notifyStop 正常', async () => {
  let h = makeApi(() => jsonResponse({ ret: -14 }))
  await assert.rejects(h.api.notifyStart({ baseUrl: BASE, token: 't' }), (e) => e.code === 'stale-token' && e.providerCode === '-14')
  h = makeApi(() => jsonResponse({ errcode: 5 }))
  await assert.rejects(h.api.notifyStart({ baseUrl: BASE, token: 't' }), { code: 'start-rejected' })
  h = makeApi(() => jsonResponse({ ret: 0 }))
  await h.api.notifyStop({ baseUrl: BASE, token: 't' })
  assert.ok(h.calls[0].url.endsWith('msg/notifystop'))
})

test('sendImage：getuploadurl → CDN 加密上传 → sendmessage，上传内容能用 getuploadurl 里的密钥解开', async () => {
  const plain = Buffer.from('synthetic image bytes '.repeat(10_000)) // 约 215KB，跨多个 64KB 分块
  let uploadedCipher
  let uploadInit
  const { api, calls } = makeApi(async (url, init) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
    if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload')) {
      uploadInit = init
      const parts = []
      for await (const chunk of init.body) parts.push(chunk)
      uploadedCipher = Buffer.concat(parts)
      return bytesResponse(Buffer.alloc(0), { headers: { 'x-encrypted-param': 'DL-PARAM' } })
    }
    return jsonResponse({ ret: 0 })
  })
  const result = await api.sendImage({
    baseUrl: BASE,
    token: 't',
    toUserId: 'u',
    contextToken: 'c',
    clientId: 'cid-img',
    file: { fileName: 'a.png', bytes: plain },
  })
  assert.equal(result.messageId, 'cid-img')
  const uploadReq = bodyOf(calls[0])
  assert.equal(uploadReq.media_type, 1)
  assert.equal(uploadReq.rawsize, plain.length)
  const key = Buffer.from(uploadReq.aeskey, 'hex')
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  assert.deepEqual(Buffer.concat([decipher.update(uploadedCipher), decipher.final()]), plain)
  assert.equal(uploadInit.duplex, 'half')
  assert.equal(uploadInit.headers['content-length'], String(uploadedCipher.length), 'content-length 与实际密文长度一致')
  assert.ok(calls[1].url.includes('encrypted_query_param=UP'))
  const msg = bodyOf(calls[2]).msg
  assert.equal(msg.client_id, 'cid-img')
  assert.equal(msg.item_list[0].type, 2)
  assert.equal(msg.item_list[0].image_item.media.encrypt_query_param, 'DL-PARAM')
  assert.equal(Buffer.from(msg.item_list[0].image_item.media.aes_key, 'base64').toString(), uploadReq.aeskey)
})

test('sendFile 走 media_type 3，item 带文件名与长度；上传被拒不重试、发送被拒带平台码', async () => {
  const bytes = Buffer.from('file body')
  let { api, calls } = makeApi((url) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1' })
    if (url.includes('/c2c/upload')) return bytesResponse(Buffer.alloc(0), { headers: { 'x-encrypted-param': 'P' } })
    return jsonResponse({ ret: 0 })
  })
  await api.sendFile({ baseUrl: BASE, token: 't', toUserId: 'u', file: { fileName: '报告.pdf', bytes } })
  assert.equal(bodyOf(calls[0]).media_type, 3)
  const item = bodyOf(calls[2]).msg.item_list[0]
  assert.equal(item.type, 4)
  assert.equal(item.file_item.file_name, '报告.pdf')
  assert.equal(item.file_item.len, String(bytes.length))

  ;({ api, calls } = makeApi((url) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
    return bytesResponse(Buffer.alloc(0), { status: 403 })
  }))
  await assert.rejects(api.sendFile({ baseUrl: BASE, token: 't', toUserId: 'u', file: { fileName: 'a', bytes } }), { code: 'upload-rejected' })
  assert.equal(calls.length, 2)

  ;({ api } = makeApi((url) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
    if (url.includes('/c2c/upload')) return bytesResponse(Buffer.alloc(0), { headers: { 'x-encrypted-param': 'P' } })
    return jsonResponse({ ret: -2 })
  }))
  await assert.rejects(
    api.sendFile({ baseUrl: BASE, token: 't', toUserId: 'u', file: { fileName: 'a', bytes } }),
    (e) => e.code === 'send-rejected' && e.providerCode === '-2',
  )
})

test('getuploadurl 返回非微信 CDN 地址时拒绝', async () => {
  const { api } = makeApi(() => jsonResponse({ ret: 0, upload_full_url: 'https://evil.example.com/c2c/upload' }))
  await assert.rejects(api.sendFile({ baseUrl: BASE, token: 't', toUserId: 'u', file: { fileName: 'a', bytes: Buffer.from('x') } }), {
    code: 'untrusted-upload-url',
  })
})

test('图片下载解密：hex 密钥与 base64 密钥两种编码，原样还原', async () => {
  const key = Buffer.from('0123456789abcdef')
  const plain = Buffer.from('PNG-like payload '.repeat(20))
  const cipher = encrypt(plain, key)
  const fetched = []
  const fetchImpl = async (url) => {
    fetched.push(String(url))
    return bytesResponse(cipher)
  }
  const message = {
    item_list: [
      { type: 2, image_item: { aeskey: key.toString('hex'), media: { encrypt_query_param: 'Q1' } } },
      { type: 2, image_item: { media: { encrypt_query_param: 'Q2', aes_key: Buffer.from(key.toString('hex')).toString('base64') } } },
      { type: 2, image_item: { media: { encrypt_query_param: 'Q3', aes_key: key.toString('base64') } } },
    ],
  }
  const images = extractWeixinImages(message, { fetchImpl })
  assert.deepEqual(
    images.map((i) => i.name),
    ['image', 'image-2', 'image-3'],
  )
  for (const image of images) assert.deepEqual(await image.load({}), plain)
  assert.ok(fetched[0].startsWith('https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=Q1'))
})

test('文件下载解密：带文件名与声明长度；超限、坏密文、非微信地址都报错', async () => {
  const key = Buffer.from('fedcba9876543210')
  const plain = Buffer.from('file contents')
  const cipher = encrypt(plain, key)
  const fetchImpl = async () => bytesResponse(cipher)
  const [file] = extractWeixinFiles(
    {
      item_list: [
        { type: 4, file_item: { file_name: '笔记.txt', len: String(plain.length), aeskey: key.toString('hex'), media: { encrypt_query_param: 'Q' } } },
      ],
    },
    { fetchImpl },
  )
  assert.equal(file.name, '笔记.txt')
  assert.equal(file.size, plain.length)
  assert.deepEqual(await file.load(), plain)
  await assert.rejects(file.load({ maxBytes: 1 }), { code: 'media-too-large' })

  const [bad] = extractWeixinFiles(
    { item_list: [{ type: 4, file_item: { aeskey: key.toString('hex'), media: { encrypt_query_param: 'Q' } } }] },
    {
      fetchImpl: async () => bytesResponse(Buffer.from('not-a-multiple-of-16')),
    },
  )
  assert.equal(bad.name, 'file')
  await assert.rejects(bad.load(), { code: 'invalid-media-ciphertext' })

  const [evil] = extractWeixinImages(
    { item_list: [{ type: 2, image_item: { aeskey: key.toString('hex'), media: { full_url: 'https://evil.example.com/c2c/x' } } }] },
    { fetchImpl },
  )
  await assert.rejects(evil.load({}), { code: 'untrusted-media-url' })
})

test('extractWeixinText 取文字，也取语音转写文字', () => {
  assert.equal(extractWeixinText({ item_list: [{ type: 1, text_item: { text: '  你好 ' } }] }), '你好')
  assert.equal(extractWeixinText({ item_list: [{ type: 3, voice_item: { text: '语音转的字' } }] }), '语音转的字')
  assert.equal(extractWeixinText({ item_list: [{ type: 2, image_item: {} }] }), null)
})

test('引用回复解析：文字、附件、无引用、不可用', () => {
  const quoted = extractWeixinReplyReference({
    item_list: [{ type: 1, text_item: { text: '好的' }, ref_msg: { message_item: { type: 1, msg_id: 12345, text_item: { text: '被引用的原文' } } } }],
  })
  assert.deepEqual(quoted, { messageId: '12345', content: '被引用的原文' })
  assert.deepEqual(extractWeixinReplyReference({ item_list: [{ ref_msg: { message_item: { type: 4, file_item: { file_name: 'a.zip' } } } }] }), {
    attachments: [{ kind: 'file', name: 'a.zip' }],
  })
  assert.equal(extractWeixinReplyReference({ item_list: [{ type: 1, text_item: { text: 'x' } }] }), null)
  assert.deepEqual(extractWeixinReplyReference({ item_list: [{ ref_msg: { message_item: { type: 99 } } }] }), { unavailableReason: 'unsupported' })
  assert.equal(extractWeixinReplyReference({ item_list: [{ ref_msg: { title: '标题引用' } }] }).content, '标题引用')
})

test('orderWeixinMessages 按 seq 排序，缺字段保持原序', () => {
  assert.deepEqual(
    orderWeixinMessages([
      { seq: 2, a: 'b' },
      { seq: 1, a: 'a' },
    ]).map((m) => m.a),
    ['a', 'b'],
  )
  assert.deepEqual(
    orderWeixinMessages([{ seq: 2, a: 'b' }, { a: 'a' }]).map((m) => m.a),
    ['b', 'a'],
  )
  assert.deepEqual(orderWeixinMessages(undefined), [])
})

test('WeixinApiError 保留 code / providerCode / status', () => {
  const e = new WeixinApiError('x', 'm', { providerCode: '-1', status: 500 })
  assert.equal(e.code, 'x')
  assert.equal(e.providerCode, '-1')
  assert.equal(e.status, 500)
})

test('CDN 上传重试：5xx 与网络错误最多试 2 次；超时、4xx、响应不完整都不重试', async () => {
  const bytes = Buffer.from('zip-bytes')
  const send = (api) => api.sendFile({ baseUrl: BASE, token: 't', toUserId: 'u', file: { fileName: 'a.zip', bytes } })
  const uploads = (calls) => calls.filter((c) => c.url.includes('/c2c/upload')).length

  let { api, calls } = makeApi((url) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
    return bytesResponse(Buffer.alloc(0), { status: 500 })
  })
  await assert.rejects(send(api), (e) => e.code === 'upload-failed' && /HTTP 500/.test(e.message))
  assert.equal(uploads(calls), 2)

  ;({ api, calls } = makeApi((url, _init, n) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
    if (url.includes('/c2c/upload')) {
      if (n === 2) throw new TypeError('fetch failed')
      return bytesResponse(Buffer.alloc(0), { headers: { 'x-encrypted-param': 'P' } })
    }
    return jsonResponse({ ret: 0 })
  }))
  await send(api)
  assert.equal(uploads(calls), 2, '网络错误后再试一次成功')

  ;({ api, calls } = makeApi((url) => {
    if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
    return bytesResponse(Buffer.alloc(0))
  }))
  await assert.rejects(send(api), { code: 'invalid-upload-response' })
  assert.equal(uploads(calls), 1)

  const pending = []
  const timers = {
    setTimeout: (fn) => {
      pending.push(fn)
      return pending.length
    },
    clearTimeout: () => {},
  }
  ;({ api, calls } = makeApi(
    (url, init) => {
      if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        setImmediate(() => pending.splice(0).forEach((fn) => fn()))
      })
    },
    { timers },
  ))
  await assert.rejects(send(api), { code: 'upload-timeout' })
  assert.equal(uploads(calls), 1, '超时不重试')
})

test('CDN 上传按进度判超时：每传出一块就重新计时 60 秒，传得慢但一直有进展不算超时', async () => {
  const plain = Buffer.alloc(64 * 1024 * 5, 7)
  const armed = []
  const timers = {
    setTimeout: (fn, ms) => {
      armed.push(ms)
      return armed.length
    },
    clearTimeout: () => {},
  }
  let chunks = 0
  const { api } = makeApi(
    async (url, init) => {
      if (url.endsWith('getuploadurl')) return jsonResponse({ ret: 0, upload_param: 'UP' })
      if (url.includes('/c2c/upload')) {
        for await (const _chunk of init.body) chunks += 1
        return bytesResponse(Buffer.alloc(0), { headers: { 'x-encrypted-param': 'P' } })
      }
      return jsonResponse({ ret: 0 })
    },
    { timers },
  )
  await api.sendFile({ baseUrl: BASE, token: 't', toUserId: 'u', file: { fileName: 'big.bin', bytes: plain } })
  assert.ok(chunks >= 5, `分块上传（${chunks} 块）`)
  const idle = armed.filter((ms) => ms === 60_000).length
  assert.ok(idle > chunks, `每块重新计时（${idle} 次）`)
})

test('64 位消息和引用 ID 不损失精度，拒绝非默认端口、后缀伪装和跨站重定向', async () => {
  const { api, calls } = makeApi(
    () => new Response('{"msgs":[{"message_id":8000000000000000001,"item_list":[{"ref_msg":{"message_item":{"msg_id":8000000000000000002}}}]}]}'),
  )
  const [message] = (await api.getUpdates({ baseUrl: BASE, token: 'test-token' })).msgs
  assert.equal(message.message_id, '8000000000000000001')
  assert.equal(extractWeixinReplyReference(message).messageId, '8000000000000000002')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(normalizeWeixinApiBaseUrl('https://user:pw@a.wechat.com/api?p=1#h'), 'https://a.wechat.com/api/')
  for (const url of ['https://weixin.qq.com.example.org', 'https://a.wechat.com:8443', 'https://badwechat.com']) {
    assert.throws(() => normalizeWeixinApiBaseUrl(url), { code: 'untrusted-base-url' })
  }
})

test('未声明长度的超限下载在流中止，取消后续读取', async () => {
  let cancelled = false
  const [image] = extractWeixinImages(
    { item_list: [{ image_item: { aeskey: 'ab'.repeat(16), media: { encrypt_query_param: 'param' } } }] },
    {
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(Buffer.alloc(32))
            },
            cancel() {
              cancelled = true
            },
          }),
        ),
    },
  )
  await assert.rejects(image.load({ maxBytes: 1 }), { code: 'media-too-large' })
  assert.equal(cancelled, true)
})

test('请求头、平台错误码、原文和解析异常里的令牌不会随错误返回', async () => {
  const token = 'test-SENSITIVE-token'
  const contextToken = 'test-SENSITIVE-ctx'
  for (const handler of [
    () => {
      throw new Error(token)
    },
    () => new Response('bad json ' + token),
    () => Response.json({ errcode: token, errmsg: `Bearer ${token} ${contextToken}` }),
  ]) {
    const { api } = makeApi(handler)
    await assert.rejects(api.sendText({ baseUrl: BASE, token, contextToken, toUserId: 'owner', text: 'x' }), (e) => {
      assert.doesNotMatch(e.stack + JSON.stringify(e), /SENSITIVE/)
      assert.equal(e.cause, undefined)
      return true
    })
  }
})
