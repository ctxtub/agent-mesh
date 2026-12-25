import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import test from 'node:test'
import { DisplaySchema } from '@agent-mesh/contracts/transcript'
import { Value } from '@sinclair/typebox/value'
import { files, fixtureRoot } from '../scripts/inspect/capture-real.mjs'
import { comparableActivity, golden, replay, replayT3Activity } from '../scripts/inspect/replay-real.mjs'

for (const path of files(fixtureRoot, '.json').filter((path) => !path.endsWith('.golden.json'))) {
  const fixture = JSON.parse(readFileSync(path, 'utf8'))
  const expected = JSON.parse(readFileSync(path.replace(/\.json$/, '.golden.json'), 'utf8'))
  if (fixture.records?.length > 1) {
    test(`real replay ${basename(path)}: same thread, distinct run and final`, () => {
      const [first, second] = fixture.records
      assert.equal(fixture.records.length, 2)
      assert.equal(first.activity.receipt.runtimeSessionId, second.activity.receipt.runtimeSessionId)
      assert.notEqual(first.activity.receipt.runtimeTurnId, second.activity.receipt.runtimeTurnId)
      assert.equal(first.activity.resume, false)
      assert.equal(second.activity.resume, true)
      assert.ok(
        second.activity.ticks.some((tick) =>
          tick.reads.some((read) => read.page.items.some((item) => item.runId === first.activity.receipt.runtimeTurnId && item.type === 'assistant_message')),
        ),
      )
      assert.notEqual(first.meta.reply, second.meta.reply)
    })
  }
  for (const [index, recording] of (fixture.records ?? [fixture]).entries()) {
    test(`real replay ${recording.meta.plugin}/${basename(path)}${recording.activity ? '/' + recording.activity.scene : ''}: display, golden and reply`, async () => {
      const result = await replay(recording)
      assert.deepEqual(result.diagnostics, [])
      for (const row of result.mapped) {
        if (row.display) assert.ok(Value.Check(DisplaySchema, row.display), `${row.type}: ${JSON.stringify([...Value.Errors(DisplaySchema, row.display)])}`)
        else assert.ok(!['assistant/message', 'tool/call', 'tool/result', 'error'].includes(row.type), `unexpected internal ${row.type}`)
      }
      assert.ok(!result.rows.some((row) => row.data?.code === 'INVALID_DISPLAY'))
      assert.deepEqual(golden(result), fixture.records ? expected[index] : expected)
      if (recording.activity) {
        if (recording.launch) {
          const { receipt, target } = recording.activity
          assert.equal(recording.launch.threadId, receipt.runtimeSessionId)
          assert.equal(recording.launch.runId, receipt.runtimeTurnId)
          assert.equal(recording.launch.modelSelection.instanceId, target.t3InstanceId)
          assert.equal(recording.launch.modelSelection.model, rowsModel(recording).id)
          if (rowsModel(recording).effort)
            assert.deepEqual(recording.launch.modelSelection.options, [{ id: 'reasoningEffort', value: rowsModel(recording).effort }])
          assert.equal(recording.activity.ticks.at(-1).reads[0].page.thread.runtimeMode, target.runtimeMode)
        }
        const external = await replayT3Activity(recording)
        assert.deepEqual(comparableActivity(external), comparableActivity(result))
        const finals = result.rows.filter((row) => row.display?.cat === 'assistant' && row.display.final)
        assert.equal(finals.length, recording.meta.state === 'TASK_STATE_COMPLETED' ? 1 : 0)
        for (const row of result.rows.filter((row) => row.data?.version === 2)) {
          assert.doesNotMatch(JSON.stringify(row), /MESH_B_TOOL_OUTPUT|mcp-session-id|reasoning/i)
          if (row.display.cat === 'tool-call') {
            if (row.display.arg !== null) {
              assert.equal(typeof row.display.arg, 'string')
              assert.ok(row.display.arg.trim())
              assert.ok(Buffer.byteLength(row.display.arg) <= 512 + 128 + Buffer.byteLength('已中断 ·  · '))
            }
            assert.equal(row.display.rawInput, null)
          }
          if (row.display.cat === 'tool-result') assert.equal(row.display.output, null)
        }
      }
      const end = result.rows.findLast((row) => row.type === 'turn/end')
      if (recording.meta.state !== 'TASK_STATE_COMPLETED') return
      assert.ok(Array.isArray(end?.display?.final))
      const latest = new Map(result.rows.filter((row) => row.display?.cat === 'assistant').map((row) => [row.id, row.display.text]))
      const final = end.display.final
        .map((id) => {
          assert.ok(latest.has(id))
          return latest.get(id)
        })
        .join('')
      assert.equal(final, recording.meta.reply)
    })
  }
}

function rowsModel(recording) {
  return recording.rows.find((row) => row.type === 'turn/start').data.model
}

test('synthetic T3 terminal activity without the reply item still settles the complete reply', async () => {
  const path = new URL('./fixtures/real/t3/activity-antigravity-long.json', import.meta.url)
  const {
    records: [record],
  } = JSON.parse(readFileSync(path, 'utf8'))
  const original = await replayT3Activity(record)
  const terminal = record.activity.ticks.at(-1)
  const last = terminal.reads.at(-1).page
  assert.equal(last.hasMore, false)
  assert.equal(last.items.at(-1).type, 'assistant_message')
  last.items.pop()
  last.nextPosition = last.items.at(-1)?.position ?? null
  record.meta.provenance = 'synthetic'
  assert.deepEqual(comparableActivity(await replayT3Activity(record)), comparableActivity(original))
})
