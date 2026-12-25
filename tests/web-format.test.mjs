// provenance: synthetic — 控制台唯一的格式化模块：时间、时长、大小、数量与价格。
import assert from 'node:assert/strict'
import test from 'node:test'
import * as F from '../apps/web/src/lib/format.js'

const NOW = new Date(2026, 11, 19, 10, 30, 0).getTime()
const MIN = 60_000
const at = (...parts) => new Date(...parts)

test('时间：当天省日期，其他日子写 MM-DD，跨年带年份', () => {
  const cases = [
    [at(2026, 11, 19, 9, 5, 7), '12-19', '12-19 09:05', '09:05', '09:05:07'],
    [at(2026, 11, 18, 23, 45, 7), '12-18', '12-18 23:45', '12-18 23:45', '12-18 23:45'],
    [at(2025, 0, 3, 8, 0, 7), '2025-01-03', '2025-01-03 08:00', '2025-01-03 08:00', '2025-01-03 08:00'],
  ]
  for (const [value, day, time, short, clock] of cases)
    for (const input of [value, value.getTime(), value.toISOString()])
      assert.deepEqual([F.fmtDay(input, NOW), F.fmtTime(input, NOW), F.fmtShort(input, NOW), F.fmtClock(input, NOW)], [day, time, short, clock])
  assert.equal(F.fmtStamp(at(2026, 11, 1, 9, 8, 7, 6)), '2026-12-01 09:08:07')
  // 跨午夜：00:10 看昨晚 23:50 不再只写时刻
  assert.equal(F.fmtShort(at(2026, 11, 19, 23, 50), at(2026, 11, 20, 0, 10)), '12-19 23:50')
})

test('时间：空值与坏值', () => {
  for (const raw of [null, undefined, '']) {
    assert.deepEqual([F.fmtDay(raw), F.fmtTime(raw), F.fmtShort(raw), F.fmtClock(raw), F.fmtStamp(raw), F.fmtCountdown(raw)], ['—', '—', '', '—', '—', '—'])
    assert.equal(F.timeMs(raw), 0)
  }
  assert.deepEqual([F.fmtTime('invalid'), F.fmtShort('invalid'), F.fmtClock('invalid'), F.fmtStamp('invalid')], ['invalid', '', '—', '—'])
})

test('起止时间：同一天只写一次日期，跨年带年份', () => {
  const span = (a, b) => F.fmtSpan(a?.toISOString(), b?.toISOString(), NOW)
  assert.equal(span(at(2026, 10, 15, 9, 5, 7), at(2026, 10, 15, 9, 5, 9)), '11-15 09:05:07 – 09:05:09')
  assert.equal(span(at(2026, 10, 14, 23, 59, 59), at(2026, 10, 15, 0, 0, 1)), '11-14 23:59:59 – 11-15 00:00:01')
  assert.equal(span(at(2026, 10, 14, 23, 59, 59)), '11-14 23:59:59')
  assert.equal(span(at(2025, 11, 31, 23, 59, 59), at(2026, 0, 1, 0, 0, 1)), '2025-12-31 23:59:59 – 01-01 00:00:01')
  assert.equal(span(), '')
})

test('过去的时间：各档边界，超过 7 天或在未来写日期', (t) => {
  t.mock.method(Date, 'now', () => NOW)
  for (const [seconds, text] of [
    [0, '刚刚'],
    [9, '刚刚'],
    [10, '10 秒前'],
    [59, '59 秒前'],
    [60, '1 分钟前'],
    [3599, '59 分钟前'],
    [3600, '1 小时前'],
    [86399, '23 小时前'],
    [86400, '1 天前'],
    [604799, '6 天前'],
  ]) {
    assert.equal(F.fmtRelative(NOW - seconds * 1000), text)
    assert.equal(F.fmtRelative(new Date(NOW - seconds * 1000).toISOString()), text)
  }
  for (const raw of [NOW - 604800000, NOW + 1000, null, undefined, '', 'invalid']) assert.equal(F.fmtRelative(raw), F.fmtTime(raw))
})

