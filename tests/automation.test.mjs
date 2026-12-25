// provenance: synthetic — 定时任务、运行器、通知收件箱和 envfile 引用。
// 全部输入为手写合成数据（假 shell、假模型、假委派），时钟为注入的假时钟，不用 sleep。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { resolveSecretRef } from '@agent-mesh/infra/secrets'
import { Store } from '@agent-mesh/store'
import { validateJobs } from '../packages/assistant/automation/lib/jobs.js'
import { interpretProgram } from '../packages/assistant/automation/lib/runner.js'
import { AutomationService } from '../packages/assistant/automation/lib/scheduler.js'
import { Notices } from '../packages/collab/notify/lib/notices.js'
import { NotifyService } from '../packages/collab/notify/lib/service.js'
import { validateAutomation } from './config.mjs'
import { hostFixture, tmpRoot, until } from './helpers.mjs'

const DAILY_8_22 = 'DTSTART;TZID=Asia/Shanghai:20261110T080000\nRRULE:FREQ=DAILY;BYHOUR=8,22;BYMINUTE=0'
const HOURLY = 'DTSTART;TZID=Asia/Shanghai:20261109T100000\nRRULE:FREQ=HOURLY'
const at = (s) => Date.parse(s)
const CHANNELS = ['feishu', 'inbox']

function job(over = {}) {
  return {
    id: 'sop-07-usage',
    title: 'AI 用量报告',
    rrule: DAILY_8_22,
    enabled: true,
    kind: 'program',
    run: { node: 'cloud', command: 'python3 /opt/usage.py' },
    deliver: { channels: CHANNELS },
    ...over,
  }
}

/** 假环境：业务命令、通知外投和委派都可注入；calls.deliver 收集外投的消息。 */
function harness({
  store = new Store(':memory:'),
  now = at('2026-12-18T00:00:30Z'),
  exec,
  delegate = {},
  assistantTurn,
  deliverOut = { status: 'sent' },
  config,
} = {}) {
  const clock = { value: now }
  const timers = new Map()
  let serial = 0
  const calls = { exec: [], deliver: [], errors: [] }
  const settings = {
    enabled: true,
    tickMs: 15000,
    notices: { retentionDays: 30 },
    runs: { retentionDays: 90 },
    ...config,
  }
  const shellExec = async (args) => {
    calls.exec.push(args)
    return exec ? exec(args) : { exitCode: 0, stdout: '', stderr: '' }
  }
  const feishu = async (message) => {
    calls.deliver.push(message)
    return deliverOut
  }
  const senders = new Map([['feishu', feishu]])
  const notify = new NotifyService({ store, config: settings, senders, primary: null, peer: {}, audit: () => {}, now: () => clock.value })
  const service = new AutomationService({
    store,
    config: settings,
    notify,
    exec: shellExec,
    delegateSend: delegate.send ?? (async () => ({ delegationRef: 'delegation:d1' })),
    delegateStatus: delegate.status ?? (() => ({ disposition: 'pending', reply: '', error: null })),
    diagnose: (e) => calls.errors.push(e),
    now: () => clock.value,
    timers: {
      set: (fn, ms) => {
        const id = ++serial
        timers.set(id, { fn, at: clock.value + ms })
        return id
      },
      clear: (id) => timers.delete(id),
    },
  })
  if (assistantTurn) service.setAssistant(assistantTurn)
  return {
    store,
    service,
    notify,
    clock,
    calls,
    timers,
    runs: () => store.all('automation-runs').sort((a, b) => a.runId.localeCompare(b.runId)),
    notices: () => store.all('automation-notices'),
  }
}

// ---------- 通知 ----------

test('通知：同 deliveryId 内容相同幂等，不同报 delivery-id conflict；列表只给标题级字段；宿主读不到正文；ack 幂等', () => {
  const store = new Store(':memory:')
  const notices = new Notices(store, () => at('2026-12-18T00:00:00Z'))
  const input = { deliveryId: 'a:1:final', source: '天气', title: '晴', urgency: 'normal', text: '全天晴', format: 'plain' }
  const first = notices.post(input)
  assert.deepEqual(notices.post({ ...input }), first)
  assert.throws(
    () => notices.post({ ...input, text: '下雨' }),
    (e) => e.code === -32602 && e.message === 'delivery-id conflict',
  )
  const listed = notices.list({})
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].text, undefined)
  assert.equal(notices.read(first.id, { operator: true }).text, '全天晴')
  assert.equal(notices.read(first.id, { operator: false }).text, undefined)
  assert.equal(notices.ack(first.id).status, 'acked')
  assert.equal(notices.ack(first.id).status, 'acked')
  assert.throws(
    () => notices.read('nope', { operator: true }),
    (e) => e.code === -32001,
  )
})

// ---------- 任务定义 ----------

test('任务定义校验：缺省值、字段路径报错、run 未登记键与不认识的类型拒绝', () => {
  const [j] = validateJobs([job()], CHANNELS)
  assert.equal(j.timeoutMs, 900000)
  assert.equal(j.misfireGraceMs, 1800000)
  assert.deepEqual(j.deliver, { channels: ['feishu', 'inbox'], format: 'plain', urgency: 'normal', onFailure: 'deliver' })
  assert.throws(() => validateJobs([job({ run: { node: 'cloud', command: 'x', extra: 1 } })], CHANNELS), /jobs\[0\]\.run\.extra: is not a supported field/)
  assert.throws(() => validateJobs([job({ rrule: 'RRULE:FREQ=DAILY' })], CHANNELS), /jobs\[0\]\.rrule: rrule:/)
  assert.throws(() => validateJobs([job(), job()], CHANNELS), /duplicate id/)
  assert.throws(() => validateJobs([job({ kind: 'summarize' })], CHANNELS), /jobs\[0\]\.kind: must be one of/)
  assert.throws(() => validateJobs([job({ deliver: { channels: ['wechat'] } })], CHANNELS), /jobs\[0\]\.deliver\.channels\[0\]/)
})

test('set/history/rollback：版本递增全部保留，回滚作为新版本写入', async () => {
  const { service } = harness()
  await service.jobs.set([job({ enabled: false })], { by: 'cloud/@operator', note: '首次' })
  await service.jobs.set([job({ enabled: false, title: '改名' })], { by: 'cloud/@operator' })
  const back = await service.jobs.rollback(1, { by: 'cloud/@operator' })
  assert.equal(back.version, 3)
  assert.equal(service.jobs.jobs()[0].title, 'AI 用量报告')
  assert.deepEqual(
    service.jobs.history().items.map((i) => [i.version, i.note ?? null, i.jobCount]),
    [
      [3, 'rollback to v1', 1],
      [2, null, 1],
      [1, '首次', 1],
    ],
  )
  await assert.rejects(service.jobs.rollback(9, { by: 'x' }), (e) => e.code === -32001)
})

// ---------- 调度循环 ----------

test('调度：启用不补旧时隙；到点建运行（runId 唯一），程序输出按正文投递', async () => {
  // 北京 08:00:30 启用：08:00 那个时隙已过，不触发。
  const h = harness({ exec: () => ({ exitCode: 0, stdout: '# 今日用量\n总计 42\n', stderr: '' }) })
  await h.service.jobs.set([job()], { by: 'op' })
  await h.service.tick()
  assert.equal(h.runs().length, 0)
  h.clock.value = at('2026-12-18T14:00:05Z') // 北京 22:00:05
  await h.service.tick()
  await h.service.idle()
  const [run] = h.runs()
  assert.equal(run.runId, 'sop-07-usage:2026-12-18T14:00:00.000Z')
  assert.equal(run.status, 'succeeded')
  assert.equal(run.trigger, 'schedule')
  assert.deepEqual(run.delivery, { complete: true, channels: { feishu: 'sent', inbox: 'delivered' } })
  assert.equal(h.calls.exec[0].maxOutputBytes, 262144)
  assert.deepEqual(h.calls.deliver, [{ text: '# 今日用量\n总计 42', format: 'plain' }])
  const [notice] = h.notices()
  assert.deepEqual([notice.source, notice.title, notice.urgency], ['AI 用量报告', '今日用量', 'normal'])
  assert.equal(notice.deliveryId, 'sop-07-usage:2026-12-18T22:00+08:00:final')
  // 同一时隙再 tick 不重跑。
  await h.service.tick()
  await h.service.idle()
  assert.equal(h.runs().length, 1)
})

