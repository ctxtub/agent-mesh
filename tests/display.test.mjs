import assert from 'node:assert/strict'
import test from 'node:test'
import { parse } from '../apps/cli/lib/args.js'
import { assembleProcess, buildConversation, normalizeEvent } from '../apps/web/src/model/transcript-model.js'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { TranscriptSink } from '../packages/collab/tasks/lib/transcript-sink.js'
import { FixtureDriver, node, operator } from './helpers.mjs'

function sinkFixture() {
  const rows = []
  const sink = new TranscriptSink({
    write: (e) => {
      rows.push(e)
      return rows.length
    },
    nowMs: () => 1000,
    turn: 1,
  })
  return { sink, rows }
}
const message = (id, text, final = false) => ({
  type: 'assistant/message',
  id,
  data: { text },
  display: { cat: 'assistant', text, parts: [{ kind: 'text', text }], ...(final ? { final: true } : {}) },
})
const tool = (id) => ({
  type: 'tool/call',
  id,
  data: {},
  display: { cat: 'tool-call', name: 'shell', title: 'shell', kind: 'command', arg: null, rawInput: null },
})
for (const [name, events, reason, expected] of [
  ['tools', [message('before', 'before'), tool('t'), message('after', 'answer'), message('after', 'answer!')], 'TASK_STATE_COMPLETED', ['after']],
  ['no tools', [message('one', 'one'), message('two', 'two')], 'TASK_STATE_COMPLETED', ['one', 'two']],
  ['failure', [tool('t'), message('partial', 'partial')], 'TASK_STATE_FAILED', undefined],
  [
    'updated old block',
    [message('before', 'before'), tool('t'), message('before', 'updated'), message('after', 'answer'), tool('t')],
    'TASK_STATE_COMPLETED',
    ['after'],
  ],
])
  test(`turn final: ${name}`, () => {
    const { sink, rows } = sinkFixture()
    events.forEach((e) => sink.driver(e))
    sink.system({ type: 'turn/end', data: { reason } })
    sink.dispose()
    assert.deepEqual(rows.at(-1).display.final, expected)
  })
