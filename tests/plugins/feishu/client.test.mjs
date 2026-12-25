import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { FeishuClient } from '../../../packages/channel/channel-feishu/lib/client.js'

const APP_ID = 'cli_test'
const SECRET = 'test-app-secret'
const TOKEN = 'test-tenant-token'
const AUTH_URL = 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal'
const SEND_URL = 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id'
const CHAT_ID = 'oc_test'
const message = { chatId: CHAT_ID, text: '测试 **加粗**\n第二行', format: 'plain' }
const sent = { status: 'sent' }

function tokenResponse(value = TOKEN, expire = 7200) {
  return Response.json({ code: 0, msg: 'success', tenant_access_token: value, expire })
}

function messageResponse() {
  return Response.json({ code: 0, msg: 'success', data: { message_id: 'om_test' } })
}

function clientWith(fetch, { appSecret = 'env:FEISHU_TEST_SECRET', ...options } = {}) {
  return new FeishuClient({ appId: APP_ID, appSecret }, { fetch, env: { FEISHU_TEST_SECRET: SECRET }, ...options })
}

test('原样文字发文本消息，Markdown 发富文本的 md 标签', async () => {
  const requests = []
  const client = clientWith(async (url, init) => {
    requests.push({ url, method: init.method, headers: new Headers(init.headers), body: JSON.parse(init.body), redirect: init.redirect })
    return url === AUTH_URL ? tokenResponse() : messageResponse()
  })

  assert.deepEqual(await client.send(message), sent)
  assert.deepEqual(await client.send({ ...message, format: 'markdown' }), sent)
  assert.deepEqual(
    requests.map(({ url }) => url),
    [AUTH_URL, SEND_URL, SEND_URL],
  )
  for (const { method, headers, redirect } of requests) {
    assert.equal(method, 'POST')
    assert.equal(headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(redirect, 'error')
  }

  const [auth, plain, markdown] = requests
  assert.equal(auth.headers.has('authorization'), false)
  assert.deepEqual(auth.body, { app_id: APP_ID, app_secret: SECRET })
  for (const request of [plain, markdown]) {
    assert.equal(request.headers.get('authorization'), `Bearer ${TOKEN}`)
    assert.equal(request.body.receive_id, CHAT_ID)
    assert.equal(typeof request.body.content, 'string')
  }
  assert.equal(plain.body.msg_type, 'text')
  assert.deepEqual(JSON.parse(plain.body.content), { text: message.text })
  assert.equal(markdown.body.msg_type, 'post')
  assert.deepEqual(JSON.parse(markdown.body.content), { zh_cn: { content: [[{ tag: 'md', text: message.text }]] } })
})

test('Markdown 里表示范围的 ~ 换成 ～，代码、网址、路径和删除线不动', async () => {
  const shown = async (text, format = 'markdown') => {
    let body
    const client = clientWith(async (url, init) => {
      if (url === AUTH_URL) return tokenResponse()
      body = JSON.parse(JSON.parse(init.body).content)
      return messageResponse()
    })
    await client.send({ chatId: CHAT_ID, text, format })
    return format === 'plain' ? body.text : body.zh_cn.content[0][0].text
  }
  assert.equal(await shown('明天 6~11 度，后天 3~4 度'), '明天 6～11 度，后天 3～4 度')
  for (const text of ['`6~11`', '```sh\ncp a~b c~d\n```', 'https://example.com/a~b', '~/.config/a 和 ~/.config/b', '~~删掉~~', '约 ~5 分钟'])
    assert.equal(await shown(text), text)
  assert.equal(await shown('6~11', 'plain'), '6~11')
})

test('超长正文分段发，有一段失败就停；已经发出过一段的，整条算结果不确定', async () => {
  const chunks = []
  const client = clientWith(async (url, init) => {
    if (url === AUTH_URL) return tokenResponse()
    chunks.push(JSON.parse(JSON.parse(init.body).content).text)
    return chunks.length === 2 ? Response.json({ code: 230002, msg: '不行' }) : messageResponse()
  })
  assert.deepEqual(await client.send({ chatId: CHAT_ID, text: 'A'.repeat(9000), format: 'plain' }), { status: 'unknown', error: '不行' })
  assert.deepEqual(
    chunks.map((c) => c.length),
    [4000, 4000],
  )
})

test('reuses the token until exactly five minutes before expiry and shares concurrent refreshes', async () => {
  let now = 1000
  let exchanges = 0
  const sentWith = []
  const client = clientWith(
    async (url, init) => {
      if (url === AUTH_URL) return tokenResponse(`token-${++exchanges}`, 900)
      sentWith.push(new Headers(init.headers).get('authorization'))
      return messageResponse()
    },
    { now: () => now },
  )

  assert.deepEqual(await Promise.all([client.send(message), client.send(message)]), [sent, sent])
  now += 599_999
  assert.deepEqual(await client.send(message), sent)
  assert.equal(exchanges, 1)
  now += 1
  assert.deepEqual(await Promise.all([client.send(message), client.send(message)]), [sent, sent])
  assert.equal(exchanges, 2)
  assert.deepEqual(sentWith, ['Bearer token-1', 'Bearer token-1', 'Bearer token-1', 'Bearer token-2', 'Bearer token-2'])
})

test('resolves appSecret from an envfile reference', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mesh-test-feishu-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'test.env')
  await writeFile(path, `export FEISHU_TEST_SECRET="${SECRET}"\n`)
  const authBodies = []
  const client = clientWith(
    async (url, { body }) => {
      if (url !== AUTH_URL) return messageResponse()
      authBodies.push(JSON.parse(body))
      return tokenResponse()
    },
    { appSecret: `envfile:${path}#FEISHU_TEST_SECRET` },
  )

  assert.deepEqual(await client.send(message), sent)
  assert.deepEqual(authBodies, [{ app_id: APP_ID, app_secret: SECRET }])
})