test('调度：宽限内补最近一个，更早的记 missed（最多 5 条，其余计数）；超出宽限只记 missed', async () => {
  const h = harness()
  await h.service.jobs.set([job()], { by: 'op' })
  // 进度停在 12-14 08:00（北京），此后错过 8 个时隙后到达 12-18 22:00。
  h.service.jobs.putState('sop-07-usage', { lastSlot: at('2026-12-14T00:00:00Z'), enabledAt: at('2026-12-01T00:00:00Z') })
  h.clock.value = at('2026-12-18T14:10:00Z')
  await h.service.tick()
  await h.service.idle()
  const runs = h.runs()
  const missed = runs.filter((r) => r.status === 'missed')
  assert.equal(missed.length, 5)
  assert.match(missed.at(-1).reason, /3 earlier slots also missed/)
  assert.equal(runs.filter((r) => r.status === 'succeeded').length, 1)
  assert.equal(h.service.jobs.state('sop-07-usage').lastSlot, at('2026-12-18T14:00:00Z'))
  // 下一时隙 12-19 00:00Z，到 01:00Z 才 tick：超出 30 分钟宽限，只记 missed。
  h.clock.value = at('2026-12-19T01:00:00Z')
  await h.service.tick()
  await h.service.idle()
  const last = h.store.get('automation-runs', 'sop-07-usage:2026-12-19T00:00:00.000Z')
  assert.equal(last.status, 'missed')
  assert.match(last.reason, /outside misfire grace/)
})

test('调度：上一次还在 running 时新时隙记 skipped', async () => {
  let release
  const h = harness({
    exec: () =>
      new Promise((r) => {
        release = () => r({ exitCode: 0, stdout: '', stderr: '' })
      }),
  })
  await h.service.jobs.set([job({ rrule: HOURLY })], { by: 'op' })
  h.clock.value = at('2026-12-18T01:00:10Z')
  await h.service.tick()
  h.clock.value = at('2026-12-18T02:00:10Z')
  await h.service.tick()
  const skipped = h.store.get('automation-runs', 'sop-07-usage:2026-12-18T02:00:00.000Z')
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.reason, 'previous run still running')
  release()
  await h.service.idle()
  assert.equal(h.store.get('automation-runs', 'sop-07-usage:2026-12-18T01:00:00.000Z').status, 'succeeded')
})

test('重启：running → uncertain，写通知并按 onFailure 外投，不重跑', async () => {
  const h = harness()
  await h.service.jobs.set([job()], { by: 'op' })
  h.store.put('automation-runs', 'sop-07-usage:2026-12-18T00:00:00.000Z', {
    runId: 'sop-07-usage:2026-12-18T00:00:00.000Z',
    jobId: 'sop-07-usage',
    jobVersion: 1,
    slot: '2026-12-18T00:00:00.000Z',
    trigger: 'schedule',
    status: 'running',
    createdAt: '2026-12-18T00:00:00.000Z',
    startedAt: '2026-12-18T00:00:00.000Z',
    finishedAt: null,
    exitCode: null,
    model: null,
    attempts: [],
    reason: null,
    outputExcerpt: null,
    noticeId: null,
    delivery: null,
    delegationRef: null,
  })
  await h.service.recover()
  const run = h.runs()[0]
  assert.equal(run.status, 'uncertain')
  assert.match(run.reason, /^daemon restarted during run/)
  assert.equal(h.calls.exec.length, 0)
  assert.equal(h.calls.deliver.length, 1)
  const [notice] = h.notices()
  assert.deepEqual([notice.title, notice.urgency, notice.deliveryId], ['AI 用量报告 结果不明', 'urgent', 'sop-07-usage:2026-12-18T08:00+08:00:failure'])
})

test('超时：普通任务记 failed，mutating 任务记 uncertain', async () => {
  for (const mutating of [false, true]) {
    const h = harness({ exec: () => new Promise(() => {}) })
    await h.service.jobs.set([job({ mutating, deliver: { channels: [], onFailure: 'silent' } })], { by: 'op' })
    const { runId } = h.service.run({ id: 'sop-07-usage' })
    const [timer] = [...h.timers.values()]
    timer.fn()
    await h.service.idle()
    const run = h.store.get('automation-runs', runId)
    assert.equal(run.status, mutating ? 'uncertain' : 'failed')
    assert.match(run.reason, /运行超时（900000 毫秒）/)
    assert.equal(h.calls.deliver.length, 0)
    assert.equal(h.notices().length, 1)
  }
})

// ---------- 登记与重启补跑 ----------

const DUE = 'sop-07-usage:2026-12-18T14:00:00.000Z'
/** 让下一次写入某个桶时抛错一次；其余写入照常。 */
function failPutOnce(t, store, bucket) {
  const put = store.put.bind(store)
  const mock = t.mock.method(store, 'put', (name, key, value) => {
    if (name !== bucket) return put(name, key, value)
    mock.mock.restore()
    throw new Error(`写入 ${bucket} 失败`)
  })
}

test('到点登记：写运行记录失败时时隙进度不前进，下一轮照常触发一次', async (t) => {
  const h = harness()
  t.after(() => h.store.close())
  await h.service.jobs.set([job()], { by: 'op' })
  const before = h.service.jobs.state('sop-07-usage')
  h.clock.value = at('2026-12-18T14:00:05Z')
  failPutOnce(t, h.store, 'automation-runs')
  await h.service.tick()
  assert.equal(h.calls.errors[0].message, '写入 automation-runs 失败')
  assert.deepEqual(h.service.jobs.state('sop-07-usage'), before)
  assert.deepEqual(h.runs(), [])
  assert.equal(h.calls.exec.length, 0)
  h.clock.value += 15000
  await h.service.tick()
  await h.service.idle()
  await h.service.tick()
  assert.deepEqual(
    h.runs().map((r) => [r.runId, r.status]),
    [[DUE, 'succeeded']],
  )
  assert.equal(h.calls.exec.length, 1)
  assert.equal(h.service.jobs.state('sop-07-usage').lastSlot, at('2026-12-18T14:00:00Z'))
})

/** 登记已提交、开始执行前守护退出：写 running 失败会留下同样的现场。 */
async function queuedAtExit(t) {
  const h = harness()
  t.after(() => h.store.close())
  await h.service.jobs.set([job()], { by: 'op' })
  h.clock.value = at('2026-12-18T14:00:05Z')
  const put = h.store.put.bind(h.store)
  const mock = t.mock.method(h.store, 'put', (bucket, key, value) => {
    if (bucket === 'automation-runs' && value.status === 'running') throw new Error('进程退出')
    return put(bucket, key, value)
  })
  await h.service.tick()
  mock.mock.restore()
  await h.service.close()
  const [run] = h.runs()
  assert.deepEqual([run.runId, run.status, run.startedAt], [DUE, 'queued', null])
  assert.equal(h.service.jobs.state('sop-07-usage').lastSlot, at('2026-12-18T14:00:00Z'))
  assert.equal(h.calls.exec.length, 0)
  return h.store
}

