// 用两份检出的生产映射分别回放同一批真实转录，逐轮对比并统计差异。
import { relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { captureOptions, recordings, replayPlugins, sanitizer } from './capture-real.mjs'
import { golden, persistedGolden, replay, repo } from './replay-real.mjs'

const args = process.argv.slice(2),
  baseIndex = args.indexOf('--base')
if (!args[0]) throw Error('Usage: parity.mjs <transcript-root> [--base <worktree>] [--t3-agent <ref>]')
const base = baseIndex < 0 ? repo : resolve(args[baseIndex + 1])
const options = captureOptions(args.slice(1).filter((_, index) => baseIndex < 0 || (index !== baseIndex - 1 && index !== baseIndex)))
const summary = {},
  sanitize = sanitizer()
function firstDifference(a, b, path = '$') {
  if (isDeepStrictEqual(a, b)) return null
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference(a[key], b[key], `${path}.${key}`)
      if (found) return found
    }
  }
  return { path, current: JSON.stringify(a)?.slice(0, 500) ?? '<absent>', base: JSON.stringify(b)?.slice(0, 500) ?? '<absent>' }
}

for (const recording of recordings(resolve(args[0]), options)) {
  const plugin = recording.meta.plugin
  if (!replayPlugins.includes(plugin)) continue
  const entry = (summary[plugin] ??= {
    recordings: 0,
    turns: 0,
    differingTurns: 0,
    differences: 0,
    displayDifferences: 0,
    processDifferences: 0,
    diagnostics: 0,
    samples: [],
  })
  const current = await replay(recording)
  const previous = baseIndex < 0 ? await persistedGolden(recording) : golden(await replay(recording, base))
  entry.recordings++
  entry.diagnostics += current.diagnostics.length
  const currentGolden = golden(current)
  for (let turn = 0; turn < Math.max(currentGolden.process.turns.length, previous.process.turns.length); turn++) {
    entry.turns++
    if (!isDeepStrictEqual(currentGolden.process.turns[turn], previous.process.turns[turn])) entry.differingTurns++
  }
  if (!isDeepStrictEqual(currentGolden.display, previous.display)) entry.displayDifferences++
  if (!isDeepStrictEqual(currentGolden.process, previous.process)) entry.processDifferences++
  if (!isDeepStrictEqual(currentGolden, previous)) {
    entry.differences++
    if (entry.samples.length < 2) entry.samples.push(sanitize({ id: recording.sourceId, ...firstDifference(currentGolden, previous) }))
  }
}
console.log(
  JSON.stringify(
    { base: relative(repo, base) || '.', comparison: baseIndex < 0 ? 'persisted display vs current replay' : 'baseline', plugins: summary },
    null,
    2,
  ),
)
