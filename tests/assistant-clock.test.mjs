// provenance: synthetic — 固定北京时间。
import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_PATROL_TIMES, dueSlot, isQuietHours, nextSlotAfter, normalizePatrolTimes } from '../packages/assistant/assistant/lib/clock.js'
import { validateAutomation } from './config.mjs'

const at = (time) => Date.parse('2026-12-19T' + time + ':00+08:00')
test('跨日免打扰和补漏窗口', () => {
  for (const [time, quiet] of [
    ['23:00', false],
    ['23:01', true],
    ['08:59', true],
    ['09:00', false],
  ])
    assert.equal(isQuietHours(at(time)), quiet)
  assert.equal(dueSlot(at('10:00'), null), at('09:00'))
  assert.equal(dueSlot(at('10:00') + 1, null), null)
  assert.equal(dueSlot(at('09:01'), at('09:00')), null)
  assert.equal(nextSlotAfter(at('23:00')), at('09:00') + 86400000)
  assert.deepEqual(normalizePatrolTimes(['07:00', '24:00']), DEFAULT_PATROL_TIMES)
})
test('配置拒绝非法值、未知键，时点去重排序', () => {
  const config = (patrol) => validateAutomation({ enabled: true, assistant: { patrol } }, { role: 'primary' }).assistant.patrol
  assert.deepEqual(config(undefined), { enabled: true, times: DEFAULT_PATROL_TIMES, quietHours: '23:00-09:00', timeZone: 'Asia/Shanghai' })
  assert.deepEqual(config({ times: ['14:00', '08:30', '14:00'] }).times, ['08:30', '14:00'])
  for (const x of [
    { times: [] },
    { times: ['9:00'] },
    { times: ['24:00'] },
    { quietHours: '12:00-12:00' },
    { timeZone: 'Bad/Zone' },
    { typo: true },
    { enabled: null },
    null,
  ])
    assert.throws(() => config(x))
})
