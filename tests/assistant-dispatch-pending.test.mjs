// provenance: synthetic — 台账记录、回执、审批卡和时钟都在隔离临时库里构造，不接触生产库或网络。
// 还没拿到委派引用的派发（待核对）：对外怎么显示、怎么占名额，重启、清理和重开库后都不丢、不自动重发。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { digest } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import { Ledger } from '../packages/assistant/assistant/lib/ledger.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { hostFixture, tmpRoot } from './helpers.mjs'

const NOW = Date.parse('2026-12-18T15:00:00Z')
const PENDING = '派发待核对：尚未确认任务是否已派发，请勿重复提交'
const UNVERIFIED = '尚未确认任务是否已派发，系统没有自动重发，请勿重复提交'
const OPERATION_KEY = 'assistant:scope:turn:1'
const work = (id, state, extra = {}) => ({
  id,
  title: `任务-${id}`,
  brief: `说明-${id}`,
  origin: 'user',
  delegationRef: `delegation:${id}`,
  conversation: `c-${id}`,
  to: 'test/one',
  state,
  createdAt: NOW,
  updatedAt: NOW,
  timeline: [],
  wakeCount: 0,
  events: [],
  ...extra,
})
const pending = work('pending', 'dispatching', {
  delegationRef: '',
  conversation: '',
  createdAt: NOW - 30000,
  updatedAt: NOW - 30000,
  dispatch: { key: OPERATION_KEY, operation: 'work_create', target: 'test/one', at: NOW - 30000, scope: 'assistant' },
})
const notSubmitted = work('not-submitted', 'failed', { delegationRef: '', conversation: '', conclusion: '未派发，可重新提交', reconcile: 'unwritten' })
const running = work('running', 'running', { updatedAt: NOW - 50000 })
const waiting = work('waiting', 'waiting', { updatedAt: NOW - 40000, pendingId: 'action-waiting', conclusion: '等待补充' })

function fixture(t, { config = {}, get } = {}) {
  const dir = tmpRoot('mesh-test-dispatch-pending-')
  const store = new Store(join(dir, 'mesh.db'))
  const calls = { send: [], get: [], steps: [], ack: [], steer: [], cancel: [], input: [], approve: [] }
  const record =
    (name, reply) =>
    (...args) => {
      calls[name].push(args)
      return reply(...args)
    }
  const ledger = new Ledger({
    ...recordPorts(store),
    config: validateAutomation(
      { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), patrol: { enabled: false }, ...config } },
      { role: 'primary' },
    ).assistant,
    now: () => NOW,
    send: record('send', async () => ({
      delegationRef: `delegation:new-${calls.send.length}`,
      conversation: 'c-new',
      target: { nodeId: 'test', agentId: 'one' },
      disposition: 'pending',
    })),
    get: record('get', async (ref) => (get ? get(ref) : { disposition: 'pending', progress: { lastActivityAt: NOW } })),
    steps: record('steps', async () => ({ steps: [] })),
    steer: record('steer', async () => ({ ok: true })),
    cancel: record('cancel', async () => ({ disposition: 'canceled' })),
    ack: record('ack', () => {}),
    input: record('input', async () => ({ disposition: 'pending' })),
    approve: record('approve', async () => ({ ok: true })),
    signal: new AbortController().signal,
  })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, ledger, calls }
}
function assertNoWrites(calls) {
  for (const name of ['send', 'steer', 'cancel', 'input', 'approve', 'ack']) assert.equal(calls[name].length, 0, `${name} 不应被调用`)
}

test('待核对的派发对外显示结果未知和待核对，查看不改记录，不露出操作键和委派引用', async (t) => {
  const { store, ledger, calls } = fixture(t)
  for (const w of [running, waiting, pending]) store.put('assistant-works', w.id, w)
  const board = ledger.board()
  const summary = ledger.summary()
  assert.deepEqual(board.pending.map((w) => w.id).sort(), ['pending', 'waiting'])
  assert.deepEqual(
    board.running.map((w) => w.id),
    ['running'],
  )
  const view = board.pending.find((w) => w.id === 'pending')
  assert.equal(view.state, 'unknown')
  assert.equal(view.dispatchStatus, 'verifying')
  assert.equal(view.conclusion, PENDING)
  const brief = summary.pending.find((w) => w.id === 'pending')
  assert.deepEqual(brief, { id: 'pending', title: pending.title, state: 'unknown', conclusion: PENDING, dispatchStatus: 'verifying' })
  assert.deepEqual(
    ledger.pendingVerification().map((w) => w.id),
    ['pending'],
  )
  const exposed = JSON.stringify({ board, summary, verification: ledger.pendingVerification() })
  assert.ok(!exposed.includes(OPERATION_KEY))
  assert.ok(!exposed.includes('delegation:'))
  assert.deepEqual(store.get('assistant-works', 'pending'), pending)
  assertNoWrites(calls)
})