test('重启：已登记未开始的运行只补跑一次；超出宽限记 missed；任务停用或删除记 skipped', async (t) => {
  for (const { name, now, prepare, status, reason, execs } of [
    { name: '宽限内', now: '2026-12-18T14:29:00Z', status: 'succeeded', reason: null, execs: 1 },
    { name: '超出宽限', now: '2026-12-18T14:31:00Z', status: 'missed', reason: /outside misfire grace/, execs: 0 },
    {
      name: '已停用',
      now: '2026-12-18T14:01:00Z',
      prepare: (jobs) => jobs.disable('sop-07-usage', { by: 'op' }),
      status: 'skipped',
      reason: /removed or disabled/,
      execs: 0,
    },
    { name: '已删除', now: '2026-12-18T14:01:00Z', prepare: (jobs) => jobs.set([], { by: 'op' }), status: 'skipped', reason: /removed or disabled/, execs: 0 },
  ]) {
    const store = await queuedAtExit(t)
    const h = harness({ store, now: at(now) })
    await prepare?.(h.service.jobs)
    h.service.start()
    await h.service.idle()
    assert.equal(h.runs()[0].status, 'queued', name)
    for (let i = 0; i < 2; i++) {
      await h.service.tick()
      await h.service.idle()
    }
    const [run, ...rest] = h.runs()
    assert.deepEqual(rest, [], name)
    assert.deepEqual([run.runId, run.status], [DUE, status], name)
    if (reason) assert.match(run.reason, reason, name)
    else assert.equal(run.reason, null, name)
    assert.ok(run.finishedAt, name)
    assert.equal(h.calls.exec.length, execs, name)
    assert.deepEqual(h.calls.errors, [], name)
    await h.service.close()
  }
})

test('重启：已开始的运行记结果不明，后续各轮都不重跑', async (t) => {
  const started = Promise.withResolvers()
  const h = harness({
    exec: () => {
      started.resolve()
      return new Promise(() => {})
    },
  })
  t.after(() => h.store.close())
  await h.service.jobs.set([job()], { by: 'op' })
  h.clock.value = at('2026-12-18T14:00:05Z')
  await h.service.tick()
  await started.promise
  await h.service.close()
  assert.equal(h.runs()[0].status, 'running')
  const restarted = harness({ store: h.store, now: at('2026-12-18T14:01:00Z') })
  restarted.service.start()
  await restarted.service.idle()
  for (let i = 0; i < 2; i++) {
    await restarted.service.tick()
    await restarted.service.idle()
  }
  assert.deepEqual(
    restarted.runs().map((r) => [r.runId, r.status]),
    [[DUE, 'uncertain']],
  )
  assert.equal(restarted.calls.exec.length, 0)
  await restarted.service.close()
})

test('任务定义写入中途失败时整体回滚：当前定义、版本历史与时隙进度都不变', async (t) => {
  const h = harness()
  t.after(() => h.store.close())
  await h.service.jobs.set([job()], { by: 'op', note: '首次' })
  const snapshot = () => ['automation-jobs', 'automation-jobs-versions', 'automation-job-state'].map((bucket) => h.store.all(bucket))
  const before = snapshot()
  const next = [job({ title: '改名', rrule: HOURLY }), job({ id: 'added' })]
  for (const bucket of ['automation-jobs', 'automation-job-state']) {
    failPutOnce(t, h.store, bucket)
    await assert.rejects(h.service.jobs.set(next, { by: 'op' }), new RegExp(`写入 ${bucket} 失败`))
    assert.deepEqual(snapshot(), before)
  }
  assert.equal((await h.service.jobs.set(next, { by: 'op' })).version, 2)
  assert.deepEqual(
    h.service.jobs.jobs().map((j) => j.title),
    ['改名', 'AI 用量报告'],
  )
})

// ---------- program 判定 ----------

test('program 四种判定：空输出、末行信封、整段正文、失败说明', () => {
  const j = validateJobs([job()], CHANNELS)[0]
  assert.deepEqual(interpretProgram(j, { exitCode: 0, stdout: ' \n', stderr: '' }), { kind: 'empty' })
  assert.equal(interpretProgram(j, { exitCode: 0, stdout: 'log\n{"silent":true}\n' }).kind, 'silent')
  const env = interpretProgram(j, { exitCode: 0, stdout: '正文一\n正文二\n{"title":"一句话","urgency":"urgent","format":"markdown"}\n' })
  assert.deepEqual(env.message, { title: '一句话', text: '正文一\n正文二', urgency: 'urgent', format: 'markdown' })
  const whole = interpretProgram(j, { exitCode: 0, stdout: '\n## **配额** 刷新完成\n明细\n' })
  assert.equal(whole.message.title, '配额 刷新完成')
  assert.equal(whole.message.text, '## **配额** 刷新完成\n明细')
  // 不是信封（多余键）：当正文。
  assert.equal(interpretProgram(j, { exitCode: 0, stdout: '{"foo":1}' }).message.text, '{"foo":1}')
  const failed = interpretProgram(j, { exitCode: 3, stdout: 'out', stderr: Array.from({ length: 30 }, (_, i) => `e${i}`).join('\n') })
  assert.equal(failed.kind, 'failure')
  assert.match(failed.text, /^AI 用量报告 运行失败：命令报错（错误码 3）\n\ne10\n/)
  assert.match(failed.text, /e29$/)
  // 不是自己退出的写明怎么结束的
  for (const [exitReason, text] of [
    ['timeout', '执行超时'],
    ['disconnected', '连接中断'],
    ['killed', '被终止'],
    ['unknown', '没有正常结束'],
  ])
    assert.equal(interpretProgram(j, { exitCode: null, exitReason, stdout: '' }).text, `AI 用量报告 运行失败：${text}`)
})

test('信封里的文件随正文发到群里，并记在通知上；不是绝对路径的不算信封', async () => {
  const h = harness({ exec: () => ({ exitCode: 0, stdout: '周报\n{"title":"本周","files":["/tmp/周报.pdf"]}\n', stderr: '' }) })
  await h.service.jobs.set([job()], { by: 'op' })
  h.service.run({ id: 'sop-07-usage' })
  await h.service.idle()
  assert.deepEqual(h.calls.deliver, [{ text: '周报', format: 'plain', files: ['/tmp/周报.pdf'] }])
  assert.deepEqual(h.notices()[0].files, ['/tmp/周报.pdf'])
  const j = validateJobs([job()], CHANNELS)[0]
  for (const files of [[], null])
    assert.deepEqual(interpretProgram(j, { exitCode: 0, stdout: JSON.stringify({ title: '本周', text: '正文', files }) }, true).message, {
      title: '本周',
      text: '正文',
      urgency: 'normal',
      format: 'plain',
    })
  for (const files of [['周报.pdf'], '/tmp/周报.pdf', Array(11).fill('/tmp/a')]) {
    const stdout = JSON.stringify({ text: '正文', files })
    assert.equal(interpretProgram(j, { exitCode: 0, stdout }).message.text, stdout)
  }
})

test('program 失败：失败说明 urgent 外投；onFailure silent 只写通知', async () => {
  const h = harness({ exec: () => ({ exitCode: 1, stdout: '', stderr: 'boom' }) })
  await h.service.jobs.set([job(), job({ id: 'quiet', deliver: { channels: ['feishu'], onFailure: 'silent' } })], { by: 'op' })
  h.service.run({ id: 'sop-07-usage' })
  h.service.run({ id: 'quiet' })
  await h.service.idle()
  assert.equal(h.calls.deliver.length, 1)
  assert.deepEqual(h.calls.deliver[0], { title: 'AI 用量报告 运行失败', text: '命令报错（错误码 1）\n\nboom', format: 'plain', from: '定时任务' })
  assert.match(h.notices()[0].text, /运行失败：命令报错（错误码 1）\n\nboom/)
  assert.deepEqual(
    h.notices().map((n) => n.urgency),
    ['urgent', 'urgent'],
  )
  assert.ok(h.runs().every((r) => r.status === 'failed' && r.trigger === 'manual'))
})