test('rejects literal, invalid and unresolved secret references without fetching or echoing input', async () => {
  for (const appSecret of [SECRET, 'envfile:relative-file#SECRET', 'env:MISSING']) {
    let calls = 0
    const result = await clientWith(
      async () => {
        calls += 1
      },
      { appSecret },
    ).send(message)
    assert.equal(calls, 0)
    assert.equal(result.status, 'failed')
    assert.equal(result.error.includes(appSecret), false)
  }
})

const rejectionCases = [
  ['HTTP 400 with code zero', () => Response.json({ code: 0, msg: 'HTTP 原话' }, { status: 400 }), 'failed', 'HTTP 原话'],
  ['HTTP 403 with text', () => new Response('权限不足', { status: 403 }), 'failed', '权限不足'],
  ['nonzero business code', () => Response.json({ code: 230002, msg: '业务原话' }), 'failed', '业务原话'],
  ['HTTP 503 with nonzero code', () => Response.json({ code: 1, msg: '服务不可用' }, { status: 503 }), 'unknown', 'HTTP 503'],
  [
    'network failure',
    () => {
      throw new Error(`network: ${SECRET} ${TOKEN}`)
    },
    'unknown',
    '飞书请求失败',
  ],
  ['timeout', ({ signal }) => setTimeout(1000, undefined, { signal }), 'unknown', '飞书请求超时'],
  ['missing business code', () => Response.json({}), 'unknown', '飞书响应缺少有效业务码'],
]

for (const stage of ['token', 'send']) {
  for (const [label, reject, status, error] of rejectionCases) {
    test(`${stage}: ${label} returns ${stage === 'token' ? 'failed' : status} without retry`, async () => {
      const urls = []
      const client = clientWith(
        async (url, init) => {
          urls.push(url)
          if (stage === 'send' && url === AUTH_URL) return tokenResponse()
          return reject(init)
        },
        label === 'timeout' ? { timeoutMs: 5 } : {},
      )

      // 令牌没拿到，消息肯定没发出去。
      assert.deepEqual(await client.send(message), { status: stage === 'token' ? 'failed' : status, error })
      assert.deepEqual(urls, stage === 'token' ? [AUTH_URL] : [AUTH_URL, SEND_URL])
    })
  }
}