test('work_read：待核对和未派出的只回台账里的结论，有委派引用的才查执行方', async (t) => {
  const { store, ledger, calls } = fixture(t)
  for (const w of [running, waiting, pending, notSubmitted]) store.put('assistant-works', w.id, w)
  const tool = ledger.tools(true, () => {}).get('work_read')
  const read = (id, steps) => tool.run(JSON.stringify({ id, steps }))
  assert.deepEqual(await read('pending', 1), { conclusion: PENDING, dispatchStatus: 'verifying', steps: [] })
  assert.deepEqual(await read('not-submitted', 1), { conclusion: '未派发，可重新提交', dispatchStatus: 'not-submitted', steps: [] })
  assert.deepEqual(calls.get, [])
  assert.deepEqual(calls.steps, [])

  const result = await read('running', 2)
  assert.equal(result.progress.lastActivityAt, NOW)
  assert.equal(result.dispatchStatus, 'accepted')
  assert.equal((await read('waiting', 1)).conclusion, '等待补充')
  assert.deepEqual(calls.get, [['delegation:running'], ['delegation:waiting']])
  assert.deepEqual(calls.steps, [
    ['delegation:running', 2],
    ['delegation:waiting', 1],
  ])
  assertNoWrites(calls)
})

test('待核对的派发占一个名额，不重复计数', async (t) => {
  const { store, ledger, calls } = fixture(t, { config: { maxRunning: 2 } })
  store.put('assistant-works', running.id, running)
  store.put('assistant-works', pending.id, pending)
  assert.match((await ledger.dispatch('新增任务', '说明', undefined, false)).error, /已有 2 件在跑/)
  assert.equal(calls.send.length, 0)
  assert.equal(store.all('assistant-works').length, 2)

  store.del('assistant-works', running.id)
  assert.equal('error' in (await ledger.dispatch('新派任务', '说明', undefined, false)), false)
  assert.match((await ledger.dispatch('再派任务', '说明', undefined, false)).error, /已有 2 件在跑/)
  assert.equal(calls.send.length, 1)
  assert.deepEqual(store.get('assistant-works', pending.id), pending)
})

test('重启检查：待核对的派发留在原处，只记一次说明，不重发、不建恢复卡；答过的审批不再提交', async (t) => {
  const timestamp = '2026-12-18T14:58:00Z'
  const approvalRef = 'delegation:approval'
  const approvalId = digest([approvalRef, timestamp])
  const question = {
    id: 'action-waiting',
    workId: 'waiting',
    kind: 'question',
    title: '等待补充',
    brief: '等待补充',
    questions: [{ id: 'question', kind: 'text', prompt: '请补充' }],
    createdAt: NOW - 40000,
    delegationRef: 'delegation:waiting',
  }
  const answered = {
    id: approvalId,
    workId: 'approval',
    kind: 'approval',
    approvalId: 'approval-1',
    title: '审批',
    brief: '已经答过',
    questions: [{ id: 'approval', kind: 'approval', prompt: '是否允许' }],
    createdAt: NOW - 45000,
    delegationRef: approvalRef,
    timestamp,
    answers: { approval: { approve: true } },
    answeredAt: NOW - 30000,
    answeredBy: 'user',
  }
  const { store, ledger, calls } = fixture(t, {
    get: (ref) => {
      if (ref === 'delegation:waiting') return null
      if (ref === approvalRef) return { disposition: 'auth-required', task: { status: { state: 'TASK_STATE_AUTH_REQUIRED', timestamp } } }
      return { disposition: 'pending', progress: { lastActivityAt: NOW } }
    },
  })
  for (const w of [running, waiting, pending, work('approval', 'waiting', { pendingId: approvalId, delegationRef: approvalRef })])
    store.put('assistant-works', w.id, w)
  for (const card of [question, answered]) store.put('assistant-actions', card.id, card)
  await ledger.check(true)
  await ledger.check(true)
  assertNoWrites(calls)
  const kept = store.get('assistant-works', 'pending')
  assert.equal(kept.state, 'dispatching')
  assert.deepEqual(kept.dispatch, pending.dispatch)
  assert.deepEqual(
    kept.timeline.map((e) => e.text),
    [UNVERIFIED],
  )
  assert.equal(store.get('assistant-works', 'running').state, 'running')
  assert.equal(store.get('assistant-works', 'waiting').state, 'waiting')
  assert.deepEqual(store.get('assistant-actions', question.id), question)
  assert.deepEqual(store.get('assistant-actions', answered.id), answered)
  assert.deepEqual(
    ledger.actions().map((a) => a.id),
    ['action-waiting'],
  )
})

test('清理只删已结束的任务，进行中、等待和待核对的重开库后仍在', async (t) => {
  const { host, store, config, close } = await hostFixture(t, { config: { automation: { enabled: true } } })
  const old = NOW - 200 * 86400000
  const ended = work('ended', 'done', { createdAt: old, updatedAt: old, conclusion: '完成' })
  const live = [running, waiting, pending].map((w) => ({ ...w, createdAt: old, updatedAt: old }))
  for (const w of [ended, ...live]) store.put('assistant-works', w.id, w)
  for (const sweep of host.sweeps) sweep({ now: NOW, limit: 100, reportError: assert.fail })
  await close()
  const reopened = new Store(config.db)
  try {
    assert.equal(reopened.get('assistant-works', ended.id), undefined)
    for (const w of live) assert.deepEqual(reopened.get('assistant-works', w.id), w)
  } finally {
    reopened.close()
  }
})
