import { readFileSync, writeFileSync } from 'node:fs'
import { check, files, fixtureRoot } from './capture-real.mjs'
import { golden, replay } from './replay-real.mjs'

let count = 0
for (const path of files(fixtureRoot, '.json').filter((path) => !path.endsWith('.golden.json'))) {
  const fixture = JSON.parse(readFileSync(path, 'utf8'))
  const expected = fixture.records ? await Promise.all(fixture.records.map(async (record) => golden(await replay(record)))) : golden(await replay(fixture))
  writeFileSync(path.replace(/\.json$/, '.golden.json'), JSON.stringify(expected) + '\n')
  count++
}
check()
console.log(JSON.stringify({ goldens: count }))
