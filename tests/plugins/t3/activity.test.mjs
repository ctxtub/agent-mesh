// provenance: synthetic — T3 activity item/page shape observed with read-only session MCP.
// External OAuth field-level replay is verified separately.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ActivityCollector } from '../../../packages/adapter/adapter-t3/lib/activity.js'
import { activityDisplay } from '../../../packages/adapter/adapter-t3/lib/display.js'

const target = { t3ProjectId: 'project', t3InstanceId: 'instance', runtimeMode: 'auto' }
const receipt = { runtimeSessionId: 'thread', runtimeTurnId: 'run', reference: { messageId: 'accepted' } }
const thread = { threadId: 'thread', projectId: 'project', providerInstanceId: 'instance', runtimeMode: 'auto' }
const ts = '2026-11-29T00:00:00Z'
const later = '2026-11-29T00:00:01Z'
const signal = () => new AbortController().signal
const item = (position, type, fields = {}) => ({
  itemId: 'item-' + position,
  position,
  type,
  runId: 'run',
  sourceThreadId: 'thread',
  visibility: 'local',
  createdBy: type === 'assistant_message' ? 'agent' : null,
  creationSource: 'provider',
  updatedAt: ts,
  status: 'completed',
  text: null,
  title: null,
  nextTextOffset: null,
  textTruncated: false,
  ...fields,
})

function host(items, options = {}) {
  const calls = []
  const client = {
    async call(name, args) {
      assert.equal(name, 't3_thread_read')
      assert.equal(args.threadId, receipt.runtimeSessionId)
      assert.equal(args.view, 'activity')
      calls.push(args)
      await options.before?.(args)
      const selected = items.filter((row) => (args.itemId ? row.itemId === args.itemId : row.position > args.afterPosition))
      const rows = selected.slice(0, args.limit).map((row) => {
        if (typeof row.text !== 'string') return row
        const offset = args.textOffset ?? 0
        const end = offset + args.maxCharsPerItem
        return { ...row, text: row.text.slice(offset, end), textTruncated: end < row.text.length, nextTextOffset: end < row.text.length ? end : null }
      })
      return {
        thread: options.thread ?? thread,
        recentRuns: [],
        items: rows.reverse(),
        nextPosition: options.nextPosition ?? rows[0]?.position ?? null,
        hasMore: selected.length > rows.length,
      }
    },
  }
  return { client, calls }
}

