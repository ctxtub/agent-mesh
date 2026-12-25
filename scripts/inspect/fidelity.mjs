// 逐轮对比现网已存的 display 与用当前代码回放得到的结果。
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { captureOptions, recordings, sanitizer } from './capture-real.mjs'
import { replay, repo } from './replay-real.mjs'

if (!process.argv[2]) throw Error('Usage: fidelity.mjs <raw-root> [built-worktree] [--t3-agent <ref>]')
const args = process.argv.slice(3)
const base = args[0] && !args[0].startsWith('--') ? resolve(args.shift()) : repo
const root = resolve(process.argv[2])
const options = captureOptions(
  args.length || !existsSync(join(root, 't3-activity.json')) ? args : ['--t3-agent', 'cloud/claude', '--t3-agent', 'cloud/antigravity'],
)
const summary = {},
  sanitize = sanitizer()
let failures = 0
for (const recording of recordings(root, options)) {
  const plugin = recording.meta.plugin
  const rows = recording.originalRows
  const result = await replay(recording, base)
  const bySeq = new Map(result.rows.map((row) => [row.seq, row.display ?? null]))
  let diff = 0,
    missing = 0,
    first
  for (const row of rows) {
    if (!bySeq.has(row.seq)) {
      missing++
      continue
    }
    if (!isDeepStrictEqual(row.display ?? null, bySeq.get(row.seq))) {
      diff++
      first ??= {
        seq: row.seq,
        type: row.type,
        prod: JSON.stringify(row.display ?? null).slice(0, 160),
        replay: JSON.stringify(bySeq.get(row.seq)).slice(0, 160),
      }
    }
  }
  const stats = (summary[plugin] ??= { recordings: 0, differences: 0, missing: 0 })
  stats.recordings++
  stats.differences += diff
  stats.missing += missing
  failures += diff + missing + result.diagnostics.length
  console.log(
    JSON.stringify({
      node: recording.meta.node,
      plugin,
      task: recording.sourceId,
      rows: rows.length,
      diff,
      missing,
      ...(first ? { first: sanitize(first) } : {}),
    }),
  )
}
console.log(JSON.stringify({ summary, ok: failures === 0 }))
process.exitCode = failures ? 1 : 0
