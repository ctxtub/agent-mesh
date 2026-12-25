// provenance: synthetic —— 控制台「定时任务」标签模型层

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  automationOf,
  deliveryRows,
  executorLabel,
  pushLabel,
  rruleText,
  runStatusLabel,
  runsOfJob,
} from '../apps/web/src/features/assistant/automation-model.js'
import { statusOf } from '../apps/web/src/lib/status.js'

const rule = (start, r) => `DTSTART;TZID=Asia/Shanghai:${start}\nRRULE:${r}`

test('rrule 转中文短句：每小时', () => {
  assert.equal(rruleText(rule('20261110T000000', 'FREQ=HOURLY')), '每小时整点')
  assert.equal(rruleText(rule('20261110T000000', 'FREQ=HOURLY;BYMINUTE=0')), '每小时整点')
  assert.equal(rruleText(rule('20261110T001500', 'FREQ=HOURLY')), '每小时第 15 分')
  assert.equal(rruleText(rule('20261110T000000', 'FREQ=HOURLY;BYMINUTE=5')), '每小时第 05 分')
  assert.equal(rruleText(rule('20261110T000000', 'FREQ=HOURLY;INTERVAL=2;BYMINUTE=0')), '每 2 小时整点')
})

test('rrule 转中文短句：每天', () => {
  assert.equal(rruleText(rule('20261110T070000', 'FREQ=DAILY')), '每天 07:00')
  assert.equal(rruleText(rule('20261110T080000', 'FREQ=DAILY;BYHOUR=8,22;BYMINUTE=0')), '每天 08:00、22:00')
  assert.equal(rruleText(rule('20261110T070000', 'FREQ=DAILY;BYHOUR=7,12,17,22;BYMINUTE=0')), '每天 07:00、12:00、17:00、22:00')
  assert.equal(rruleText(rule('20261110T073000', 'FREQ=DAILY;BYHOUR=22,7')), '每天 07:30、22:30')
  assert.equal(rruleText(rule('20261110T070000', 'FREQ=DAILY;BYHOUR=7;BYMINUTE=0;BYDAY=MO,WE,FR')), '每周一、三、五 07:00')
})

test('rrule 转中文短句：每周', () => {
  // 2026-11-15 是周日
  assert.equal(rruleText(rule('20261115T110000', 'FREQ=WEEKLY')), '每周日 11:00')
  assert.equal(rruleText(rule('20261110T110000', 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=11;BYMINUTE=0')), '每周日 11:00')
  assert.equal(rruleText(rule('20261110T090000', 'FREQ=WEEKLY;BYDAY=SA,MO')), '每周一、六 09:00')
})

test('rrule 转不了显示原文', () => {
  assert.equal(rruleText(rule('20261110T070000', 'FREQ=DAILY;COUNT=3')), 'FREQ=DAILY;COUNT=3')
  assert.equal(rruleText(rule('20261110T070000', 'FREQ=MONTHLY;BYMONTHDAY=1')), 'FREQ=MONTHLY;BYMONTHDAY=1')
  assert.equal(rruleText(rule('20261110T070000', 'FREQ=WEEKLY;BYDAY=1MO')), 'FREQ=WEEKLY;BYDAY=1MO')
  assert.equal(rruleText('DTSTART;TZID=UTC:20261110T070000\nRRULE:FREQ=DAILY'), 'FREQ=DAILY')
  assert.equal(rruleText('garbage'), 'garbage')
  assert.equal(rruleText(''), '—')
})

test('运行状态与任务状态映射', () => {
  const expected = {
    succeeded: '已完成',
    failed: '已失败',
    running: '进行中',
    queued: '排队中',
    skipped: '已跳过',
    missed: '已错过',
    uncertain: '结果未知',
  }
  for (const [k, v] of Object.entries(expected)) {
    assert.equal(runStatusLabel(k), v)
    assert.equal(statusOf('automation', k).label, v)
  }
  assert.equal(statusOf('automation', 'succeeded').tone, 'ok')
  assert.equal(statusOf('automation', 'failed').tone, 'bad')
  assert.equal(runStatusLabel('weird'), 'weird')
})

test('投递结果中文化', () => {
  assert.deepEqual(
    deliveryRows({ complete: false, channels: { feishu: 'sent', inbox: 'failed', other: 'unknown', x: 'not_requested' } }).map((d) => `${d.label} ${d.text}`),
    ['飞书群 已送达', '收件箱 发送失败', 'other 未知'],
  )
  assert.deepEqual(deliveryRows(null), [])
})

test('6.1.4 微信渠道、静默与不推送文案、执行者兜底', () => {
  // 飞书群记 sent，微信和收件箱记 delivered，都显示「已送达」；失败时显示失败。
  assert.deepEqual(
    deliveryRows({ complete: false, channels: { wechat: 'failed', feishu: 'sent' } }).map((d) => `${d.label} ${d.text}`),
    ['微信 发送失败', '飞书群 已送达'],
  )
  assert.deepEqual(
    deliveryRows({ complete: true, channels: { wechat: 'delivered', inbox: 'delivered' } }).map((d) => `${d.label} ${d.text}`),
    ['微信 已送达', '收件箱 已送达'],
  )
  // 静默与不推送文案不同；按渠道推送的运行没有推送说明。
  assert.equal(pushLabel({ status: 'succeeded', push: 'silent' }), '静默（本次无需推送）')
  assert.equal(pushLabel({ status: 'succeeded', push: 'none' }), '不推送')
  assert.equal(pushLabel({ status: 'succeeded', push: 'channels' }), null)
  assert.equal(pushLabel({ status: 'succeeded' }), null)
  // 执行者与模型一起展示，没有执行者时显示「—」。
  assert.equal(executorLabel({ executor: 'cloud/coder' }), 'cloud/coder')
  assert.equal(executorLabel({ executor: null }), '—')
  assert.equal(executorLabel({}), '—')
  assert.equal(executorLabel(null), '—')
})

test('多节点只取开启的节点；运行按任务过滤并新到旧', () => {
  assert.equal(automationOf([{ ok: true, result: { enabled: false } }]), null)
  const runs = [
    { runId: 'a1', jobId: 'a', startedAt: '2026-12-18T01:00:00Z' },
    { runId: 'b1', jobId: 'b', startedAt: '2026-12-18T02:00:00Z' },
    { runId: 'a2', jobId: 'a', startedAt: '2026-12-18T03:00:00Z' },
    { runId: 'a0', jobId: 'a', startedAt: null, slot: '2026-12-17T03:00:00Z' },
  ]
  const data = automationOf([
    { ok: true, nodeId: 'mac', result: { enabled: false } },
    { ok: false, error: 'x' },
    { ok: true, nodeId: 'cloud', result: { enabled: true, version: 3, jobs: [{ id: 'a' }, { id: 'b' }], runs } },
  ])
  assert.equal(data.mesh.nodeId, 'cloud')
  assert.equal(data.jobs.length, 2)
  assert.deepEqual(
    runsOfJob(data.runs, 'a').map((r) => r.runId),
    ['a2', 'a1', 'a0'],
  )
})
