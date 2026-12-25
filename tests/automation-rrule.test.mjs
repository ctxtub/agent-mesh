// provenance: synthetic — 定时任务 RRULE 子集。规则原文取自现网周期任务的 rrule 字段
// （只有时间规则，不含任何会话内容）；期望时刻按 Asia/Shanghai = UTC+8 手算。

import assert from 'node:assert/strict'
import test from 'node:test'
import { latestAtOrBefore, nextAfter, occurrencesBetween, parseRrule } from '../packages/assistant/automation/lib/rrule.js'

const sh = (dtstart, rule) => parseRrule(`DTSTART;TZID=Asia/Shanghai:${dtstart}\nRRULE:${rule}`)
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString())
const at = (s) => Date.parse(s)
// 查询时刻：北京时间 2026-12-18 13:30（周五）。
const Q = at('2026-12-18T05:30:00Z')

const LIVE = [
  ['20261109T100000', 'FREQ=HOURLY', '2026-12-18T06:00:00.000Z', '2026-12-18T05:00:00.000Z'],
  ['20261125T070000', 'FREQ=DAILY;BYHOUR=7,12,17,22;BYMINUTE=0', '2026-12-18T09:00:00.000Z', '2026-12-18T04:00:00.000Z'],
  ['20261110T070000', 'FREQ=DAILY', '2026-12-18T23:00:00.000Z', '2026-12-17T23:00:00.000Z'],
  ['20261109T213000', 'FREQ=DAILY', '2026-12-18T13:30:00.000Z', '2026-12-17T13:30:00.000Z'],
  ['20261115T110000', 'FREQ=WEEKLY;BYDAY=SU', '2026-12-20T03:00:00.000Z', '2026-12-13T03:00:00.000Z'],
  ['20261110T063000', 'FREQ=DAILY', '2026-12-18T22:30:00.000Z', '2026-12-17T22:30:00.000Z'],
  ['20261110T080000', 'FREQ=DAILY;BYHOUR=8,22;BYMINUTE=0', '2026-12-18T14:00:00.000Z', '2026-12-18T00:00:00.000Z'],
  ['20261110T072000', 'FREQ=DAILY', '2026-12-18T23:20:00.000Z', '2026-12-17T23:20:00.000Z'],
  ['20261110T060000', 'FREQ=DAILY', '2026-12-18T22:00:00.000Z', '2026-12-17T22:00:00.000Z'],
  ['20261110T083000', 'FREQ=DAILY', '2026-12-19T00:30:00.000Z', '2026-12-18T00:30:00.000Z'],
  ['20261110T001000', 'FREQ=DAILY', '2026-12-18T16:10:00.000Z', '2026-12-17T16:10:00.000Z'],
  ['20261109T214000', 'FREQ=DAILY', '2026-12-18T13:40:00.000Z', '2026-12-17T13:40:00.000Z'],
  ['20261110T221000', 'FREQ=DAILY', '2026-12-18T14:10:00.000Z', '2026-12-17T14:10:00.000Z'],
  ['20261115T000500', 'FREQ=DAILY', '2026-12-18T16:05:00.000Z', '2026-12-17T16:05:00.000Z'],
  ['20261117T150000', 'FREQ=DAILY', '2026-12-18T07:00:00.000Z', '2026-12-17T07:00:00.000Z'],
  ['20261117T203000', 'FREQ=DAILY', '2026-12-18T12:30:00.000Z', '2026-12-17T12:30:00.000Z'],
  ['20261118T041000', 'FREQ=DAILY', '2026-12-18T20:10:00.000Z', '2026-12-17T20:10:00.000Z'],
  ['20261129T221000', 'FREQ=DAILY', '2026-12-18T14:10:00.000Z', '2026-12-17T14:10:00.000Z'],
]

test('现网规则：nextAfter / latestAtOrBefore 与手算一致', () => {
  for (const [dtstart, rule, next, latest] of LIVE) {
    const r = sh(dtstart, rule)
    assert.equal(iso(nextAfter(r, Q)), next, `${dtstart} ${rule} next`)
    assert.equal(iso(latestAtOrBefore(r, Q)), latest, `${dtstart} ${rule} latest`)
    // 严格大于 / 小于等于：正好落在时刻上。
    const hit = Date.parse(latest)
    assert.equal(latestAtOrBefore(r, hit), hit)
    assert.ok(nextAfter(r, hit) > hit)
  }
})

test('北京 00:10 落在前一 UTC 日 16:10；DTSTART 之前没有时刻', () => {
  const r = sh('20261110T001000', 'FREQ=DAILY')
  assert.equal(iso(nextAfter(r, at('2026-11-01T00:00:00Z'))), '2026-11-09T16:10:00.000Z')
  assert.equal(latestAtOrBefore(r, at('2026-11-09T16:09:59Z')), null)
})