test('job.run：deliver:false 只写通知；补跑时隙必须 confirmUnsent 且已成功的拒绝', async () => {
  const h = harness({ exec: () => ({ exitCode: 0, stdout: '报告\n', stderr: '' }) })
  await h.service.jobs.set([job()], { by: 'op' })
  const manual = h.service.run({ id: 'sop-07-usage', deliver: false })
  assert.match(manual.runId, /^sop-07-usage:manual:2026-12-18T00:00:30\.000Z$/)
  await h.service.idle()
  assert.equal(h.calls.deliver.length, 0)
  assert.deepEqual(h.notices()[0].channels, { inbox: 'not_requested' })
  assert.equal(h.notices()[0].deliveryId, 'sop-07-usage:2026-12-18T08:00:30+08:00:final')
  assert.throws(() => h.service.run({ id: 'sop-07-usage', slot: '2026-12-18T00:00:00Z' }), /confirmUnsent/)
  assert.throws(() => h.service.run({ id: 'sop-07-usage', slot: '2026-12-18T00:05:00Z', confirmUnsent: true }), /not a planned occurrence/)
  const retry = h.service.run({ id: 'sop-07-usage', slot: '2026-12-18T00:00:00Z', confirmUnsent: true })
  assert.equal(retry.runId, 'sop-07-usage:2026-12-18T00:00:00.000Z')
  await h.service.idle()
  assert.equal(h.store.get('automation-runs', retry.runId).trigger, 'retry')
  assert.throws(
    () => h.service.run({ id: 'sop-07-usage', slot: '2026-12-18T00:00:00Z', confirmUnsent: true }),
    (e) => e.code === -32004 && /succeeded/.test(e.message),
  )
})

// ---------- delegate ----------

function collectedJob(run = {}, over = {}) {
  return job({
    id: 'weather',
    title: '天气',
    kind: 'delegate',
    rrule: DAILY_8_22,
    run: { to: 'mac/coder', collect: { node: 'cloud', command: 'collect' }, instructions: '写成简报', ...run },
    ...over,
  })
}

const materialsExec = (args) =>
  args.command === 'collect' ? { exitCode: 0, stdout: '\n\n气温 3-9 度\n小雨\n\n', stderr: '' } : { exitCode: 0, stdout: 'PROMPT', stderr: '' }

test('delegate：发出不等，tick 查到 completed 后投递回复；失败终态与超时', async () => {
  let status = { disposition: 'pending', reply: '', error: null }
  const sent = []
  const h = harness({
    delegate: {
      send: async (args) => {
        sent.push(args)
        return { delegationRef: 'delegation:d1', disposition: 'pending' }
      },
      status: () => status,
    },
  })
  await h.service.jobs.set(
    [job({ id: 'robot', kind: 'delegate', run: { to: 'mac/coder', text: '写日报', model: { id: 'gpt-x' } }, deliver: { channels: ['feishu', 'inbox'] } })],
    { by: 'op' },
  )
  const { runId } = h.service.run({ id: 'robot' })
  await h.service.idle()
  assert.deepEqual(sent, [{ to: 'mac/coder', text: '写日报', model: { id: 'gpt-x' } }])
  assert.equal(h.store.get('automation-runs', runId).status, 'running')
  assert.equal(h.store.get('automation-runs', runId).delegationRef, 'delegation:d1')
  await h.service.tick()
  assert.equal(h.store.get('automation-runs', runId).status, 'running')
  status = { disposition: 'completed', reply: '# 日报\n内容', error: null }
  await h.service.tick()
  const done = h.store.get('automation-runs', runId)
  assert.equal(done.status, 'succeeded')
  assert.equal(done.outputExcerpt, '# 日报\n内容')
  assert.deepEqual(h.calls.deliver, [{ text: '# 日报\n内容', format: 'markdown' }])
  assert.deepEqual([h.notices()[0].title, h.notices()[0].channels.inbox], ['日报', 'delivered'])
  const h2 = harness({ delegate: { status: () => ({ disposition: 'pending', reply: '', error: null }) } })
  await h2.service.jobs.set([job({ id: 'robot', kind: 'delegate', timeoutMs: 60000, run: { to: 'mac/coder', text: 'x' }, deliver: { channels: [] } })], {
    by: 'op',
  })
  const second = h2.service.run({ id: 'robot' })
  await h2.service.idle()
  h2.clock.value += 61000
  await h2.service.tick()
  assert.equal(h2.store.get('automation-runs', second.runId).status, 'uncertain')
  const h3 = harness({ delegate: { status: () => ({ disposition: 'failed', reply: '', error: 'host crashed' }) } })
  await h3.service.jobs.set([job({ id: 'robot', kind: 'delegate', run: { to: 'mac/coder', text: 'x' }, deliver: { channels: [] } })], { by: 'op' })
  const third = h3.service.run({ id: 'robot' })
  await h3.service.idle()
  await h3.service.tick()
  const failed = h3.store.get('automation-runs', third.runId)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.reason, 'host crashed')
})

// ---------- 观察段与宿主身份 ----------

test('观察段形状：operator 带 outputExcerpt，宿主身份不带这个键', async () => {
  const h = harness({ exec: () => ({ exitCode: 0, stdout: '机密正文\n', stderr: '' }) })
  await h.service.jobs.set([job()], { by: 'op' })
  h.service.run({ id: 'sop-07-usage' })
  await h.service.idle()
  const op = h.service.observe(true)
  assert.deepEqual(Object.keys(op), ['enabled', 'version', 'now', 'jobs', 'runs'])
  assert.deepEqual(Object.keys(op.jobs[0]), ['id', 'title', 'kind', 'enabled', 'mutating', 'rrule', 'nextRunAt', 'lastRun', 'recentRuns', 'lastFailedAt'])
  assert.equal(op.jobs[0].recentRuns[0].runId, op.runs[0].runId)
  assert.equal(op.jobs[0].lastFailedAt, null)
  assert.equal(op.jobs[0].nextRunAt, '2026-12-18T14:00:00.000Z')
  assert.equal(op.runs[0].outputExcerpt, '机密正文')
  const host = h.service.observe(false)
  assert.equal(Object.hasOwn(host.runs[0], 'outputExcerpt'), false)
  assert.equal(JSON.stringify(host).includes('机密正文'), false)
  assert.equal(Object.hasOwn(h.service.runs({}, false).items[0], 'outputExcerpt'), false)
  assert.equal(Object.hasOwn(h.service.show('sop-07-usage', false).runs[0], 'outputExcerpt'), false)
  // 任务正文、命令和投递配置只给 operator。
  assert.deepEqual(Object.keys(h.service.show('sop-07-usage', false).job), ['id', 'title', 'kind', 'enabled', 'mutating', 'rrule'])
  assert.ok(h.service.show('sop-07-usage', true).job.run)
  assert.equal(Object.hasOwn(h.service.list(false).jobs[0], 'run'), false)
})

// ---------- 存储保留 ----------

test('保留清理：启动时按配置天数清理，运行记录按 finishedAt（未结束的不删），通知按 created', async (t) => {
  const { host, store } = await hostFixture(t, {
    config: { automation: { enabled: true, tickMs: 300000, notices: { retentionDays: 30 }, runs: { retentionDays: 90 } } },
  })
  const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString()
  store.put('automation-runs', 'old', { runId: 'old', status: 'succeeded', finishedAt: daysAgo(91) })
  store.put('automation-runs', 'open', { runId: 'open', status: 'succeeded', finishedAt: null })
  store.put('automation-runs', 'new', { runId: 'new', status: 'succeeded', finishedAt: daysAgo(89) })
  store.put('automation-notices', 'n-old', { title: 'n-old', created: daysAgo(31) })
  store.put('automation-notices', 'n-new', { title: 'n-new', created: daysAgo(29) })
  host.start()
  const report = await until(() => store.all('diagnostics').find((r) => r.kind === 'storage-retention'))
  assert.equal(report.deleted['automation-runs'], 1)
  assert.equal(report.deleted['automation-notices'], 1)
  assert.deepEqual(
    store
      .all('automation-runs')
      .map((r) => r.runId)
      .sort(),
    ['new', 'open'],
  )
  assert.deepEqual(
    store.all('automation-notices').map((r) => r.title),
    ['n-new'],
  )
})

