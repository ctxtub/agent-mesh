import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { McpCallLog } from '../packages/collab/library/lib/io/call-log.js'
import { validateConfig } from './config.mjs'
import { tmpRoot } from './helpers.mjs'

// provenance: synthetic 调用元数据、配置和临时数据库。
const now = Date.parse('2026-12-12T00:00:01Z')
const day = 86400000
const entry = (delta = 0, extra = {}) => ({
  at: new Date(now - delta).toISOString(),
  durationMs: 10,
  mcp: { name: 'demo', version: '1.0.0' },
  caller: { node: 'local', agent: 'one' },
  via: 'local',
  method: 'tools/call',
  tool: 'lookup',
  argsBytes: 0,
  outcome: 'ok',
  ...extra,
})
const query = { name: 'demo' }

test('UTC 分日、私有权限、跳过坏行和半行，结束日期缓存按文件变化失效', () => {
  const log = new McpCallLog({ stateDir: tmpRoot() })
  assert.deepEqual(log.files(), [])
  log.append(entry(1001))
  log.append(entry())
  const [old, today] = log.files()
  assert.deepEqual(
    log.files().map((p) => basename(p)),
    ['2026-12-11.jsonl', '2026-12-12.jsonl'],
  )
  assert.equal(statSync(log.dir).mode & 0o777, 0o700)
  assert.equal(statSync(old).mode & 0o777, 0o600)
  assert.equal(log.query(query, now).total, 2)
  const line = readFileSync(old, 'utf8')
  appendFileSync(old, 'bad\n{}\n' + line + line.slice(0, -1))
  appendFileSync(today, 'bad\n' + line.slice(0, 22))
  assert.equal(log.query(query, now).total, 3)
  appendFileSync(old, '\n')
  assert.equal(log.query(query, now).total, 4)
})

test('只删已完整过期的日期文件，尊重 limit，拒绝符号链接', () => {
  const log = new McpCallLog({ stateDir: tmpRoot() })
  for (const n of [30, 31, 32]) log.append(entry(n * day))
  const other = join(log.dir, '2026-02-31.jsonl')
  writeFileSync(other, '')
  writeFileSync(join(log.dir, 'notes.jsonl'), '')
  assert.equal(log.sweep(30, now, 1), 1)
  assert.equal(log.sweep(30, now, 1), 1)
  assert.equal(log.sweep(30, now), 0)
  assert.equal(log.files().length, 1)
  assert.ok(existsSync(other) && existsSync(join(log.dir, 'notes.jsonl')))
  const linked = new McpCallLog({ stateDir: tmpRoot() })
  symlinkSync(log.dir, linked.dir)
  assert.throws(() => linked.sweep(1, now))
  assert.throws(() => linked.query(query, now))
  assert.throws(() => linked.append(entry()))
  assert.equal(log.files().length, 1)
})

test('组合筛选、新到旧分页、24 小时工具统计独立于筛选', () => {
  const log = new McpCallLog({ stateDir: tmpRoot() })
  for (let i = 1; i <= 20; i++) log.append(entry(i, { durationMs: i, outcome: i % 2 ? 'ok' : 'tool-error' }))
  log.append(entry(day + 1, { tool: 'old' }))
  log.append(entry(8 * day, { tool: 'older' }))
  log.append(entry(10, { method: 'initialize' }))
  log.append(entry(10, { mcp: { name: 'other', version: '1' } }))
  const page = log.query({ ...query, agent: 'local/one', tool: 'lookup', outcome: 'failed-only', offset: 2, limit: 2 }, now)
  assert.equal(page.total, 10)
  assert.deepEqual(
    page.items.map((r) => r.durationMs),
    [6, 8],
  )
  assert.deepEqual(page.summary, { count: 20, failed: 10, medianMs: 10.5, p95Ms: 19 })
  assert.equal(log.query(query, now).total, 21)
  assert.equal(log.query({ ...query, days: 1 }, now).total, 20)
  assert.equal(log.query({ ...query, days: 30, method: 'all' }, now).total, 23)
  assert.equal(log.query({ ...query, agent: 'local/two' }, now).total, 0)
  assert.equal(log.query({ ...query, tool: 'old' }, now).total, 1)
})

test('字段白名单、方法和工具名、参数键、固定分类与整数错误码', () => {
  const log = new McpCallLog({ stateDir: tmpRoot() })
  const keys = Array.from({ length: 18 }, (_, i) => 'key_' + String(i).padStart(2, '0'))
  const row = log.append(
    entry(0, {
      tool: 'bad name',
      argKeys: ['0x', 'bad key', 'a'.repeat(65), ...keys.toReversed()],
      outcome: 'failed',
      errorCode: 3.5,
      reason: 'CANARY',
      header: 'CANARY',
      mcp: { name: 'demo', version: '1.0.0', url: 'CANARY' },
    }),
  )
  assert.equal(row.schema, 'mesh.mcp-call/1')
  assert.equal(row.tool, '?')
  assert.deepEqual(row.argKeys, keys.slice(0, 16))
  assert.equal(row.reason, 'internal')
  assert.ok(!('errorCode' in row))
  assert.equal(log.append(entry(0, { method: 'bad name' })).method, '?')
  assert.equal(log.append(entry(0, { method: 'a'.repeat(80) })).method.length, 64)
  assert.ok(!readFileSync(log.files()[0], 'utf8').includes('CANARY'))
})

test('配置默认 30 天，限 1–365 的整数', () => {
  const config = (mcp) =>
    validateConfig(
      {
        schemaVersion: 'mesh.config/2',
        nodeId: 'local-node',
        alias: 'local',
        stateDir: tmpRoot(),
        agents: { one: { plugin: 'fixture' } },
        peers: {},
        mcp,
      },
      {},
      { plugins: () => ({}) },
    )
  assert.equal(config({}).mcp.callLog.retentionDays, 30)
  for (const retentionDays of [1, 365]) assert.equal(config({ callLog: { retentionDays } }).mcp.callLog.retentionDays, retentionDays)
  for (const retentionDays of [0, 366, 2.5, '7', null]) assert.throws(() => config({ callLog: { retentionDays } }))
  assert.throws(() => config({ callLog: [] }))
})

test('校验整条消息大小时复用每项参数字节数，批量、嵌套与多字节均与原 JSON 一致', () => {
  const log = new McpCallLog({ stateDir: tmpRoot() })
  const request = { id: 0, method: 'tools/call', params: { name: 'lookup', arguments: { params: '合成' } } }
  const sizes = new WeakMap()
  for (const value of [request, [request, { id: 1, params: null }, { method: 'ping' }], [], null, [false, 0, '']]) {
    assert.equal(log.measure(value, sizes), Buffer.byteLength(JSON.stringify(value)))
  }
  assert.equal(sizes.get(request), Buffer.byteLength(JSON.stringify(request.params)))
})