test('未来的时间：各档边界', () => {
  for (const [seconds, text] of [
    [-1, '已过期'],
    [0, '即将'],
    [59, '即将'],
    [60, '1 分后'],
    [3540, '59 分后'],
    [3600, '1 时后'],
    [86340, '23 时 59 分后'],
    [86400, '1 天后'],
    [180000, '2 天 2 时后'],
  ])
    assert.equal(F.fmtCountdown(new Date(NOW + seconds * 1000).toISOString(), NOW), text)
})

test('时长：剩余、已用、耗时、单次调用、设置秒数与通话计时', () => {
  assert.deepEqual([-1, null, 30_000, 12 * MIN + 5000, 60 * MIN, 80 * MIN, 24 * 60 * MIN, 26 * 60 * MIN].map(F.fmtLeft), [
    '不到 1 分',
    '不到 1 分',
    '不到 1 分',
    '12 分',
    '1 时',
    '1 时 20 分',
    '1 天',
    '1 天 2 时',
  ])
  assert.deepEqual(
    [0, 12_000, 5 * MIN, 90 * MIN, 120 * MIN, 26 * 60 * MIN].map((ms) => F.fmtElapsed(NOW - ms, NOW)),
    ['1 秒', '12 秒', '5 分', '1 时 30 分', '2 时', '1 天 2 时'],
  )
  assert.equal(F.fmtElapsed(null, NOW), '')
  assert.deepEqual([-1, undefined, 500, 9_000, 100_000, 7_500_000].map(F.fmtDuration), [null, null, '<1 秒', '9 秒', '1 分 40 秒', '2 时 5 分'])
  assert.deepEqual([null, 0, 999, 1234, 9949, 9950, 100_000].map(F.fmtLatency), ['—', '0 ms', '999 ms', '1.2 秒', '9.9 秒', '10 秒', '1 分 40 秒'])
  assert.deepEqual([null, -1, 15, 90, 240].map(F.fmtSeconds), ['—', '—', '15 秒', '1 分 30 秒', '4 分钟'])
  assert.deepEqual([-100, 0, 59_999, 65_000].map(F.fmtTimer), ['00:00', '00:00', '00:59', '01:05'])
})

test('路径里的家目录写成 ~', () => {
  for (const [path, out] of [
    ['/root/.claude/skills', '~/.claude/skills'],
    ['/Users/demo/Library/x', '~/Library/x'],
    ['/home/demo', '~'],
    ['/rootfs/x', '/rootfs/x'],
    ['/srv/Users/demo/x', '/srv/Users/demo/x'],
    [undefined, ''],
  ])
    assert.equal(F.fmtPath(path), out)
})

test('任务编号写前 8 位', () => {
  for (const [id, out] of [
    ['07cc9bae-1d22-4f5a-9a3c-0123456789ab', '07cc9bae'],
    ['delegation:6a9b81f8-1d22-4f5a-9a3c-0123456789ab', '6a9b81f8'],
    [undefined, ''],
  ])
    assert.equal(F.fmtId(id), out)
})

test('大小、数量、token 与价格', () => {
  assert.deepEqual([undefined, 0, 1023, 3482, 1048576].map(F.fmtBytes), ['—', '0 B', '1023 B', '3.4 KB', '1.0 MB'])
  assert.deepEqual([null, 0, 1234567].map(F.fmtCount), ['—', '0', '1,234,567'])
  assert.deepEqual([null, 0, 820, 96_000, 1_000_000, 1_050_000].map(F.fmtTokens), ['—', '—', '820', '96K', '1M', '1.05M'])
  for (const [n, out] of [
    [0.15428571, '0.1543'],
    [0.075, '0.075'],
    [0.1, '0.10'],
    [0.9375, '0.9375'],
    [0.0001234, '0.0001234'],
    [0.00012345, '0.0001234'],
    [0, '0.00'],
    [1, '1.00'],
    [2.5678, '2.57'],
  ])
    assert.equal(F.fmtPrice(n), out)
  for (const v of [undefined, null, Number.NaN, -1, '3']) assert.equal(F.fmtPrice(v), '—')
})