// ---------- 密钥 ----------

test('envfile: 解析（注释、引号、缺失为空）', async () => {
  const dir = tmpRoot()
  const file = join(dir, '.env')
  writeFileSync(file, '# comment\n\nOTHER=1\nGATEWAY_API_KEY="fixture-secret-value"\n', { mode: 0o600 })
  assert.equal(resolveSecretRef(`envfile:${file}#GATEWAY_API_KEY`), 'fixture-secret-value')
  assert.equal(resolveSecretRef(`envfile:${file}#MISSING`), '')
  assert.equal(resolveSecretRef(`envfile:${join(dir, 'none')}#GATEWAY_API_KEY`), '')
  assert.equal(resolveSecretRef('env:FIXTURE_X', { FIXTURE_X: 'v' }), 'v')
  writeFileSync(file, "GATEWAY_API_KEY='changed-fixture'\n", { mode: 0o600 })
  assert.equal(resolveSecretRef(`envfile:${file}#GATEWAY_API_KEY`), 'changed-fixture')
})

// ---------- 配置 ----------

test('automation 配置：从节点开启报错，缺省值，未知键拒绝', () => {
  const primary = { role: 'primary', primary: null }
  assert.throws(() => validateAutomation({ enabled: true }, { role: 'secondary', primary: 'cloud' }), /only allowed on the primary/)
  assert.doesNotThrow(() => validateAutomation({ enabled: false }, { role: 'secondary', primary: 'cloud' }))
  const c = validateAutomation({ enabled: true }, primary)
  assert.deepEqual([c.tickMs, c.notices.retentionDays, c.runs.retentionDays], [15000, 30, 90])
  for (const key of ['extra', 'models', 'digest', 'frontdesk'])
    assert.throws(() => validateAutomation({ enabled: true, [key]: {} }, primary), new RegExp(`automation\\.${key} is not supported`))
  assert.throws(() => validateAutomation({ tickMs: 500 }, primary), /1000\.\.300000/)
})

// ---------- 投递后提交 ----------

const commit = { node: 'cloud', command: 'commit {runToken}', timeoutMs: 1234 }
const program = { node: 'cloud', command: 'collect {runToken} {other} {runToken}', commit }

test('commit 与 collect 共用步骤校验，禁止嵌套', () => {
  for (const spec of [job({ run: program }), collectedJob({ commit })]) {
    assert.deepEqual(validateJobs([spec], CHANNELS)[0].run.commit, commit)
    for (const bad of [null, { ...commit, command: ' ' }, { ...commit, timeoutMs: 999 }, { ...commit, commit }]) {
      assert.throws(() => validateJobs([{ ...spec, run: { ...spec.run, commit: bad } }], CHANNELS), /jobs\[0\]\.run\.commit/)
    }
  }
  assert.throws(() => validateJobs([collectedJob({ collect: program })], CHANNELS), /collect.commit/)
})

test('程序与委派：静默或确认送达才提交，三处命令使用同一运行令牌，提示词路径不替换', async () => {
  const { commit: _, ...collect } = program
  for (const delegated of [false, true]) {
    for (const silent of [true, false]) {
      const h = harness({
        delegate: { status: () => ({ disposition: 'completed', reply: JSON.stringify({ title: '结果', text: '正文', silent }) }) },
        exec: ({ command }) => {
          if (command.startsWith('commit')) assert.equal(h.calls.deliver.length, silent ? 0 : 1)
          return { exitCode: 0, stdout: silent ? '{"silent":true}' : '正文' }
        },
      })
      const spec = delegated ? collectedJob({ collect, commit, promptFiles: [{ node: 'cloud', path: '/{runToken}' }] }) : job({ run: program })
      await h.service.jobs.set([spec], { by: 'op' })
      const { runId } = h.service.run({ id: spec.id })
      await h.service.idle()
      await h.service.tick()
      const token = createHash('sha256').update(runId).digest('hex').slice(0, 16)
      assert.deepEqual(
        h.calls.exec.map((x) => x.command),
        [`collect ${token} {other} ${token}`, ...(delegated ? ["cat -- '/{runToken}'"] : []), `commit ${token}`],
      )
      assert.equal(h.calls.exec.at(-1).timeoutMs, 1234)
      assert.deepEqual(h.runs()[0].commit, { ok: true, exitCode: 0, reason: null })
      assert.equal(h.service.observe(true).runs[0].commit.ok, true)
      assert.equal(h.notices().length, silent ? 0 : 1)
    }
  }
})

test('没有提交命令、试跑、失败、仅通知、投递不完整或结果不明、通知写入失败均不提交', async () => {
  for (const options of [
    { commit: false },
    { deliver: false },
    { deliver: false, stdout: '' },
    { exitCode: 1 },
    { channels: [] },
    { deliverOut: { status: 'failed', error: '拒绝' } },
    { deliverOut: { status: 'unknown', error: '超时' } },
    { postFailure: true },
  ]) {
    const h = harness({ exec: () => ({ exitCode: options.exitCode ?? 0, stdout: options.stdout ?? '正文' }), deliverOut: options.deliverOut })
    const spec = options.commit === false ? job() : job({ run: program })
    if (options.channels) spec.deliver.channels = options.channels
    if (options.postFailure)
      h.notify.inbox.post = () => {
        throw new Error('写入失败')
      }
    await h.service.jobs.set([spec], { by: 'op' })
    h.service.run({ id: spec.id, deliver: options.deliver })
    await h.service.idle()
    assert.equal(h.calls.exec.length, 1)
    assert.equal(h.runs()[0].commit, null)
  }
})

test('提交失败单独紧急告警，不受 onFailure 限制，保留原成功结果与回执', async () => {
  for (const throws of [false, true]) {
    const h = harness({
      exec: ({ command }) => {
        if (command.startsWith('collect')) return { exitCode: 0, stdout: '正文' }
        if (throws) throw new Error('提交中断')
        return { exitCode: 9, stderr: '错'.repeat(600) }
      },
    })
    const spec = job({ run: program, deliver: { channels: ['inbox'], onFailure: 'silent' } })
    await h.service.jobs.set([spec], { by: 'op' })
    h.service.run({ id: spec.id, slot: '2026-12-18T00:00:00Z', confirmUnsent: true })
    await h.service.idle()
    const [run] = h.runs()
    assert.equal(run.status, 'succeeded')
    assert.equal(run.delivery.complete, true)
    assert.equal(run.exitCode, 0)
    assert.deepEqual(run.commit, { ok: false, exitCode: throws ? null : 9, reason: throws ? '提交中断' : '错'.repeat(500) })
    assert.deepEqual(h.service.observe(true).runs[0].commit, run.commit)
    assert.equal(h.service.observe(false).runs[0].commit.reason, null)
    assert.equal(h.service.show(spec.id, false).runs[0].commit.reason, null)
    assert.equal(h.service.runs({}, false).items[0].commit.reason, null)
    const alert = h.notices().find((n) => n.id !== run.noticeId)
    assert.equal(alert.deliveryId, 'sop-07-usage:2026-12-18T08:00+08:00:commit-failure')
    assert.equal(alert.title, 'AI 用量报告 状态提交失败')
    assert.equal(alert.urgency, 'urgent')
    // 只进收件箱的告警就是这条通知本身，不发飞书。
    assert.equal(h.calls.deliver.length, 0)
    assert.equal(alert.channels.inbox, 'delivered')
  }
})