test('sink drops invalid display only, diagnoses once per native type, keeps data and truncates output by UTF-8', () => {
  const { sink, rows } = sinkFixture()
  for (let n = 0; n < 2; n++) sink.driver({ type: 'tool/call', id: `bad${n}`, nativeType: 'broken', data: { kept: true }, display: { cat: 'wrong' } })
  const output = '字'.repeat(3000)
  const row = {
    type: 'tool/result',
    id: 't',
    data: { output },
    display: { cat: 'tool-result', status: 'done', output, exitCode: null, changes: null, isError: false },
  }
  sink.driver(row)
  sink.dispose()
  assert.equal(rows.filter((r) => r.data.code === 'INVALID_DISPLAY').length, 1)
  assert.equal(rows.filter((r) => r.nativeType === 'broken').length, 2)
  assert.ok(rows.filter((r) => r.nativeType === 'broken').every((r) => r.display === undefined && r.data.kept))
  const result = rows.at(-1)
  assert.equal(result.data.output, output)
  assert.equal(result.display.outputTruncated, true)
  assert.equal(Buffer.byteLength(result.display.output), 8190)
  assert.ok(!result.display.output.includes('\uFFFD'))
})
test('chatui uses only display and final ids, preserves reasoning and failed steps', () => {
  const rows = [
    { type: 'turn/start', turn: 1, display: { cat: 'turn-start', model: 'm' } },
    message('before', 'repeat'),
    tool('t'),
    message('answer', 'different from reply'),
    { type: 'assistant/message', id: 'thought', display: { cat: 'reasoning', text: 'reason', parts: [{ kind: 'reasoning', text: 'reason' }] } },
    { type: 'turn/end', display: { cat: 'turn-end', reason: 'TASK_STATE_COMPLETED', final: ['answer'] } },
  ]
  const raw = { type: 'assistant/message', id: 'raw', data: { text: 'must not infer' } }
  assert.equal(normalizeEvent(raw).cat, 'internal')
  assert.ok(!('data' in normalizeEvent(raw)))
  const task = { prompt: 'q', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ name: 'reply', parts: [{ text: 'reply from artifact' }] }] }
  const conv = buildConversation({ task, process: rows })
  assert.equal(conv.messages[1].answer, 'reply from artifact')
  assert.deepEqual(
    conv.messages[1].turn.steps.map((s) => s.id),
    ['before', 't', 'thought'],
  )
  rows.at(-1).display = { cat: 'turn-end', reason: 'TASK_STATE_FAILED' }
  assert.equal(assembleProcess(rows).turns[0].steps.length, 4)
})
test('get/wait steps: local N, raw internal rows, all pagination, compact and unchanged shape without steps', async (t) => {
  const mesh = await node(t, {
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (j) => {
          j.transcript?.(tool('t'))
          j.transcript?.({ type: 'internal/native', data: { hidden: true } })
          j.transcript?.(message('answer', 'done'))
          return { state: 'completed', text: 'done', hostFinal: true }
        }),
      ],
    ]),
  })
  const sent = await mesh.host.command(operator, 'task.send', { to: 'test/one', text: 'test', waitMs: 30000 })
  const ref = sent.taskRef
  const normal = await mesh.host.command(operator, 'task.get', { ref })
  assert.ok(!('steps' in normal))
  const compact = await mesh.host.command(operator, 'task.get', { ref, compact: true, steps: 2 })
  assert.equal(compact.steps.length, 2)
  assert.ok(compact.steps.every((s) => s.display && !('data' in s)))
  assert.equal(compact.task.reply.text, 'done')
  const raw = await mesh.host.command(operator, 'task.wait', { ref, steps: 100, raw: true })
  assert.ok(raw.steps.some((s) => s.type === 'internal/native' && s.data.hidden))
  const all = await mesh.host.command(operator, 'task.get', { ref, steps: 'all' })
  assert.ok(all.steps.length > 2)
  assert.ok(Number.isInteger(all.nextCursor))
  const last = await mesh.host.command(operator, 'task.wait', { ref, steps: 'all', after: all.nextCursor })
  assert.deepEqual(last.steps, [])
  assert.equal(last.nextCursor, all.nextCursor)
  await assert.rejects(mesh.host.command(operator, 'task.get', { ref, steps: 1, after: 0 }), /after requires/)
})
test('steps uses the same transcript RPC for a mock peer and forwards pagination/raw', async () => {
  const calls = []
  const context = {
    owned: () => ({ remoteTaskId: 'peer-task' }),
    rpc: async (_r, method, args) => {
      calls.push({ method, args })
      return {
        events: [
          {
            seq: 5,
            event: { ts: 10, turn: 2, type: 'assistant/message', id: 'a', data: { text: 'secret' }, display: { cat: 'assistant', text: 'answer', parts: [] } },
          },
        ],
        scannedTo: 5,
      }
    },
  }
  const result = await Delegations.prototype.steps.call(context, {}, { ref: 'peer', steps: 'all', after: 4 })
  assert.deepEqual(calls, [{ method: 'mesh.task.transcript', args: { taskId: 'peer-task', after: 4, limit: 500, raw: false } }])
  assert.equal(result.nextCursor, 5)
  assert.ok(!('data' in result.steps[0]))
})

test('steps all resumes across a full 500-row page without skipping visible or raw rows', async (t) => {
  const mesh = await node(t, {})
  const sent = await mesh.host.command(operator, 'task.send', { to: 'test/one', text: 'paging', waitMs: 30000 })
  const owned = mesh.ctx.meshDelegations.owned(operator, sent.taskRef)
  for (let n = 0; n < 505; n++) mesh.ctx.meshEngine.publish(owned.remoteTaskId, { transcript: { ...message(`page-${n}`, `body-${n}`), ts: 1000 + n, turn: 1 } })
  const first = await mesh.host.command(operator, 'task.get', { ref: sent.taskRef, steps: 'all' })
  assert.equal(first.steps.length, 500)
  const second = await mesh.host.command(operator, 'task.wait', { ref: sent.taskRef, steps: 'all', after: first.nextCursor })
  assert.ok(second.steps.length > 5)
  assert.ok(second.steps.every((row) => row.seq > first.nextCursor))
  const all = [...first.steps, ...second.steps]
  assert.equal(new Set(all.map((row) => row.seq)).size, all.length)
  assert.equal(all.filter((row) => row.id?.startsWith('page-')).length, 505)
})

test('CLI accepts steps/all, after and raw alongside compact for get/wait', () => {
  for (const cmd of ['get', 'wait']) {
    const parsed = parse(['task', cmd, 'ref', '--steps', 'all', '--after', '500', '--raw', '--compact'])
    assert.deepEqual(parsed.flags, { steps: 'all', after: '500', raw: true, compact: true })
  }
})
