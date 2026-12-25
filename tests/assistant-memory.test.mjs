// provenance: synthetic — 本地 HTTP MCP 按 Hindsight recall 的实际结构返回合成正文。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { AssistantMemory } from '../packages/assistant/assistant/lib/memory.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const config = (memory) => validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), memory } }, { role: 'primary' }).assistant
async function fixture(t, options = {}) {
  const calls = [],
    audit = [],
    seen = [],
    names = [],
    closed = []
  const server = createServer(async (req, res) => {
    const session = req.headers['mcp-session-id']
    if (req.method === 'DELETE') {
      closed.push(session)
      return res.writeHead(204).end()
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    const json = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') {
      res.setHeader('mcp-session-id', 'private-session')
      return json({ protocolVersion: '2025-06-18' })
    }
    assert.equal(session, 'private-session')
    assert.equal(req.headers['mcp-protocol-version'], '2025-06-18')
    if (method === 'notifications/initialized') return res.writeHead(202).end()
    assert.equal(method, 'tools/call')
    calls.push(params)
    const { query } = params.arguments
    if (query === 'timeout') return
    if (query === 'error') return res.writeHead(500).end('private-token')
    if (params.name === 'retain') {
      await options.gate?.promise
      return json({ isError: options.fail, content: [{ type: 'text', text: 'private-token' }] })
    }
    const results = query === 'empty' ? [] : [{ text: '资料一', metadata: { token: 'private-token' }, id: 'private-id' }, { text: '资料二' }]
    const result = { content: [{ type: 'text', text: JSON.stringify({ results, trace: null, entities: null, chunks: null }) }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const definition = { transport: 'http', auth: 'none', url: 'http://127.0.0.1:' + server.address().port }
  const signal = new AbortController().signal
  const settings = config({ enabled: true, mcp: 'custom', maxTokens: 321, recallBudget: 'high', ...options.memory })
  const memory = new AssistantMemory({
    version: 'test',
    config: settings.memory,
    signal,
    log: (level, text) => audit.push([level, text]),
    definition: async (name) => {
      names.push(name)
      return definition
    },
  })
  const store = new Store(':memory:')
  const a = new Assistant({
    memory,
    ...recordPorts(store),
    signal,
    config: settings,
    stateDir: tmpRoot(),
    now: () => Date.parse('2026-12-18T16:01:00Z'),
    brain: createScriptedBrain(async (messages) => {
      seen.push(structuredClone(messages))
      return { content: messages.at(-1).content.endsWith('empty') ? '' : '答复', toolCalls: [] }
    }),
  })
  t.after(async () => {
    options.gate?.resolve()
    await memory.idle()
    store.close()
    server.close()
    server.closeAllConnections()
  })
  return { a, memory, seen, names, definition, calls, audit, closed }
}
test('按需召回不自动注入，回写不阻塞下一轮，回流和空答复不写', async (t) => {
  const gate = Promise.withResolvers()
  const { a, memory, seen, names, calls, audit, closed } = await fixture(t, { gate })
  a.turn('原话')
  await a.idle()
  a.turn('empty')
  await a.idle()
  await a.run({ id: 'flow', input: '任务完成', items: [] })
  assert.equal(seen[0].at(-1).role, 'user')
  assert.match(seen[0].at(-1).content, /原话$/)
  assert.doesNotMatch(JSON.stringify(seen), /资料一|<relevant_memories>/)
  assert.match(JSON.stringify(seen[0]), /按需调用 mcp__hindsight__recall/, '启用记忆时提示词才提这个工具')
  assert.doesNotMatch(JSON.stringify(seen), /private/)
  assert.doesNotMatch(JSON.stringify(seen.slice(1)), /资料一/)
  assert.equal(audit.filter(([, text]) => text.startsWith('记住')).length, 0)
  gate.resolve()
  await memory.idle()
  assert.deepEqual(names, ['custom'])
  assert.deepEqual(
    calls.filter((c) => c.name === 'recall').map((c) => c.arguments),
    [],
  )
  assert.deepEqual(
    calls.filter((c) => c.name === 'retain'),
    [
      {
        name: 'retain',
        arguments: {
          content: '用户：原话\n助理：答复',
          document_id: 'assistant-conversation:main:2026-12-19',
          update_mode: 'append',
          context: 'Mesh 助理主会话，user 是人类用户本人，assistant 是助理',
          tags: ['scope:assistant', 'source:mesh-assistant'],
        },
      },
    ],
  )
  assert.deepEqual(closed, Array(1).fill('private-session'))
  assert.equal(audit.length, 1)
  assert.match(audit[0].join(' '), /^info 记住完成，用时 \d+ 毫秒$/)
  assert.doesNotMatch(JSON.stringify(audit), /原话|资料一|答复|private/)
})
test('超时、HTTP 错误和工具报错只记无内容诊断', async (t) => {
  const { a, memory, seen, audit } = await fixture(t, { fail: true, memory: { timeoutMs: 200 } })
  for (const query of ['timeout', 'error']) await a.run({ id: query, input: query })
  await memory.idle()
  assert.equal(seen.length, 2)
  assert.equal(a.history().turns.at(-1).reply, '答复')
  assert.doesNotMatch(JSON.stringify(seen), /<relevant_memories>/)
  assert.equal(audit.length, 2)
  assert.ok(audit.every(([level, text]) => level === 'warn' && text.startsWith('记住失败：记忆服务不可用或返回错误')))
  assert.doesNotMatch(JSON.stringify(audit), /private|timeout|error|答复/)
})
test('默认关闭，未配置、非 HTTP 或需要认证均跳过', async () => {
  assert.deepEqual(config({}).memory, { enabled: false, mcp: 'hindsight', maxTokens: 1500, timeoutMs: 5000, recallBudget: 'low' })
  for (const memory of [{ mcp: '../bad' }, { timeoutMs: 0 }, { maxTokens: -1 }]) assert.throws(() => config(memory))
  let reads = 0
  for (const def of [null, undefined, { transport: 'stdio', auth: 'none' }, { transport: 'http', auth: 'env' }]) {
    const m = new AssistantMemory({
      config: config({ enabled: def !== null }).memory,
      signal: new AbortController().signal,
      version: 'test',
      definition: async () => {
        reads++
        return def
      },
      log: () => {},
    })
    assert.equal(await m.recall('query'), undefined)
    m.retain('day', 'query', 'reply')
    await m.idle()
  }
  assert.equal(reads, 6)
})

test('语音和文字的用户工具表共用记忆端口，沿用固定预算、追加目标与 MCP 权限', async (t) => {
  const { a, calls, audit, definition } = await fixture(t)
  const tools = a.ledger.tools(true, () => {}, 'user')
  const recall = 'mcp__hindsight__recall',
    retain = 'mcp__hindsight__retain'
  for (const origin of ['backflow', 'schedule', 'patrol']) {
    const quiet = a.ledger.tools(false, () => {}, origin)
    assert.ok(!quiet.has(recall) && !quiet.has(retain))
  }
  assert.match(await tools.get(recall).run('{"query":"偏好"}'), /资料一/)
  await assert.rejects(tools.get(retain).run('{"content":"偏好","document_id":"other"}'))
  assert.equal(await tools.get(retain).run('{"content":"偏好"}'), '已记下')
  assert.deepEqual(calls[0].arguments, { query: '偏好', budget: 'high', max_tokens: 321 })
  assert.equal(calls[1].arguments.document_id, 'assistant-conversation:main:2026-12-19')
  assert.equal(calls[1].arguments.update_mode, 'append')
  assert.equal(calls[1].arguments.content, '偏好')
  definition.tools = { deny: ['retain'] }
  assert.ok((await tools.get(retain).run('{"content":"第二条"}')).error)
  assert.equal(calls.length, 2)
  assert.doesNotMatch(JSON.stringify(audit), /偏好|第二条/)
})