test('incremental pages, overlap, point reads and stable raw/display projections', async (t) => {
  const current = 'known-current-credential'
  const retired = 'known-retired-credential'
  const text = '甲'.repeat(990) + current + '乙'.repeat(1050)
  const items = [
    item(0, 'user_message', { messageId: 'accepted', creationSource: 'mcp', text: 'PRIVATE-PROMPT' }),
    item(1, 'assistant_message', { text }),
    item(2, 'command_execution', { status: 'running', text: '$ pwd\nPRIVATE-COMMAND-OUTPUT', title: 'PRIVATE-ARGS' }),
    item(3, 'dynamic_tool', { toolName: 'mcp__example__read', arguments: 'PRIVATE-PARAM', output: 'PRIVATE-OUTPUT' }),
    item(4, 'approval_request', { status: 'pending', text: 'PRIVATE-APPROVAL' }),
    item(5, 'reasoning', { text: 'PRIVATE-THOUGHT' }),
    item(6, 'assistant_message', { text: 'PRIVATE-CHILD', subagentId: 'child' }),
    item(7, 'assistant_message', { text: 'PRIVATE-FOREIGN', senderThreadId: 'foreign' }),
    item(8, 'assistant_message', { text: 'PRIVATE-OTHER-RUN', runId: 'other' }),
    item(9, 'assistant_message', { text: 'PRIVATE-INHERITED', visibility: 'inherited' }),
    item(10, 'error', { status: 'failed', text: 'Host failure ' + retired }),
  ]
  const { client, calls } = host(items)
  const rows = []
  const collector = new ActivityCollector('execution', receipt)
  const started = performance.now()
  const collect = (status, now, finalItem) =>
    collector.collect(client, target, status, signal(), [current, retired], (row) => rows.push(row), { now, finalItem })
  await collect('running', 0)
  await collect('running', 100)
  assert.equal(calls.length, 2)
  assert.deepEqual(
    calls.map((call) => call.afterPosition ?? call.textOffset),
    [-1, 1000],
  )
  const message = rows.find((row) => row.type === 'assistant/message')
  assert.equal(message.display.text, text.replace(current, '[REDACTED]'))
  assert.equal(collector.waiting, true)
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-|known-(current|retired)|item-\d/)
  assert.equal(rows.find((row) => row.type === 'error').display.message, 'Host failure [REDACTED]')
  assert.equal(rows.find((row) => row.type === 'tool/call').display.title, '命令执行')
  assert.equal(rows.find((row) => row.type === 'tool/call').display.arg, 'pwd')
  assert.equal(rows.find((row) => row.type === 'tool/result').display.output, null)
  assert.ok(rows.some((row) => row.display.name === 'mcp__example__read'))
  const command = rows.find((row) => row.type === 'tool/call').id

  Object.assign(items[2], { status: 'failed', updatedAt: later })
  Object.assign(items[4], { status: 'completed', updatedAt: later })
  await collect('running', 4000)
  assert.equal(collector.waiting, false)
  assert.equal(rows.filter((row) => row.id === command && row.type === 'tool/call').length, 1)
  assert.deepEqual(
    rows.filter((row) => row.id === command && row.type === 'tool/result').map((row) => row.display.status),
    ['running', 'failed'],
  )

  Object.assign(items[2], { status: 'completed', updatedAt: ts }) // stale update during terminal sweep
  const before = rows.length
  await collect('completed', 4100, 'item-1')
  assert.equal(rows.length, before)
  for (const { display, ...row } of rows) assert.deepEqual(activityDisplay(row), display)
  t.diagnostic(
    `synthetic single run: ${calls.length} read requests (including offsets and terminal), ${rows.length} events, ${Buffer.byteLength(rows.map((row) => JSON.stringify(row)).join('\n'))} bytes, ${(performance.now() - started).toFixed(1)} ms in-memory`,
  )
})

test('collects activity across runtime modes and rejects mismatched project or instance ownership', async () => {
  const rows = [item(1, 'assistant_message', { text: 'own run text' })]
  const read = (patch) => host(rows, { thread: { ...thread, ...patch } }).client
  const collect = async (patch) => {
    const seen = []
    const diagnostics = []
    await new ActivityCollector('execution', receipt).collect(read(patch), target, 'completed', signal(), [], (row) => seen.push(row), {
      diagnose: (error) => diagnostics.push(error.message),
    })
    return { seen, diagnostics }
  }

  const changed = await collect({ runtimeMode: 'full-access' })
  assert.deepEqual(
    changed.seen.map((row) => row.display.text),
    ['own run text'],
  )
  assert.deepEqual(changed.diagnostics, [])
  for (const patch of [{ projectId: 'other-project' }, { providerInstanceId: 'other-instance' }]) {
    const mismatch = await collect(patch)
    assert.deepEqual(mismatch.seen, [])
    assert.equal(mismatch.diagnostics.length, 1)
  }
})

test('OAuth dynamic tools use a complete top-level name and exclude argument and output text', async () => {
  const payloads = [
    { text: '{"toolName":"mcp__agent_mesh__agent_mesh_agents_list","input":{},"output":"PRIVATE-OUTPUT"}' },
    { text: '{"toolName":"agent_mesh.agent_mesh_agents_list","input":{"value":"PRIVATE-INPUT', textTruncated: true },
    { text: '{"input":{"toolName":"spoofed"},"output":"PRIVATE-OUTPUT"}' },
    { text: '{"toolName":"unterminated', textTruncated: true },
    { text: '{"toolName":"bad name","input":{}}' },
  ]
  const { client } = host(payloads.map((_, position) => item(position, 'dynamic_tool')))
  // Return the captured truncation flags as sent by the OAuth endpoint.
  const read = {
    async call(name, args) {
      const page = await client.call(name, args)
      return { ...page, items: page.items.map((row) => ({ ...row, ...payloads[row.position] })) }
    },
  }
  const rows = []
  await new ActivityCollector('execution', receipt).collect(read, target, 'completed', signal(), [], (row) => rows.push(row))
  assert.deepEqual(
    rows.filter((row) => row.type === 'tool/call').map((row) => row.data.name),
    ['mcp__agent_mesh__agent_mesh_agents_list', 'agent_mesh.agent_mesh_agents_list', '工具调用', '工具调用', '工具调用'],
  )
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-|spoofed/)
})

