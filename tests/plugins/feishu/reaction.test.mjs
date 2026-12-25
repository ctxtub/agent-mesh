// provenance: synthetic — 假飞书开放平台与合成消息；表情接口的形状照官方文档写：
// 加：https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
// 删：https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete
// 查：https://open.feishu.cn/document/server-docs/im-v1/message-reaction/list
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createFeishuChannel } from '../../../packages/channel/channel-feishu/lib/inbound.js'
import {
  APP_ID,
  APP_SECRET,
  createFakeWebSocketClass,
  createMockFeishuServer,
  makeMessageEvent,
  OWNER_OPEN_ID,
  STRANGER_OPEN_ID,
  waitFor,
} from '../../helpers/feishu-server.mjs'
import { tmpRoot } from '../../helpers.mjs'

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
  return true
}
const gate = () => {
  let open
  const wait = new Promise((resolve) => {
    open = resolve
  })
  return { wait, open }
}

/** react(方法, 消息编号, 应答) 返回 true 表示已应答；retries 是等着重试的回调。 */
async function setup(t, { react, dir = tmpRoot(), ...deps } = {}) {
  const f = { dir, steps: [], messages: [], replied: [], reports: [], logs: [], retries: [] }
  const srv = await createMockFeishuServer({
    handle: async ({ method, url }, res) => {
      const hit = /\/messages\/([^/]+)\/(reactions|reply|resources)/.exec(url)
      if (!hit) return false
      const [, id, what] = hit
      f.steps.push(what === 'reactions' ? `${{ POST: '加', DELETE: '删', GET: '查' }[method]} ${id}` : `${what === 'reply' ? '回' : '下'} ${id}`)
      return what === 'reactions' ? ((await react?.(method, id, res, url)) ?? false) : false
    },
  })
  t.after(() => srv.close())
  const open = async () => {
    const { FakeWebSocket, instances } = createFakeWebSocketClass()
    const channel = createFeishuChannel(
      { appId: APP_ID, appSecret: APP_SECRET, ownerOpenIds: [OWNER_OPEN_ID] },
      {
        stateDir: join(dir, 'state'),
        mediaDir: join(dir, 'media'),
        origin: srv.origin,
        WebSocket: FakeWebSocket,
        now: () => Date.UTC(2026, 11, 25, 2),
        onMessage: (m) => f.messages.push(m),
        onReply: (to) => f.replied.push(to),
        alert: () => {},
        log: (level, text) => f.logs.push(`${level} ${text}`),
        report: (e) => f.reports.push(e.message),
        // 表情的重试由用例触发，其余计时照常。
        setTimeout: (fn, ms) => {
          if (![2_000, 10_000, 60_000].includes(ms)) return setTimeout(fn, ms)
          f.retries.push(fn)
          return undefined
        },
        ...deps,
      },
    )
    t.after(() => channel.close())
    channel.start()
    await waitFor(() => channel.status().state === 'connected')
    let seq = 0n
    const push = (messageId, extra = {}) => instances[0].pushEvent(makeMessageEvent({ messageId, ...extra }), ++seq)
    return { channel, push }
  }
  const state = () => JSON.parse(readFileSync(join(dir, 'state', 'feishu.json'), 'utf8'))
  return Object.assign(f, { srv, open, state, ...(await open()) })
}
const quiet = () => new Promise((resolve) => setTimeout(resolve, 60))
const to = (messageId) => ({ kind: 'feishu', ref: 'oc_chat_1', messageId })

