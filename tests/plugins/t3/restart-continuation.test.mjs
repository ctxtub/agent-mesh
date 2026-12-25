import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { observeRun, reconcileRun } from '../../../packages/adapter/adapter-t3/lib/reconcile.js'
import { TranscriptSink } from '../../../packages/collab/tasks/lib/transcript-sink.js'

const [metadata, ...frames] = readFileSync(new URL('../../fixtures/real/t3/restart-continuation.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
const point = frames[2]
const { threadId, projectId, providerInstanceId } = point.reply.thread
const target = { t3ProjectId: projectId, t3InstanceId: providerInstanceId }
const first = frames[1].args.runId
const second = frames[1].reply.runId
const third = 'run:thread:fixture-restart:ordinal:3'
const receipt = { runtimeSessionId: threadId, runtimeTurnId: first }
const notificationId = (run) => 'turn-item:message:' + encodeURIComponent('message:restart-continuation:' + run)
const request = () => ({
  executionId: 'fixture-execution',
  receipt,
  signal: new AbortController().signal,
  operation: { kind: 'start' },
})

test('real T3 restart continuation replays a verified read, final and process events', async () => {
  assert.equal(metadata.provenance, 'real')
  const remaining = structuredClone(frames)
  const client = {
    call: async (name, args) => {
      const frame = remaining.shift()
      assert.deepEqual({ name, args }, { name: frame.name, args: frame.args })
      return frame.reply
    },
  }
  const checkpoints = { read: () => [], deadline: performance.now() + 8000 }
  const outcome = await reconcileRun(client, { ...request(), transcript: checkpoints }, target, [], false)
  assert.equal(outcome.state, 'settled')
  assert.equal(outcome.receipt.runtimeTurnId, second)
  assert.equal(outcome.receipt.reference.continuationPosition, 3)
  assert.equal(outcome.result.state, 'completed')
  assert.match(outcome.result.text, /^T3-RESTART-OK/)
  const events = outcome.transcript.events
  assert.equal(events.filter((row) => row.type === 'tool/call').length, 6)
  assert.deepEqual(
    events.filter((row) => row.display.cat === 'assistant').map((row) => row.display.text),
    ['The fifth sleep is done. Running the sixth now.'],
  )
  assert.ok(outcome.result.transcriptFinal.id)
  assert.ok(events.every((row) => row.id !== outcome.result.transcriptFinal.id))
  assert.equal(remaining.length, 0)
  const rows = []
  const sink = new TranscriptSink({ turn: 1, write: (row) => rows.push(row) })
  try {
    for (const event of events) sink.driver(event)
    const { id } = outcome.result.transcriptFinal
    assert.equal(sink.finalReply(id, outcome.result.text), true)
    sink.system({ type: 'turn/end', data: { reason: 'TASK_STATE_COMPLETED' } }, [id])
    assert.deepEqual(rows.at(-1).display.final, [id])
    assert.deepEqual(
      rows.filter((row) => row.display?.cat === 'assistant' && row.display.final).map((row) => row.display.text),
      [outcome.result.text],
    )
  } finally {
    sink.dispose()
  }
})

// Synthetic variants use the recorded response shape and change one fact at a time.
function scenario({ next = second, status = 'running', timedOut = true, alter } = {}) {
  const calls = []
  const client = {
    call: async (name, args) => {
      calls.push([name, args])
      if (name === 't3_thread_wait') return { threadId, runId: next, status, timedOut }
      if (name === 't3_thread_interrupt') {
        assert.equal(args.runId, next)
        status = 'interrupted'
        timedOut = false
        return { runId: next }
      }
      if (!args.itemId) return frames[0].reply
      const reply = structuredClone(point.reply)
      if (args.itemId === notificationId(second)) {
        Object.assign(reply.items[0], { itemId: args.itemId, runId: third, position: 16 })
        reply.recentRuns.unshift({ ...reply.recentRuns[0], runId: third, ordinal: 3 })
      } else assert.equal(args.itemId, notificationId(first))
      alter?.(reply)
      return reply
    },
  }
  return { client, calls }
}

test('synthetic T3 successive restarts follow both notices before switching the receipt', async () => {
  const { client, calls } = scenario({ next: third })
  const outcome = await reconcileRun(client, request(), target, [], false)
  assert.equal(outcome.state, 'active')
  assert.equal(outcome.receipt.runtimeTurnId, third)
  assert.equal(outcome.receipt.reference.continuationPosition, 16)
  assert.deepEqual(
    calls.flatMap(([, args]) => args.itemId ?? []),
    [notificationId(first), notificationId(second)],
  )
})

for (const [name, alter] of [
  [
    'wrong provider',
    (page) => {
      page.recentRuns[0].providerInstanceId = 'other'
    },
  ],
  [
    'inherited notice',
    (page) => {
      page.items[0].visibility = 'inherited'
    },
  ],
  [
    'different thread',
    (page) => {
      page.items[0].sourceThreadId = 'other'
    },
  ],
  [
    'user-authored notice',
    (page) => {
      page.items[0].createdBy = 'user'
    },
  ],
  [
    'MCP-authored notice',
    (page) => {
      page.items[0].creationSource = 'mcp'
    },
  ],
  [
    'cycle',
    (page) => {
      page.items[0].runId = first
    },
  ],
  [
    'missing notice',
    (page) => {
      page.items = []
    },
  ],
]) {
  test(`synthetic T3 rejects a different wait run with ${name}`, async () => {
    const { client, calls } = scenario({ alter })
    await assert.rejects(reconcileRun(client, { ...request(), cancelIntent: {} }, target, [], false), /mismatched run evidence/)
    assert.ok(calls.every(([method]) => method !== 't3_thread_interrupt'))
  })
}

test('synthetic T3 pending continuation neither settles nor interrupts the old terminal run', async () => {
  const { client, calls } = scenario({ next: first, status: 'cancelled' })
  const outcome = await reconcileRun(client, { ...request(), cancelIntent: {} }, target, [], false)
  assert.deepEqual(outcome, { state: 'active', receipt })
  assert.deepEqual(
    calls.map(([method]) => method),
    ['t3_thread_read', 't3_thread_wait'],
  )
})

test('synthetic T3 cancellation targets the latest verified continuation', async () => {
  const { client, calls } = scenario({ next: third })
  const outcome = await reconcileRun(client, { ...request(), cancelIntent: {} }, target, [], false)
  assert.equal(outcome.receipt.runtimeTurnId, third)
  assert.deepEqual(outcome.result, { state: 'canceled', text: '' })
  assert.deepEqual(
    calls.filter(([method]) => method === 't3_thread_interrupt'),
    [['t3_thread_interrupt', { threadId, runId: third }]],
  )
})

test('synthetic T3 credential retirement cannot use a timed-out wait as settlement proof', async () => {
  const { client } = scenario({ status: 'completed' })
  const observed = await observeRun(client, receipt, target, request().signal, 1)
  assert.equal(observed.receipt.runtimeTurnId, second)
  assert.equal(observed.settled, false)
  assert.equal(observed.interruptible, false)
})
