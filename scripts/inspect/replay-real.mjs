import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
export const repo = fileURLToPath(new URL('../../', import.meta.url))
// 展示映射、截断和最终回复的选择都用生产代码，这里只负责把录制按时间顺序喂进去。
export async function replay(recording, base = repo) {
  const load = (path) => import(pathToFileURL(join(base, path)).href)
  const [{ TranscriptSink }, { assembleProcess }, { activityDisplay }] = await Promise.all([
    load('packages/collab/tasks/lib/transcript-sink.js'),
    load('apps/web/src/model/transcript-model.js'),
    load('packages/adapter/adapter-t3/lib/display.js'),
  ])
  // 录制里有两种行：归一化后的过程行（version 2），和只有正文的行。
  const mapRow = (row) => {
    if (typeof row.type !== 'string' || typeof row.id !== 'string' || !row.data) return []
    if (row.data.version !== 2 && row.type !== 'assistant/message') return []
    const display = activityDisplay(row)
    return display ? [{ ...row, display }] : []
  }
  // Finalization can re-emit a stored seq (e.g. a final correction snapshot).
  // Replace that projection in place; live rows without a stored seq still append.
  const output = [],
    diagnostics = [],
    positions = new Map()
  let sink,
    clock = 10000
  const start = (turn) => {
    sink?.dispose()
    sink = new TranscriptSink({
      turn,
      nowMs: () => clock,
      write: (row) => {
        if (row.seq !== undefined && positions.has(row.seq)) output[positions.get(row.seq)] = row
        else {
          if (row.seq !== undefined) positions.set(row.seq, output.length)
          output.push(row)
        }
        return output.length
      },
      diagnose: (error) => diagnostics.push(String(error)),
    })
  }
  start(1)
  const mapped = []
  for (const raw of recording.rows) {
    clock += 6000 // Deterministic snapshots; no wall clock or timer dependency.
    const row = { ...structuredClone(raw), ts: clock }
    if (row.type === 'turn/start') start(row.turn)
    const events = mapRow(row)
    if (['turn/start', 'turn/end', 'user/message'].includes(row.type)) sink.system(row)
    else
      for (const event of events) {
        mapped.push(event)
        sink.driver(event)
      }
  }
  sink.flushAll()
  sink.dispose()
  return {
    mapped,
    diagnostics,
    display: output.map(({ seq, type, id, turn, display }) => ({ seq, type, id, turn, ...(display ? { display } : {}) })),
    process: assembleProcess(output),
    rows: output,
  }
}
export function golden(result) {
  return JSON.parse(JSON.stringify({ display: result.display, process: result.process }))
}

export async function persistedGolden(recording, base = repo) {
  const { assembleProcess } = await import(pathToFileURL(join(base, 'apps/web/src/model/transcript-model.js')).href)
  const rows = recording.originalRows.map((row, index) => ({ ...row, ts: 10000 + 6000 * (index + 1) }))
  return golden({
    display: rows.map(({ seq, type, id, turn, display }) => ({ seq, type, id, turn, ...(display ? { display } : {}) })),
    process: assembleProcess(rows),
  })
}

// Preserve long text in bounded fragments during fixture sanitization.
export function replyDigest(text) {
  return [...createHash('sha256').update(text).digest()]
}

export async function replayT3Activity(recording, base = repo) {
  const { activity, rows, meta } = recording
  const load = (path) => import(pathToFileURL(join(base, path)).href)
  const [{ ActivityCollector }, { activeStates, resultFor }, { TranscriptSink }, { assembleProcess }] = await Promise.all([
    load('packages/adapter/adapter-t3/lib/activity.js'),
    load('packages/adapter/adapter-t3/lib/result.js'),
    load('packages/collab/tasks/lib/transcript-sink.js'),
    load('apps/web/src/model/transcript-model.js'),
  ])
  const { receipt, target, resume, ticks, replyBytes, replyHash } = activity
  const collector = new ActivityCollector('replay', receipt)
  const diagnostics = []
  const output = []
  let clock = 10000
  const start = rows.find((row) => row.type === 'turn/start')
  const end = rows.findLast((row) => row.type === 'turn/end')
  assert.ok(start && end)
  const sink = new TranscriptSink({
    turn: start.turn,
    nowMs: () => clock,
    write: (row) => output.push({ ...row, seq: output.length + 1 }),
    diagnose: (error) => diagnostics.push(error.message),
  })
  const signal = new AbortController().signal
  let final = []
  let result
  let mismatch
  try {
    sink.system(rows.find((row) => row.type === 'user/message'))
    sink.system(start)
    for (const { at, status, reads } of ticks) {
      clock = 10000 + at
      sink.flushDue()
      let index = 0
      const client = {
        async call(name, args) {
          const read = reads[index++]
          try {
            assert.equal(name, 't3_thread_read')
            assert.ok(read, 'unexpected host read')
            assert.deepEqual(args, read.args)
          } catch (error) {
            mismatch ??= error
            throw error
          }
          const items = read.page.items.map(({ textParts, ...row }) => (textParts ? { ...row, text: textParts.join('') } : row))
          return { ...read.page, items }
        },
      }
      let finalItem
      if (!activeStates.has(status)) {
        result = await resultFor(
          client,
          receipt,
          status,
          meta.state === 'TASK_STATE_CANCELED',
          signal,
          [],
          meta.agentId === 'antigravity',
          (error) => diagnostics.push(error.message),
          (id) => {
            finalItem = id
          },
        )
      }
      if (reads[index]?.args.view === 'activity') {
        await collector.collect(client, target, status, signal, [], (event) => sink.driver(event), {
          now: at,
          finalItem,
          resume,
          diagnose: (error) => diagnostics.push(error.message),
        })
      }
      if (mismatch) throw mismatch
      assert.equal(index, reads.length, 'host reads left unconsumed')
      if (result?.state === 'completed' && result.text) {
        const id = finalItem ? collector.id(finalItem) : `mesh:final:${start.turn}`
        if (sink.finalReply(id, result.text)) final = [id]
      }
    }
    assert.deepEqual(diagnostics, [])
    assert.ok(result, 'external replies include terminal evidence')
    assert.equal(`TASK_STATE_${result.state.toUpperCase()}`, meta.state)
    assert.equal(Buffer.byteLength(result.text), replyBytes)
    assert.deepEqual(replyDigest(result.text), replyHash)
    sink.system(end, final)
    return { rows: output, process: assembleProcess(output) }
  } finally {
    sink.dispose()
  }
}

// Source IDs are anonymized before replay. Compare reference equality and
// ordering by numbering each materialized ID at its first persisted use.
export function comparableActivity({ rows, process }) {
  const ids = new Map()
  const ref = (id) => {
    if (!ids.has(id)) ids.set(id, ids.size + 1)
    return ids.get(id)
  }
  return {
    rows: rows.map(({ type, turn, id, display, data, truncated }) => ({
      type,
      turn,
      ...(id && { id: ref(id) }),
      data,
      truncated: truncated === true,
      display: display?.final instanceof Array ? { ...display, final: display.final.map(ref) } : display,
    })),
    turns: process.turns.length,
  }
}