test('BYHOUR 多值一天内顺序展开', () => {
  const r = sh('20261125T070000', 'FREQ=DAILY;BYHOUR=7,12,17,22;BYMINUTE=0')
  assert.deepEqual(occurrencesBetween(r, at('2026-12-18T00:00:00Z'), at('2026-12-19T00:00:00Z'), 10).map(iso), [
    '2026-12-18T04:00:00.000Z',
    '2026-12-18T09:00:00.000Z',
    '2026-12-18T14:00:00.000Z',
    '2026-12-18T23:00:00.000Z',
  ])
  assert.equal(occurrencesBetween(r, at('2026-12-18T00:00:00Z'), at('2026-12-19T00:00:00Z'), 2).length, 2)
})

test('COUNT=3：三次之后 null', () => {
  const r = sh('20261123T191500', 'FREQ=DAILY;BYHOUR=19;BYMINUTE=15,22,28;COUNT=3')
  assert.deepEqual(occurrencesBetween(r, 0, at('2027-01-01T00:00:00Z'), 10).map(iso), [
    '2026-11-23T11:15:00.000Z',
    '2026-11-23T11:22:00.000Z',
    '2026-11-23T11:28:00.000Z',
  ])
  assert.equal(nextAfter(r, at('2026-11-23T11:28:00Z')), null)
  assert.equal(iso(latestAtOrBefore(r, at('2027-06-01T00:00:00Z'))), '2026-11-23T11:28:00.000Z')
})

test('DTSTART 不满足 BY 规则时不算一次，COUNT 从第一个满足的时刻计', () => {
  const r = sh('20261123T191000', 'FREQ=DAILY;BYHOUR=19;BYMINUTE=15,22;COUNT=2')
  assert.deepEqual(occurrencesBetween(r, 0, at('2027-01-01T00:00:00Z'), 10).map(iso), ['2026-11-23T11:15:00.000Z', '2026-11-23T11:22:00.000Z'])
})

test('America/New_York 跨夏令时：不存在的本地时刻跳过，重复的取第一次', () => {
  // 2026-03-08 02:30 不存在。
  const spring = parseRrule('DTSTART;TZID=America/New_York:20260306T023000\nRRULE:FREQ=DAILY')
  assert.deepEqual(occurrencesBetween(spring, at('2026-03-06T00:00:00Z'), at('2026-03-10T23:00:00Z'), 10).map(iso), [
    '2026-03-06T07:30:00.000Z',
    '2026-03-07T07:30:00.000Z',
    '2026-03-09T06:30:00.000Z',
    '2026-03-10T06:30:00.000Z',
  ])
  // 2026-11-01 01:30 出现两次，取 EDT 那次（05:30Z）。
  const fall = parseRrule('DTSTART;TZID=America/New_York:20261030T013000\nRRULE:FREQ=DAILY')
  assert.deepEqual(occurrencesBetween(fall, at('2026-10-31T00:00:00Z'), at('2026-11-02T23:00:00Z'), 10).map(iso), [
    '2026-10-31T05:30:00.000Z',
    '2026-11-01T05:30:00.000Z',
    '2026-11-02T06:30:00.000Z',
  ])
  assert.equal(iso(latestAtOrBefore(fall, at('2026-11-01T06:10:00Z'))), '2026-11-01T05:30:00.000Z')
})

test('HOURLY/MINUTELY 直接跳到查询时刻附近，不从 DTSTART 逐个迭代', () => {
  const started = Date.now()
  const r = sh('20161109T100000', 'FREQ=MINUTELY;INTERVAL=7')
  const latest = latestAtOrBefore(r, Q)
  const next = nextAfter(r, Q)
  assert.ok(latest <= Q && next > Q && next - latest === 7 * 60000)
  assert.equal(iso(nextAfter(sh('20161109T100000', 'FREQ=HOURLY;INTERVAL=3'), Q)), '2026-12-18T08:00:00.000Z')
  assert.ok(Date.now() - started < 1000, 'jump should be fast')
})

test('拒绝：多余行、其它键、重复键、越界、空值、序数、未知时区', () => {
  const bad = [
    'RRULE:FREQ=DAILY',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY\nEXDATE:20261111T070000',
    'DTSTART:20261110T070000\nRRULE:FREQ=DAILY',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=MONTHLY',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;BYMONTH=1',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;FREQ=DAILY',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;BYHOUR=24',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;BYMINUTE=60',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;BYHOUR=',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=WEEKLY;BYDAY=1MO',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;COUNT=100001',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:FREQ=DAILY;INTERVAL=0',
    'DTSTART;TZID=Asia/Shanghai:20260230T070000\nRRULE:FREQ=DAILY',
    'DTSTART;TZID=Mars/Base:20261110T070000\nRRULE:FREQ=DAILY',
    'DTSTART;TZID=Asia/Shanghai:20261110T070000\nRRULE:INTERVAL=2',
    'DTSTART;TZID=Asia/Shanghai:20261110T000000\nRRULE:FREQ=HOURLY;INTERVAL=2;BYHOUR=3',
  ]
  for (const text of bad)
    assert.throws(
      () => parseRrule(text),
      (e) => e.code === -32602 && /^rrule: /.test(e.message),
      text,
    )
})