test('mutable offset snapshots restart and reject mixed or nonadvancing content', async () => {
  const original = 'A'.repeat(1100)
  const latest = '乙'.repeat(1101)
  const rows = [item(1, 'assistant_message', { text: original })]
  const { client, calls } = host(rows, {
    before(args) {
      if (args.textOffset && rows[0].updatedAt === ts) Object.assign(rows[0], { updatedAt: later, text: latest })
    },
  })
  const seen = []
  await new ActivityCollector('execution', receipt).collect(client, target, 'running', signal(), [], (row) => seen.push(row))
  assert.deepEqual(
    calls.map((call) => call.textOffset ?? -1),
    [-1, 1000, 0, 1000],
  )
  assert.equal(seen[0].display.text, latest)
})

test('failed or malformed pages do not consume the forward cursor; terminal sweep stays bounded', async () => {
  const items = Array.from({ length: 300 }, (_, n) => item(n, 'command_execution'))
  const options = { nextPosition: 1000 }
  const { client, calls } = host(items, options)
  const collector = new ActivityCollector('execution', receipt)
  const rows = []
  const collect = (status, now) => collector.collect(client, target, status, signal(), [], (row) => rows.push(row), { now })
  await collect('running', 0)
  assert.equal(rows.length, 0)
  delete options.nextPosition
  await collect('running', 4000)
  assert.deepEqual(
    calls.map((call) => call.afterPosition),
    [-1, -1],
  )
  await collect('running', 8000)
  assert.equal(calls[2].afterPosition, 29)
  const before = calls.length
  await collect('completed', 8100)
  assert.equal(calls.length - before, 8)
  assert.equal(rows.length, 240 * 2)
})

test('concurrent sweeps honor the node limit and grant the next run in queue order', async (t) => {
  const starts = []
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers())
  const four = Promise.withResolvers()
  const five = Promise.withResolvers()
  const requests = gates.map((gate, run) => {
    const { client } = host([], {
      async before() {
        starts.push(run)
        if (starts.length === 4) four.resolve()
        if (starts.length === 5) five.resolve()
        await gate.promise
      },
    })
    return new ActivityCollector('execution-' + run, receipt).collect(client, target, 'completed', signal(), [], () => {})
  })
  await four.promise
  assert.deepEqual(starts, [0, 1, 2, 3])
  gates[1].resolve()
  await five.promise
  assert.deepEqual(starts, [0, 1, 2, 3, 4])
  for (const gate of gates) gate.resolve()
  await Promise.all(requests)
  assert.deepEqual(starts, [0, 1, 2, 3, 4, 5])
  t.diagnostic('synthetic concurrency: 6 runs, 1 page per run, peak 4 process requests in flight')
})

