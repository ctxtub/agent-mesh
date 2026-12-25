// provenance: synthetic audit events written by the product's own log.
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { ShellAuditLog } from '../packages/device/shell/lib/io/files.js'
import { RECORDS_KEEP, readRecords, ShellRecords } from '../packages/device/shell/lib/records.js'
import { tmpRoot } from './helpers.mjs'

function setup(t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const log = new ShellAuditLog({ stateDir: tmpRoot() })
  mkdirSync(log.dir, { recursive: true })
  const live = []
  const open = () => new ShellRecords(store, log, () => live)
  const day = (name, text) => writeFileSync(join(log.dir, `${name}.jsonl`), text)
  const add = (name, text) => appendFileSync(join(log.dir, `${name}.jsonl`), text)
  const shown = (limit = 100) => readRecords(store, limit).audit.map(({ n }) => n)
  return { store, live, open, day, add, shown }
}
const lines = (...ns) => ns.map((n) => `${JSON.stringify({ n, text: '中文' })}\n`).join('')

test('只补上次之后写入的审计：跨天接着读，跳过坏行，写到一半的行下次再读', (t) => {
  const { store, open, day, add, shown } = setup(t)
  day('2026-12-01', lines(1, 2))
  const records = open()
  records.sync()
  assert.deepEqual(shown(), [1, 2])
  const seq = store.changeSeq()
  records.sync()
  assert.equal(store.changeSeq(), seq, '没有新内容就不写')

  add('2026-12-01', `坏行\n${lines(3)}`)
  day('2026-12-02', `${lines(4)}{"n":5,`)
  records.sync()
  assert.deepEqual(shown(), [1, 2, 3, 4])
  add('2026-12-02', '"text":"补完"}\n')
  records.sync()
  assert.deepEqual(shown(), [1, 2, 3, 4, 5])
  assert.deepEqual(shown(2), [4, 5])
})

test('重新启动后接着上次的位置，不重复', (t) => {
  const { open, day, add, shown } = setup(t)
  day('2026-12-01', lines(1, 2))
  open().sync()
  add('2026-12-01', lines(3))
  const again = open()
  again.sync()
  again.sync()
  assert.deepEqual(shown(), [1, 2, 3])
})

test('只留最近的一段：写满后覆盖最旧的，变更记录不会越积越多', (t) => {
  const { store, open, day, add, shown } = setup(t)
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
  day('2026-12-01', lines(...range(1, RECORDS_KEEP + 200)))
  const records = open()
  records.sync()
  assert.deepEqual(shown(RECORDS_KEEP), range(201, RECORDS_KEEP + 200))
  add('2026-12-01', lines(...range(RECORDS_KEEP + 201, RECORDS_KEEP + 500)))
  records.sync()
  assert.deepEqual(shown(RECORDS_KEEP), range(501, RECORDS_KEEP + 500))
  assert.equal(store.db.prepare("SELECT count(*) n FROM changes WHERE kind='kv:shell-records'").get().n, RECORDS_KEEP)
})

test('在线会话变了才写', (t) => {
  const { store, live, open } = setup(t)
  const records = open()
  records.sync()
  assert.equal(store.changeSeq(), 0)
  live.push({ sessionId: 'shl-0001' })
  records.sync()
  assert.deepEqual(readRecords(store, 1), { sessions: live, audit: [] })
  const seq = store.changeSeq()
  records.sync()
  assert.equal(store.changeSeq(), seq)
  live.length = 0
  records.sync()
  assert.deepEqual(readRecords(store, 1).sessions, [])
})