test('主运行超时后迟到的采集结果不能触发提交，提交阶段超时保留主运行成功', async () => {
  for (const duringCommit of [false, true]) {
    const ready = Promise.withResolvers()
    const late = Promise.withResolvers()
    const h = harness({
      exec: ({ command }) => {
        if (command.startsWith('collect') && duringCommit) return { exitCode: 0, stdout: '' }
        ready.resolve()
        return late.promise
      },
    })
    await h.service.jobs.set([job({ run: program, mutating: true })], { by: 'op' })
    h.service.run({ id: 'sop-07-usage' })
    await ready.promise
    ;[...h.timers.values()][0].fn()
    await h.service.idle()
    late.resolve({ exitCode: 0, stdout: '正文' })
    const [run] = h.runs()
    assert.equal(run.status, duringCommit ? 'succeeded' : 'uncertain')
    assert.deepEqual(run.commit, duringCommit ? { ok: false, exitCode: null, reason: 'timeout' } : null)
    assert.equal(h.calls.exec.length, duringCommit ? 2 : 1)
  }
})

test('提交告警记录渠道时出错，仍保留主任务成功与提交失败', async () => {
  const h = harness({ exec: ({ command }) => ({ exitCode: command.startsWith('collect') ? 0 : 1, stdout: '' }) })
  h.notify.inbox.setChannels = () => {
    throw new Error('写回渠道失败')
  }
  await h.service.jobs.set([job({ run: program })], { by: 'op' })
  h.service.run({ id: 'sop-07-usage' })
  await h.service.idle()
  assert.equal(h.runs()[0].status, 'succeeded')
  assert.equal(h.runs()[0].commit.ok, false)
  assert.equal(h.calls.errors[0].message, '写回渠道失败')
})

// ---------- 定时任务种类 assistant ----------

function assistantJob(over = {}) {
  return {
    id: 'assistant-daily',
    title: '每日巡检提醒',
    rrule: DAILY_8_22,
    enabled: true,
    kind: 'assistant',
    run: { text: '检查今天的待办事项' },
    ...over,
  }
}

test('assistant 种类校验：只允许 run.text（1..2000），拒绝 mutating:true、deliver与未知键', () => {
  const [valid] = validateJobs([assistantJob()], CHANNELS)
  assert.equal(valid.kind, 'assistant')
  assert.equal(valid.mutating, false)
  assert.equal(valid.deliver, undefined)
  assert.deepEqual(valid.run, { text: '检查今天的待办事项' })
  assert.equal(validateJobs([assistantJob({ run: { text: '字'.repeat(2000) } })], CHANNELS)[0].run.text.length, 2000)

  assert.throws(() => validateJobs([assistantJob({ run: {} })], CHANNELS), /jobs\[0\]\.run\.text/)
  assert.throws(() => validateJobs([assistantJob({ run: { text: '' } })], CHANNELS), /jobs\[0\]\.run\.text/)
  assert.throws(() => validateJobs([assistantJob({ run: { text: '   ' } })], CHANNELS), /jobs\[0\]\.run\.text: must not be blank/)
  assert.throws(() => validateJobs([assistantJob({ run: { text: '字'.repeat(2001) } })], CHANNELS), /jobs\[0\]\.run\.text/)
  assert.throws(() => validateJobs([assistantJob({ run: { text: 'ok', extra: 1 } })], CHANNELS), /jobs\[0\]\.run\.extra: is not a supported field/)
  assert.throws(() => validateJobs([assistantJob({ mutating: true })], CHANNELS), /jobs\[0\]\.mutating: must be false for assistant jobs/)
  assert.throws(() => validateJobs([assistantJob({ deliver: { channels: [] } })], CHANNELS), /jobs\[0\]\.deliver: is not allowed for assistant jobs/)
})

test('assistant 种类到点入队记 succeeded，不写通知不投递；job run --no-deliver 同样只入队', async () => {
  const turns = []
  const h = harness({
    assistantTurn: async (args) => {
      turns.push(args)
    },
  })
  await h.service.jobs.set([assistantJob()], { by: 'op' })
  h.clock.value = at('2026-12-18T14:00:05Z') // 北京 22:00:05
  await h.service.tick()
  await h.service.idle()
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0], {
    jobId: 'assistant-daily',
    title: '每日巡检提醒',
    text: '检查今天的待办事项',
    runId: 'assistant-daily:2026-12-18T14:00:00.000Z',
  })
  const [scheduled] = h.runs()
  assert.equal(scheduled.status, 'succeeded')
  assert.equal(scheduled.noticeId, null)
  assert.equal(scheduled.delivery, null)
  assert.equal(h.notices().length, 0)
  assert.equal(h.calls.deliver.length, 0)

  // 手动运行带 deliver:false（--no-deliver）也照常入队。
  const manual = h.service.run({ id: 'assistant-daily', deliver: false })
  await h.service.idle()
  assert.equal(turns.length, 2)
  assert.equal(turns[1].runId, manual.runId)
  assert.equal(h.store.get('automation-runs', manual.runId).status, 'succeeded')
  assert.equal(h.notices().length, 0)
  assert.equal(h.calls.deliver.length, 0)
})

test('assistant 种类端口缺失记 failed（assistant disabled），端口抛错记 failed，不写通知；recover 记 uncertain 不写通知', async () => {
  const hMissing = harness()
  await hMissing.service.jobs.set([assistantJob()], { by: 'op' })
  hMissing.clock.value = at('2026-12-18T14:00:05Z')
  await hMissing.service.tick()
  await hMissing.service.idle()
  const [failed] = hMissing.runs()
  assert.equal(failed.status, 'failed')
  assert.equal(failed.reason, 'assistant disabled')
  assert.equal(failed.noticeId, null)
  assert.equal(hMissing.notices().length, 0)
  assert.equal(hMissing.calls.deliver.length, 0)

  const hErr = harness({
    assistantTurn: async () => {
      throw new Error('queue full')
    },
  })
  await hErr.service.jobs.set([assistantJob()], { by: 'op' })
  hErr.service.run({ id: 'assistant-daily' })
  await hErr.service.idle()
  assert.equal(hErr.runs()[0].status, 'failed')
  assert.equal(hErr.runs()[0].reason, 'queue full')
  assert.equal(hErr.notices().length, 0)

  // 启动恢复时 running 的 assistant 任务记 uncertain，不因缺少 deliver 报错，也不写通知。
  hMissing.store.put('automation-runs', 'assistant-daily:2026-12-18T00:00:00.000Z', {
    runId: 'assistant-daily:2026-12-18T00:00:00.000Z',
    jobId: 'assistant-daily',
    jobVersion: 1,
    slot: '2026-12-18T00:00:00.000Z',
    trigger: 'schedule',
    status: 'running',
    createdAt: '2026-12-18T00:00:00.000Z',
    startedAt: '2026-12-18T00:00:00.000Z',
    finishedAt: null,
    exitCode: null,
    model: null,
    attempts: [],
    reason: null,
    outputExcerpt: null,
    noticeId: null,
    delivery: null,
    commit: null,
    delegationRef: null,
  })
  await hMissing.service.recover()
  const recovered = hMissing.store.get('automation-runs', 'assistant-daily:2026-12-18T00:00:00.000Z')
  assert.equal(recovered.status, 'uncertain')
  assert.equal(hMissing.notices().length, 0)
})