test('收到就加、处理完去掉；重复送达、别人发的、不支持的类型都不加', async (t) => {
  const f = await setup(t)
  f.push('om_1')
  await waitFor(() => f.messages.length === 1 && f.steps.length === 1)
  const add = f.srv.calls.find((c) => c.url.endsWith('/om_1/reactions'))
  assert.deepEqual([add.method, add.body], ['POST', { reaction_type: { emoji_type: 'Typing' } }])
  f.push('om_1')
  f.push('om_x', { openId: STRANGER_OPEN_ID })
  f.push('om_sticker', { messageType: 'sticker', content: '{"file_key":"k"}' })
  await waitFor(() => f.steps.includes('回 om_sticker') && f.state().reactions?.[0].reactionId)
  assert.deepEqual(f.steps, ['加 om_1', '回 om_sticker'])
  assert.deepEqual(f.state().reactions, [{ messageId: 'om_1', reactionId: 'r_om_1' }])

  await f.channel.send(to('om_1'), '答完了')
  f.channel.finished(to('om_1'))
  f.channel.finished(to('om_1'))
  await waitFor(() => f.steps.includes('删 om_1') && !f.state().reactions)
  assert.ok(f.srv.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/om_1/reactions/r_om_1')))
  f.push('om_1')
  await quiet()
  assert.deepEqual(f.steps, ['加 om_1', '回 om_sticker', '回 om_1', '删 om_1'])
  // 表情不算插话，也不算错误。
  assert.deepEqual([f.replied.map((r) => r.messageId), f.reports], [['om_sticker'], []])
})

test('不等下载、转写和前一条：都在排队之前加上，各去各的', async (t) => {
  const hearing = gate()
  const f = await setup(t, { transcribe: async () => (await hearing.wait, '') })
  f.push('om_voice', { messageType: 'audio', content: '{"file_key":"v"}' })
  f.push('om_b')
  f.push('om_c')
  await waitFor(() => f.steps.filter((s) => s.startsWith('加')).length === 3)
  assert.equal(f.messages.length, 0)
  hearing.open()
  // 语音没转成，插件自己回一句，之后去掉。
  await waitFor(() => f.steps.includes('删 om_voice') && f.messages.length === 2)
  assert.ok(f.steps.indexOf('回 om_voice') < f.steps.indexOf('删 om_voice'))
  assert.deepEqual(
    f.messages.map((m) => m.channel.messageId),
    ['om_b', 'om_c'],
  )
  f.channel.finished(to('om_c'))
  await waitFor(() => f.steps.includes('删 om_c') && f.state().reactions?.length === 1)
  assert.ok(!f.steps.includes('删 om_b'))
  assert.deepEqual(f.state().reactions, [{ messageId: 'om_b', reactionId: 'r_om_b' }])
})

test('没有正文、助理接收时出错，也都去掉', async (t) => {
  const f = await setup(t, {
    onMessage: () => {
      throw new Error('接收出错')
    },
  })
  f.push('om_empty', { content: '{"text":""}' })
  await waitFor(() => f.steps.includes('删 om_empty'))
  f.push('om_1')
  await waitFor(() => f.steps.includes('删 om_1'))
  assert.deepEqual(f.reports, ['接收出错'])
  f.push('om_post', { messageType: 'post', content: '{"zh_cn":{"content":[[]]}}' })
  await waitFor(() => f.steps.includes('删 om_post'))
  assert.ok(f.steps.includes('回 om_post'))
})

test('加的请求还没返回就处理完了：回复不等它，返回后再删', async (t) => {
  const adding = gate()
  const f = await setup(t, { react: async (method) => (method === 'POST' && (await adding.wait), false) })
  f.push('om_slow')
  await waitFor(() => f.messages.length === 1)
  await f.channel.send(to('om_slow'), '先答了')
  f.channel.finished(to('om_slow'))
  await quiet()
  assert.deepEqual(f.steps, ['加 om_slow', '回 om_slow'])
  adding.open()
  await waitFor(() => f.steps.includes('删 om_slow'))
})

test('明确没加上：只记日志，不删，收发照常', async (t) => {
  const f = await setup(t, { react: async (_method, _id, res) => json(res, 400, { code: 231001, msg: 'reaction type is invalid.' }) })
  f.push('om_1')
  await waitFor(() => f.messages.length === 1 && f.logs.length === 1)
  assert.match(f.logs[0], /^warn 处理中的表情没加上：reaction type is invalid/)
  f.channel.finished(to('om_1'))
  await waitFor(() => !f.state().reactions)
  assert.deepEqual([f.steps, f.reports, f.channel.status().lastError], [['加 om_1'], [], undefined])
})

test('不知道加上了没有：先查出自己加的那个再删', async (t) => {
  const items = [
    { reaction_id: 'r_user', operator: { operator_id: OWNER_OPEN_ID, operator_type: 'user' } },
    { reaction_id: 'r_own', operator: { operator_id: APP_ID, operator_type: 'app' } },
  ]
  const f = await setup(t, {
    react: async (method, _id, res) => {
      if (method === 'POST') return json(res, 502, {})
      if (method === 'GET') return json(res, 200, { code: 0, data: { items } })
    },
  })
  f.push('om_1')
  await waitFor(() => f.logs.length === 1)
  f.channel.finished(to('om_1'))
  await waitFor(() => f.steps.includes('删 om_1'))
  assert.deepEqual(f.steps, ['加 om_1', '查 om_1', '删 om_1'])
  assert.ok(f.srv.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/r_own')))
})

test('删失败：临时错误和限流再试，消息撤回了就算了，没权限只记日志', async (t) => {
  const answers = [
    [502, {}],
    [400, { code: 99991400, msg: 'request trigger frequency limit' }],
  ]
  const f = await setup(t, {
    react: async (method, id, res) => {
      if (method !== 'DELETE') return
      if (id === 'om_gone') return json(res, 400, { code: 231003, msg: 'The message is not found' })
      if (id === 'om_denied') return json(res, 400, { code: 99991672, msg: 'Access denied' })
      const next = answers.shift()
      return next && json(res, ...next)
    },
  })
  for (const id of ['om_retry', 'om_gone', 'om_denied']) f.push(id)
  await waitFor(() => f.messages.length === 3)
  f.channel.finished(to('om_retry'))
  for (let n = 1; n <= 2; n++) {
    await waitFor(() => f.retries.length === n)
    f.retries[n - 1]()
  }
  await waitFor(() => f.steps.filter((s) => s === '删 om_retry').length === 3)
  f.channel.finished(to('om_gone'))
  f.channel.finished(to('om_denied'))
  await waitFor(() => !f.state().reactions)
  assert.deepEqual(f.logs, ['warn 处理中的表情没去掉：Access denied'])
})

test('重启时没去掉的，连上之后补删；没记下编号的先查', async (t) => {
  let down = true
  const f = await setup(t, { react: async (method, _id, res) => down && method === 'DELETE' && json(res, 502, {}) })
  f.push('om_1')
  f.push('om_2')
  await waitFor(() => f.messages.length === 2 && f.state().reactions?.every((r) => r.reactionId))
  f.channel.finished(to('om_2'))
  await waitFor(() => f.retries.length === 1)
  const started = Date.now()
  await f.channel.close()
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual(
    f.state().reactions.map((r) => r.messageId),
    ['om_1', 'om_2'],
  )
  down = false
  f.steps.length = 0
  await f.open()
  await waitFor(() => f.steps.length === 2 && !f.state().reactions)
  assert.deepEqual(f.steps.toSorted(), ['删 om_1', '删 om_2'])
  assert.deepEqual(f.state().seenMessageIds, ['om_1', 'om_2'])
})

test('关闭时表情请求卡住，最多等 3 秒', async (t) => {
  const stuck = gate()
  t.after(stuck.open)
  const f = await setup(t, {
    react: async () => (await stuck.wait, false),
    setTimeout: (fn, ms) => setTimeout(fn, ms === 3_000 ? 30 : ms),
  })
  f.push('om_1')
  await waitFor(() => f.messages.length === 1 && f.steps.length === 1)
  const started = Date.now()
  await f.channel.close()
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual(f.state().reactions, [{ messageId: 'om_1' }])
})
