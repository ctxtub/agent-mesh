import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { captureOptions, check, files, fixtureRoot, recordings, sanitizer } from '../scripts/inspect/capture-real.mjs'

test('real capture sanitization is deterministic, keeps distinct identities and long-output boundaries', () => {
  const input = {
    taskId: 'real-task',
    sessionId: 'real-session',
    rows: [{ id: 'tool-one' }, { id: 'tool-two' }, { id: 'tool-one' }],
    text:
      '/Users/alice/work /root/work /home/bob/work Users/alice/work home/bob/work file:///Users/alice/work 100.80.1.2 10.0.0.2 172.20.0.2 192.168.1.2 alice@gmail.com host.local ghp_secret sk-secret Bearer secret token=secret ' +
      'a'.repeat(40),
    long: '中文 / '.repeat(6000),
    opaque: 'a'.repeat(20000),
    base64: 'QWJjZDEyMzQ1Njc4OTA+'.repeat(3) + '==',
  }
  const a = sanitizer()(input),
    b = sanitizer()(input)
  assert.ok(Buffer.byteLength(a.opaque) > 8192)
  assert.ok(!a.opaque.includes('a'.repeat(32)))
  assert.equal(a.base64, '<redacted>')
  // The scanner must reject root-relative paths too, including the observed dotted path.
  const probe = mkdtempSync(new URL('./fixtures/.capture-check-', import.meta.url))
  try {
    for (const text of [
      'Users/alice/.<redacted>',
      'home/bob/work',
      '/home/user/.example-agent/projects/Users-alice-Developments-project',
      'Users-alice-Developments-project/file.js',
    ]) {
      writeFileSync(probe + '/probe.json', JSON.stringify({ text }))
      assert.throws(() => check(probe), /Sensitive pattern/)
    }
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
  const path = '/Users/alice/Developments/ordinaryverylongfilenamewithmanyletters1234567890.js'
  assert.equal(sanitizer()(path), path.replace('/Users/alice', '/home/user'))
  const encoded = '/Users/alice/.example-agent/projects/Users-alice-Developments-project/file.js'
  assert.equal(sanitizer()(encoded), '/home/user/.example-agent/projects/home-user-Developments-project/file.js')
  assert.equal(sanitizer()('Users-alice-Developments-project/file.js'), 'home-user-Developments-project/file.js')
  const relative = 'work/0123456789abcdef0123456789abcdef/file.txt'
  assert.equal(sanitizer()(relative), relative)
  const file = '/Users/alice/.local/prefix-' + 'a'.repeat(32) + '-output.js'
  assert.equal(sanitizer()(file), file.replace('/Users/alice', '/home/user'))
  assert.ok(!sanitizer()('00-' + 'a'.repeat(32) + '-span-01').includes('a'.repeat(32)))
  assert.deepEqual(a, b)
  assert.notEqual(a.taskId, a.sessionId)
  assert.equal(a.rows[0].id, a.rows[2].id)
  assert.notEqual(a.rows[0].id, a.rows[1].id)
  assert.ok(!/alice|bob|100\.80|10\.0|172\.20|192\.168|gmail|host\.local|secret/.test(a.text))
  assert.equal((a.text.match(/\/home\/user\/work/g) ?? []).length, 6)
  assert.ok(Buffer.byteLength(a.long) > 8192)
  assert.ok(Buffer.byteLength(a.long) <= 16384 + Buffer.byteLength('[truncated]'))
  assert.ok(a.long.endsWith('[truncated]'))
})
test('real corpus covers all plugin scenarios, has no persisted display and stays within 1.5 MiB', () => {
  const paths = files(fixtureRoot, '.json')
  assert.ok(paths.reduce((n, p) => n + statSync(p).size, 0) < 1.5 * 1024 * 1024)
  const t3 = files(`${fixtureRoot}/t3`, '.json')
    .filter((path) => !path.endsWith('.golden.json'))
    .map((path) => JSON.parse(readFileSync(path, 'utf8')))
  for (const id of ['claude', 'antigravity']) {
    const tierOne = t3.filter((fixture) => fixture.meta?.agentId === id)
    const tierTwo = t3.filter((fixture) => fixture.records?.[0]?.meta.agentId === id)
    assert.equal(tierOne.length, 3)
    assert.equal(tierTwo.length, 3)
    for (const sample of [...tierOne, ...tierTwo.flatMap((fixture) => fixture.records)]) {
      assert.equal(sample.meta.provenance, 'real')
      assert.ok(sample.rows.every((row) => !Object.hasOwn(row, 'display')))
    }
  }
})

test('explicit staged capture groups both cloud instances under the same adapter', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-capture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, agentId] of ['cloud/claude', 'cloud/antigravity', 'mac/claude'].entries())
    writeFileSync(join(root, file + '.jsonl'), JSON.stringify({ kind: 'header', schema: 'mesh.transcript/2', agentId, taskId: String(file) }) + '\n')
  const options = captureOptions(['--t3-agent', 'cloud/claude', '--t3-agent', 'cloud/antigravity'])
  const selected = recordings(root, options)
  assert.deepEqual(
    selected.map((row) => row.meta.plugin),
    ['t3', 't3', 'claude'],
  )
  assert.deepEqual(
    selected.map((row) => row.meta.provenance),
    ['real', 'real', undefined],
  )
  assert.deepEqual(
    recordings(root).map((row) => row.meta.plugin),
    ['claude', 'antigravity', 'claude'],
  )
})