test('projects bounded command, file and search summaries without content or results', async () => {
  const secret = 'synthetic-known-secret'
  const entries = [
    item(1, 'command_execution', { text: '$ echo   ' + secret + '\r\nPRIVATE-STDOUT', status: 'interrupted' }),
    item(2, 'command_execution', { title: 'Ran command' }),
    item(3, 'command_execution', { text: '$ \nPRIVATE-STDERR', title: 'echo from title', status: 'cancelled' }),
    item(4, 'file_change', { text: 'lib/a.mts\r\n+12 -3\r\nPRIVATE-DIFF' }),
    item(5, 'file_change', { text: 'lib/b.mts\nPRIVATE-DIFF\n+1 -2' }),
    item(6, 'file_change', { title: 'lib/c.mts' }),
    item(7, 'file_search', { text: '{"pattern":"**/*.mts","results":["PRIVATE-RESULT"]}' }),
    item(8, 'file_search', { text: '{"pattern":"*.css","results":["PRIVATE-' + 'x'.repeat(1000) }),
    item(9, 'web_search', { text: '{"patterns":[" alpha ","beta"],"results":["PRIVATE-RESULT"]}' }),
    item(10, 'web_search', { text: '{"patterns":["one","two"],"results":["PRIVATE-' + 'x'.repeat(1000) }),
    item(11, 'web_search', { title: 'third query' }),
    item(12, 'file_search', { title: 'Searched files' }),
    item(13, 'command_execution', { text: '$ echo ' + ' '.repeat(1000 - 7 - 10) + secret }),
    item(14, 'command_execution', { text: '$ ' + '甲'.repeat(250) }),
    item(15, 'command_execution', { text: '$ pwd\nPRIVATE-' + 'x'.repeat(1000) }),
    item(16, 'web_search', { text: '{"patterns":["first complete","' + 'x'.repeat(1000) }),
  ]
  const rows = []
  await new ActivityCollector('execution', receipt).collect(host(entries).client, target, 'completed', signal(), [secret], (row) => rows.push(row))
  const calls = rows.filter((row) => row.type === 'tool/call')
  assert.deepEqual(
    calls.slice(0, 12).map((row) => [row.display.name, row.display.kind, row.display.arg]),
    [
      ['命令执行', 'command', '已中断 · echo [REDACTED]'],
      ['命令执行', 'command', null],
      ['命令执行', 'command', '已取消 · echo from title'],
      ['修改文件', 'edit', 'lib/a.mts (+12 -3)'],
      ['修改文件', 'edit', 'lib/b.mts'],
      ['修改文件', 'edit', 'lib/c.mts'],
      ['搜索文件', 'search', '**/*.mts'],
      ['搜索文件', 'search', '*.css'],
      ['网络搜索', 'search', 'alpha, beta'],
      ['网络搜索', 'search', 'one, two'],
      ['网络搜索', 'search', 'third query'],
      ['搜索文件', 'search', null],
    ],
  )
  assert.equal(calls[12].display.arg, 'echo [REDACTED]')
  assert.match(calls[13].display.arg, /^甲+…$/)
  assert.ok(Buffer.byteLength(calls[13].display.arg) <= 512)
  assert.equal(calls[14].display.arg, 'pwd')
  assert.equal(calls[15].display.arg, 'first complete')
  assert.ok(calls.every((row) => row.display.rawInput === null))
  assert.ok(rows.filter((row) => row.type === 'tool/result').every((row) => row.display.output === null && row.display.changes === null))
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-|synthetic-known-secret|synthetic-/)
})

test('dynamic summaries select top-level input fields and never decode discarded values', async () => {
  const entries = [
    item(1, 'dynamic_tool', {
      text: JSON.stringify({
        toolName: 'mcp__example__lookup',
        input: { path: '/fallback', command: 'echo   one', reasoning: 'PRIVATE-THOUGHT' },
        output: 'PRIVATE-OUTPUT',
      }),
    }),
    item(2, 'dynamic_tool', { text: '{"toolName":"mcp__example__lookup","input":{"query":"alpha","rawInput":"' + 'PRIVATE-'.repeat(200) }),
    item(3, 'dynamic_tool', { text: '{"toolName":"mcp__example__lookup","output":{"input":{"command":"PRIVATE-NESTED"},"payload":"' + 'x'.repeat(1000) }),
    item(4, 'dynamic_tool', {
      text: '{"toolName":"mcp__example__lookup","input":{"notes":"\\\"command\\\":\\\"PRIVATE-ESCAPED\\\"","nested":{"command":"PRIVATE-NESTED"},"name":"good name"}}',
    }),
    item(5, 'dynamic_tool', { toolName: 'mcp__example__lookup', title: 'mcp__example__lookup: fallback query' }),
    item(6, 'dynamic_tool', { toolName: 'mcp__example__lookup', title: 'mcp__example__lookup' }),
    item(7, 'dynamic_tool', { text: '{"toolName":"agent_mesh_task_send","input":{"to":"cloud/fixture","text":"PRIVATE-BODY"},"output":"PRIVATE-OUTPUT"}' }),
    item(8, 'dynamic_tool', { toolName: 'mcp__example__lookup', text: '{"output":{"input":{"command":"PRIVATE-NESTED"}},"input":{"document_id":"ref-8"}}' }),
    item(9, 'dynamic_tool', { text: '{"toolName":"mcp__example__lookup","input":{"path":"PRIVATE-PARTIAL' + 'x'.repeat(1000) }),
    item(10, 'dynamic_tool', { text: '{"toolName":"mcp__agent-mesh__agent_mesh_task_send","input":{"to":"mac/coder","text":"PRIVATE-BODY"}}' }),
    item(11, 'dynamic_tool', { text: '{"toolName":"lookup","input":{"name":"lookup-item"}}' }),
  ]
  const rows = []
  await new ActivityCollector('execution', receipt).collect(host(entries).client, target, 'completed', signal(), [], (row) => rows.push(row))
  const calls = rows.filter((row) => row.type === 'tool/call')
  assert.deepEqual(
    calls.map((row) => row.display.arg),
    [
      'mcp__example__lookup · echo one',
      'mcp__example__lookup · alpha',
      null,
      'mcp__example__lookup · good name',
      'mcp__example__lookup · fallback query',
      null,
      'cloud/fixture',
      'mcp__example__lookup · ref-8',
      null,
      'mac/coder',
      'lookup · lookup-item',
    ],
  )
  assert.equal(calls[6].data.to, 'cloud/fixture')
  assert.equal(calls[6].display.kind, 'delegate')
  assert.deepEqual(calls[6].display.delegate, { to: 'cloud/fixture', text: null })
  assert.equal(calls[9].data.to, 'mac/coder')
  assert.equal(calls[9].display.kind, 'delegate')
  assert.deepEqual(calls[9].display.delegate, { to: 'mac/coder', text: null })
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-|reasoning/)
})