test('连接没建立的算没发出去，连上之后断开的算不确定', async (t) => {
  const listen = async (onData) => {
    const server = createServer((socket) => socket.on('error', () => {}).once('data', () => onData(socket)))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return server
  }
  const closed = await listen(() => {})
  const { port } = closed.address()
  await new Promise((resolve) => closed.close(resolve))
  const dropping = await listen((socket) => socket.destroy())
  t.after(() => dropping.close())
  for (const [origin, status] of [
    [`http://127.0.0.1:${port}`, 'failed'],
    [`http://localhost:${port}`, 'failed'],
    [`https://127.0.0.1:${dropping.address().port}`, 'failed'],
    [`http://127.0.0.1:${dropping.address().port}`, 'unknown'],
  ]) {
    const client = clientWith(async (url, init) => (url === AUTH_URL ? tokenResponse() : fetch(origin, init)))
    assert.deepEqual(await client.send(message), { status, error: '飞书请求失败' }, origin)
  }
})

test('redacts appSecret and tokens before truncating Feishu rejection text to 300 characters', async () => {
  const prefix = '原'.repeat(290)
  const stageErrors = [
    { code: 1, msg: `${prefix}${SECRET} ${TOKEN}`, tenant_access_token: TOKEN },
    { code: 1, msg: `${SECRET} Bearer ${TOKEN} 被拒绝` },
  ]
  const authFailure = clientWith(async () => Response.json(stageErrors[0]))
  const sendFailure = clientWith(async (url) => (url === AUTH_URL ? tokenResponse() : Response.json(stageErrors[1])))
  assert.deepEqual(await authFailure.send(message), { status: 'failed', error: prefix + '[REDACTED]' })
  assert.deepEqual(await sendFailure.send(message), { status: 'failed', error: '[REDACTED] Bearer [REDACTED] 被拒绝' })
})

test('a failed refresh does not send with the old token and a later call can acquire a fresh token', async () => {
  let now = 0
  const urls = []
  let exchanges = 0
  const client = clientWith(
    async (url) => {
      urls.push(url)
      if (url !== AUTH_URL) return messageResponse()
      if (++exchanges === 2) return Response.json({ code: 1, msg: `已拒绝旧 token ${TOKEN}` })
      return tokenResponse(exchanges === 1 ? TOKEN : 'fresh-token', 600)
    },
    { now: () => now },
  )

  assert.deepEqual(await client.send(message), sent)
  now = 300_000
  assert.deepEqual(await client.send(message), { status: 'failed', error: '已拒绝旧 token [REDACTED]' })
  assert.deepEqual(await client.send(message), sent)
  assert.deepEqual(urls, [AUTH_URL, SEND_URL, AUTH_URL, AUTH_URL, SEND_URL])
})

test('文件跟在正文后面逐个发，没发成的在会话里写明，结果记为不确定；正文没发出去就不发文件', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mesh-feishu-files-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const [pdf, png, missing] = ['周报.pdf', '图.png', '没有.pdf'].map((name) => join(dir, name))
  await writeFile(pdf, '%PDF-1.4')
  await writeFile(png, Buffer.from('89504e470d0a1a0a', 'hex'))
  let posted
  let refuse = false
  const client = clientWith(async (url, init) => {
    if (url === AUTH_URL) return tokenResponse()
    if (url !== SEND_URL) {
      const kind = url.endsWith('/images') ? 'image' : 'file'
      return Response.json({ code: 0, msg: 'success', data: { [`${kind}_key`]: `${kind}:${init.body.get(kind).name}` } })
    }
    if (refuse) return Response.json({ code: 230001, msg: '不行' })
    const { receive_id, msg_type, content } = JSON.parse(init.body)
    assert.equal(receive_id, CHAT_ID)
    posted.push([msg_type, JSON.parse(content)])
    return messageResponse()
  })
  const send = async (files) => {
    posted = []
    return client.send({ chatId: CHAT_ID, text: '周报', format: 'plain', files })
  }
  const text = ['text', { text: '周报' }]
  assert.deepEqual(await send([pdf, png]), sent)
  assert.deepEqual(posted, [text, ['file', { file_key: 'file:周报.pdf' }], ['image', { image_key: 'image:图.png' }]])

  const lost = await send([missing, pdf])
  assert.equal(lost.status, 'unknown')
  assert.match(lost.error, /^有文件没发成：\n.*没有\.pdf：/)
  assert.deepEqual(posted, [text, ['file', { file_key: 'file:周报.pdf' }], ['text', { text: lost.error }]])

  refuse = true
  assert.equal((await send([pdf])).status, 'failed')
  assert.deepEqual(posted, [])
})