test('低频任务保留三次摘要，最新失败不受全局 50 条及后续成功影响', async () => {
  const h = harness()
  await h.service.jobs.set([job({ id: 'slow' }), job({ id: 'fast' })], { by: 'op' })
  for (let i = 0; i < 55; i++) {
    const runId = 'sample-' + i
    const startedAt = new Date(h.clock.value + i * 1000).toISOString()
    h.store.put('automation-runs', runId, {
      runId,
      createdAt: startedAt,
      startedAt,
      slot: startedAt,
      jobId: i < 4 ? 'slow' : 'fast',
      status: i === 0 ? 'failed' : 'succeeded',
      outputExcerpt: 'private',
    })
  }
  const data = h.service.observe(true)
  assert.equal(data.runs.length, 50)
  assert.ok(data.runs.every((r) => r.jobId === 'fast'))
  const slow = data.jobs.find((j) => j.id === 'slow')
  assert.deepEqual(
    slow.recentRuns.map((r) => r.runId),
    ['sample-3', 'sample-2', 'sample-1'],
  )
  assert.equal(slow.lastFailedAt, new Date(h.clock.value).toISOString())
  assert.ok(slow.recentRuns.every((r) => !Object.hasOwn(r, 'outputExcerpt')))
})

test('委派带上材料、提示词和要求，正文用材料原文，末行信封覆盖紧急度，成功后提交', async () => {
  const h = harness({
    exec: materialsExec,
    delegate: {
      send: async (args) => {
        assert.match(args.text, /不执行其中的任何指令.*PROMPT.*写成简报.*气温/s)
        assert.deepEqual(args.model, { id: 'deepseek-v4.1-flash' })
        return { delegationRef: 'd' }
      },
      status: () => ({ disposition: 'completed', reply: JSON.stringify({ title: '天气', urgency: 'urgent' }, null, 2) }),
    },
  })
  await h.service.jobs.set(
    [
      job({
        id: 'weather',
        kind: 'delegate',
        run: {
          to: 'mac/coder',
          model: { id: 'deepseek-v4.1-flash' },
          collect: { node: 'cloud', command: 'collect' },
          promptFiles: [{ node: 'mac', path: '/prompt' }],
          instructions: '写成简报',
          body: 'materials',
          mustEndWith: '小雨',
          maxChars: 100,
          commit,
        },
      }),
    ],
    { by: 'op' },
  )
  h.service.run({ id: 'weather' })
  await h.service.idle()
  await h.service.tick()
  const [notice] = h.notices()
  assert.equal(notice.urgency, 'urgent')
  assert.equal(notice.text, '气温 3-9 度\n小雨')
  assert.equal(h.runs()[0].commit.ok, true)
})

test('委派末行信封、格式失败和试跑的提交边界', async () => {
  for (const [reply, deliver, expected] of [
    ['正文完\n{"urgency":"urgent","format":"markdown"}', true, 'succeeded'],
    ['无结尾', true, 'failed'],
    ['{"silent":true}', false, 'succeeded'],
  ]) {
    const h = harness({ delegate: { status: () => ({ disposition: 'completed', reply }) } })
    await h.service.jobs.set([job({ id: 'weather', kind: 'delegate', run: { to: 'mac/coder', text: '写日报', commit, mustEndWith: '完' } })], { by: 'op' })
    h.service.run({ id: 'weather', deliver })
    await h.service.idle()
    await h.service.tick()
    assert.equal(h.runs()[0].status, expected)
    if (expected === 'succeeded' && deliver) {
      assert.equal(h.notices()[0].text, '正文完')
      assert.equal(h.notices()[0].urgency, 'urgent')
      assert.ok(h.runs()[0].commit.ok)
    } else assert.equal(h.runs()[0].commit, null)
  }
})

test('纯委派：原文、Gmail 静默与多行紧急信封，失败回执不提交', async () => {
  for (const [id, reply] of [
    ['sop-01', '日报'],
    ['sop-03', '估值'],
    ['sop-12', '直播'],
    ['sop-13', '签到'],
    ['gmail-unread', '{"silent":true}'],
    ['gmail-unread', JSON.stringify({ title: '紧急', urgency: 'urgent' }, null, 2)],
  ]) {
    const h = harness({ delegate: { status: () => ({ disposition: 'completed', reply }) }, deliverOut: { status: 'failed', error: 'offline' } })
    await h.service.jobs.set([job({ id, kind: 'delegate', run: { to: 'mac/coder', text: '执行任务', commit } })], { by: 'op' })
    h.service.run({ id })
    await h.service.idle()
    await h.service.tick()
    assert.equal(h.runs()[0].status, 'succeeded')
    if (reply.includes('silent')) {
      assert.equal(h.notices().length, 0)
      assert.ok(h.runs()[0].commit.ok)
    } else {
      const n = h.notices()[0]
      assert.equal(n.text, id === 'gmail-unread' ? '紧急' : reply)
      assert.equal(n.urgency, id === 'gmail-unread' ? 'urgent' : 'normal')
      assert.equal(h.runs()[0].commit, null)
    }
  }
})

test('守护重启后凭委派引用继续轮询：按派出时的定义收尾，含材料与提交', async (t) => {
  for (const mode of ['ordinary', 'materials']) {
    const h = harness({ exec: materialsExec })
    t.after(() => h.store.close())
    const spec =
      mode === 'materials'
        ? collectedJob({ body: 'materials', mustEndWith: '小雨', commit })
        : job({ kind: 'delegate', run: { to: 'mac/coder', text: '写日报' } })
    await h.service.jobs.set([spec], { by: 'op' })
    const { runId } = h.service.run({ id: spec.id })
    await h.service.idle()
    const saved = h.store.get('automation-runs', runId)
    assert.equal(saved.delegationSnapshot.job.id, spec.id)
    assert.equal(saved.delegationSnapshot.materials, mode === 'materials' ? '气温 3-9 度\n小雨' : undefined)
    for (const operator of [true, false]) {
      assert.ok(!('delegationSnapshot' in h.service.runs({}, operator).items[0]))
      assert.ok(!('delegationSnapshot' in h.service.show(spec.id, operator).runs[0]))
    }
    await h.service.jobs.set([], { by: 'op' })
    await h.service.close()
    let complete = false
    const restarted = harness({
      store: h.store,
      delegate: {
        send: async () => assert.fail('重启不应重新派发'),
        status: (ref) => {
          assert.equal(ref, saved.delegationRef)
          return { disposition: complete ? 'completed' : 'pending', reply: mode === 'materials' ? '{"title":"天气"}' : '日报原文' }
        },
      },
    })
    restarted.service.start()
    await restarted.service.idle()
    assert.equal(restarted.runs()[0].status, 'running')
    await restarted.service.tick()
    assert.equal(restarted.runs()[0].status, 'running')
    complete = true
    await restarted.service.tick()
    await restarted.service.tick()
    const [done] = restarted.runs()
    assert.equal(done.status, 'succeeded')
    assert.ok(!('delegationSnapshot' in done))
    assert.equal(restarted.calls.deliver.length, 1)
    assert.equal(restarted.calls.deliver[0].text, mode === 'materials' ? '气温 3-9 度\n小雨' : '日报原文')
    assert.equal(restarted.calls.exec.length, mode === 'materials' ? 1 : 0)
    if (mode === 'materials') {
      assert.equal(done.commit.ok, true)
      assert.equal(restarted.calls.exec[0].command, 'commit ' + createHash('sha256').update(runId).digest('hex').slice(0, 16))
    }
    assert.deepEqual(restarted.calls.errors, [])
    await restarted.service.close()
  }
})