test('skips workspace preparation events and follow-up reads, retaining failed and historical items', async () => {
  const entries = [
    item(1, 'command_execution', { title: 'Preparing workspace', status: 'running' }),
    item(2, 'command_execution', { title: 'Workspace ready', text: '$ setup\nPRIVATE-OUTPUT' }),
    item(3, 'command_execution', { text: '$  Preparing workspace\r\nPRIVATE-OUTPUT', status: 'pending' }),
    item(4, 'command_execution', { title: 'Preparing workspace', text: '$ Preparing workspace\nPRIVATE-ERROR', status: 'failed' }),
    item(5, 'command_execution'),
    item(6, 'command_execution', { text: '$ Preparing workspace backup' }),
  ]
  const rows = []
  const collector = new ActivityCollector('execution', receipt)
  const { client, calls } = host(entries)
  await collector.collect(client, target, 'running', signal(), [], (row) => rows.push(row), { now: 0 })
  await collector.collect(client, target, 'running', signal(), [], (row) => rows.push(row), { now: 4000 })
  await collector.collect(client, target, 'running', signal(), [], (row) => rows.push(row), { now: 12000 })
  assert.deepEqual(
    rows.map((row) => row.id),
    [4, 4, 5, 5, 6, 6].map((n) => collector.id('item-' + n)),
  )
  assert.equal(rows[1].display.status, 'failed')
  assert.equal(rows[2].display.arg, null)
  assert.equal(rows[4].display.arg, 'Preparing workspace backup')
  assert.equal(
    calls.some((call) => call.itemId),
    false,
  )
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-/)
})

test('没有参数的工具调用', () => {
  const display = activityDisplay({ type: 'tool/call', data: { version: 2, name: '工具调用', title: '工具调用 · 已中断' } })
  assert.equal(display.arg, null)
  assert.equal(display.title, '工具调用 · 已中断')
  assert.equal(display.rawInput, null)
})

test('派单命令按引号外的内容识别', () => {
  const kind = (arg) => activityDisplay({ type: 'tool/call', data: { version: 2, name: '命令执行', kind: 'execute', arg } }).kind
  for (const command of [
    'agent-mesh task send --to a --text x',
    'cd /tmp && /usr/local/bin/agent-mesh task send --to a',
    'true; agent-mesh  task send --text "未闭合',
  ])
    assert.equal(kind(command), 'delegate', command)
  for (const command of ['echo "a; agent-mesh task send"', "rg 'agent-mesh task send'", 'agent-mesh task sendx', 'agent-mesh task get'])
    assert.equal(kind(command), 'command', command)
})