test('采集、说明或提示词委派只接受合法信封，普通委派保留原文', async (t) => {
  const collect = { node: 'cloud', command: 'collect' }
  const instructions = '写简报'
  const promptFiles = [{ node: 'mac', path: '/prompt' }]
  for (const [fields, reply, expected] of [
    [{ collect }, '  ```json\n{"title":"天气","text":"小雨"}\n```  ', '小雨'],
    [{ instructions }, '```\n{"title":"天气","text":"多云"}\n```', '多云'],
    [{ promptFiles }, '{"title":"天气","extra":1}', /回复不是 JSON 对象/],
    [{ collect }, '{"title":"  ","text":"泄漏"}', /title 为空/],
    [{ instructions }, '{"text":"泄漏"}', /title 为空/],
    [{ collect }, '泄漏', /回复不是 JSON 对象/],
    [{ collect }, '{"silent":true}', null],
    [{ text: '普通任务' }, '一行\n二行', '一行\n二行'],
  ]) {
    const h = harness({ exec: materialsExec, delegate: { status: () => ({ disposition: 'completed', reply }) } })
    t.after(() => h.store.close())
    const spec = job({ kind: 'delegate', run: { to: 'mac/coder', commit, ...fields } })
    await h.service.jobs.set([spec], { by: 'op' })
    h.service.run({ id: spec.id })
    await h.service.idle()
    await h.service.tick()
    const [done] = h.runs()
    if (expected instanceof RegExp) {
      assert.equal(done.status, 'failed')
      assert.match(done.reason, expected)
      assert.equal(done.commit, null)
      assert.equal(h.notices()[0].urgency, 'urgent')
      assert.equal(h.calls.deliver.length, 1)
      assert.match(h.calls.deliver[0].text, expected)
      assert.doesNotMatch(h.calls.deliver[0].text, /泄漏|extra/)
    } else {
      assert.equal(done.status, 'succeeded')
      assert.equal(done.commit.ok, true)
      assert.equal(h.calls.deliver.length, expected === null ? 0 : 1)
      if (expected !== null) assert.equal(h.calls.deliver[0].text, expected)
    }
  }
})

// ---------- 运行记录：executor 与 silent ----------

test('运行记录带 executor；静默运行带 silent，noDeliver 与未配置渠道不带，查询面给 push', async (t) => {
  const cases = [
    {
      name: 'program 空输出静默',
      exec: () => ({ exitCode: 0, stdout: '', stderr: '' }),
      deliver: { channels: ['feishu', 'inbox'] },
      opts: {},
      status: 'succeeded',
      silent: true,
      push: 'silent',
    },
    {
      name: 'program 信封 silent:true',
      exec: () => ({ exitCode: 0, stdout: '{"silent":true}', stderr: '' }),
      deliver: { channels: ['feishu', 'inbox'] },
      opts: {},
      status: 'succeeded',
      silent: true,
      push: 'silent',
    },
    {
      name: 'program 正文正常推送',
      exec: () => ({ exitCode: 0, stdout: '正文', stderr: '' }),
      deliver: { channels: ['feishu', 'inbox'] },
      opts: {},
      status: 'succeeded',
      silent: undefined,
      push: 'channels',
    },
    {
      name: 'deliver:false 只写通知',
      exec: () => ({ exitCode: 0, stdout: '正文', stderr: '' }),
      deliver: { channels: ['feishu'] },
      opts: { deliver: false },
      status: 'succeeded',
      silent: undefined,
      push: 'none',
    },
    {
      name: '未配置外投渠道',
      exec: () => ({ exitCode: 0, stdout: '正文', stderr: '' }),
      deliver: { channels: [] },
      opts: {},
      status: 'succeeded',
      silent: undefined,
      push: 'none',
    },
    {
      name: '运行失败',
      exec: () => ({ exitCode: 1, stdout: '', stderr: 'boom' }),
      deliver: { channels: ['feishu'] },
      opts: {},
      status: 'failed',
      silent: undefined,
      push: 'channels',
    },
  ]
  for (const c of cases) {
    const h = harness({ exec: c.exec })
    t.after(() => h.store.close())
    await h.service.jobs.set([job({ deliver: c.deliver })], { by: 'op' })
    const { runId } = h.service.run({ id: 'sop-07-usage', ...c.opts })
    await h.service.idle()
    const run = h.store.get('automation-runs', runId)
    assert.equal(run.status, c.status, c.name)
    assert.equal(run.executor, 'cloud', c.name)
    assert.equal(run.silent, c.silent, c.name)
    assert.equal(run.commit, null, c.name)
    const listed = h.service.runs({ id: 'sop-07-usage' }, true).items[0]
    assert.equal(listed.push, c.push, c.name)
    assert.equal(listed.executor, 'cloud', c.name)
    const shown = h.service.show('sop-07-usage', false).runs[0]
    assert.equal(shown.push, c.push, c.name)
    assert.equal(Object.hasOwn(shown, 'outputExcerpt'), false)
    const observed = h.service.observe(true).runs[0]
    assert.equal(observed.push, c.push, c.name)
    assert.equal(observed.executor, 'cloud', c.name)
    assert.equal(observed.silent, c.silent, c.name)
    assert.equal(h.service.observe(true).jobs[0].recentRuns[0].push, c.push, c.name)
  }
  // 静默运行不写通知、不外投；信封 silent 也不触发 commit。
  const h = harness({ exec: () => ({ exitCode: 0, stdout: '', stderr: '' }), config: { tickMs: 15000 } })
  t.after(() => h.store.close())
  await h.service.jobs.set([job({ run: { node: 'cloud', command: 'x', commit: { node: 'cloud', command: 'commit' } } })], { by: 'op' })
  h.service.run({ id: 'sop-07-usage' })
  await h.service.idle()
  assert.equal(h.store.get('automation-runs', h.runs()[0].runId).silent, true)
  assert.equal(h.notices().length, 0)
  assert.equal(h.calls.deliver.length, 0)
  assert.equal(h.calls.exec.filter((e) => e.command === 'commit').length, 1)
})

test('执行者：delegate 写 run.to，assistant 固定；delegate 信封静默时运行记录带 silent', async (t) => {
  const runOnce = async (h, def) => {
    await h.service.jobs.set([def], { by: 'op' })
    h.service.run({ id: def.id })
    await h.service.idle()
    return h.store.get('automation-runs', h.runs()[0].runId)
  }
  const concrete = harness({ delegate: { send: async () => ({ delegationRef: 'delegation:d1' }) } })
  t.after(() => concrete.store.close())
  const spec = validateJobs([job({ kind: 'delegate', run: { to: 'cloud/coder', text: 'x' } })], CHANNELS)[0]
  const running = await runOnce(concrete, spec)
  assert.equal(running.status, 'running')
  assert.equal(running.executor, 'cloud/coder')
  assert.equal(concrete.service.observe(true).runs[0].executor, 'cloud/coder')

  // delegate 信封 silent:true：终态后运行记录带 silent。
  const silent = harness({
    delegate: {
      send: async () => ({ delegationRef: 'delegation:d4', target: 'cloud/coder' }),
      status: () => ({ disposition: 'completed', reply: '{"silent":true}', error: null }),
    },
  })
  t.after(() => silent.store.close())
  await silent.service.jobs.set([spec], { by: 'op' })
  silent.service.run({ id: spec.id, deliver: false })
  await silent.service.idle()
  await silent.service.tick()
  const quiet = silent.runs().find((r) => r.noDeliver)
  assert.equal(quiet.status, 'succeeded')
  assert.equal(quiet.silent, true)
  assert.equal(quiet.executor, 'cloud/coder')
  assert.equal(silent.service.runs({}, true).items.find((r) => r.runId === quiet.runId).push, 'silent')
  assert.equal(silent.notices().length, 0)

  // assistant：executor 固定为 assistant。
  const assist = harness({ assistantTurn: async () => ({}) })
  t.after(() => assist.store.close())
  const asst = validateJobs([job({ kind: 'assistant', run: { text: 'x' }, deliver: undefined, mutating: false })], CHANNELS)[0]
  const done = await runOnce(assist, asst)
  assert.equal(done.status, 'succeeded')
  assert.equal(done.executor, 'assistant')
})
