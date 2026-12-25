// provenance: synthetic — 内存库或临时库、受控时钟与 Promise 屏障，模型为脚本替身。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { readTurns, summarizeTurns } from '../scripts/inspect/turn-metrics.ts'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const time = (hm) => Date.parse(`2026-12-19T${hm}:00+08:00`)
const script = fileURLToPath(new URL('../scripts/inspect/turn-metrics.ts', import.meta.url))

function fixture(t, hm = '10:00') {
  const store = new Store(':memory:')
  const clock = { now: time(hm) }
  const errors = []
  const gates = []
  // hold() 让下一次模型调用或压缩停在屏障上。
  const hold = () => {
    const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    gates.push(gate)
    return gate
  }
  const pass = async () => {
    const gate = gates.shift()
    if (!gate) return
    gate.entered.resolve()
    await gate.release.promise
  }
  const failures = []
  const brain = createScriptedBrain(
    async () => {
      await pass()
      const error = failures.shift()
      if (error) throw error
      return { content: '好的', toolCalls: [] }
    },
    { onCompact: pass },
  )
  const a = new Assistant({
    ...recordPorts(store),
    stateDir: tmpRoot(),
    signal: new AbortController().signal,
    now: () => clock.now,
    config: validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant,
    report: (e) => errors.push(e.message),
    brain,
    send: async () => ({ delegationRef: 'delegation:d', conversation: 'c', disposition: 'pending' }),
    get: async () => ({ disposition: 'pending' }),
    steps: async () => ({ steps: [] }),
    ack: () => {},
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  const todo = () =>
    store.put('assistant-todos', 't', { id: 't', title: 't', status: 'open', remindAt: new Date(clock.now).toISOString(), urgency: 'normal', remindCount: 0 })
  return { a, store, clock, brain, errors, failures, hold, todo, turns: () => a.history().turns }
}

/** 后台任务停在屏障上时发一条用户消息，过 wait 毫秒后放行。 */
async function behind(f, gate, wait) {
  await gate.entered.promise
  f.a.turn('你好')
  f.clock.now += wait
  gate.release.resolve()
  await f.a.idle()
  return f.turns().at(-1)
}

test('无阻塞记排队与耗时，公开视图不带统计字段', async (t) => {
  const f = fixture(t)
  const gate = f.hold()
  f.a.turn('你好')
  await gate.entered.promise
  f.clock.now += 3000
  gate.release.resolve()
  await f.a.idle()
  const [turn] = f.turns()
  assert.equal(turn.queueMs, 0)
  assert.equal(turn.elapsedMs, 3000)
  assert.ok(!('blockedBy' in turn))
  const [shown] = f.a.view().conversation.turns
  assert.deepEqual(Object.keys(shown).sort(), ['at', 'id', 'input', 'origin', 'quiet', 'reply'])
})

test('被巡查阻塞：用户轮次记来源与排队，巡查轮次只记耗时', async (t) => {
  const f = fixture(t)
  f.todo()
  const gate = f.hold()
  await f.a.tick()
  const user = await behind(f, gate, 15000)
  const patrol = f.turns()[0]
  assert.equal(patrol.origin, 'patrol')
  assert.equal(patrol.elapsedMs, 15000)
  assert.ok(!('queueMs' in patrol) && !('blockedBy' in patrol))
  assert.equal(user.blockedBy, 'patrol')
  assert.equal(user.queueMs, 15000)
  assert.equal(user.elapsedMs, 0)
  for (const shown of f.a.view().conversation.turns) {
    for (const key of ['queueMs', 'elapsedMs', 'blockedBy']) assert.ok(!(key in shown), key)
  }
})

test('被回流、定时、压缩和另一条用户消息阻塞', async (t) => {
  const f = fixture(t)
  const work = await f.a.ledger.dispatch('任务', '说明')
  f.a.ledger.save(f.a.ledger.work(work.id), '完成', true)
  let gate = f.hold()
  await f.a.tick()
  let user = await behind(f, gate, 12000)
  assert.equal(user.blockedBy, 'backflow')
  assert.equal(user.queueMs, 12000)
  assert.equal(f.turns().at(-2).elapsedMs, 12000)

  gate = f.hold()
  f.a.schedule({ jobId: 'j', title: '标题', text: '内容', runId: 'r' })
  user = await behind(f, gate, 2000)
  assert.equal(user.blockedBy, 'schedule')

  gate = f.hold()
  f.a.turn('第一条')
  user = await behind(f, gate, 4000)
  assert.equal(user.blockedBy, 'user')
  assert.equal(user.queueMs, 4000)

  const night = fixture(t, '04:35')
  gate = night.hold()
  await night.a.tick()
  user = await behind(night, gate, 7000)
  assert.equal(user.blockedBy, 'compact')
  assert.equal(user.queueMs, 7000)
})

test('模型失败与直接应答的轮次也记录', async (t) => {
  const f = fixture(t)
  f.failures.push(new Error('offline'))
  const gate = f.hold()
  f.a.turn('你好')
  await gate.entered.promise
  f.clock.now += 5000
  gate.release.resolve()
  await f.a.idle()
  const failed = f.turns()[0]
  assert.equal(failed.failed, true)
  assert.equal(failed.elapsedMs, 5000)
  assert.equal(failed.queueMs, 0)
  f.a.turn('待决策')
  await f.a.idle()
  const direct = f.turns()[1]
  assert.equal(direct.direct, true)
  assert.equal(direct.elapsedMs, 0)
  assert.equal(direct.queueMs, 0)
  assert.deepEqual(f.errors, ['offline'])
})

const OLD = { id: 'old', origin: 'user', at: 1, input: '旧正文', reply: '旧回复', quiet: false }

test('没有统计字段的轮次照常读取与续写', async (t) => {
  const f = fixture(t)
  f.store.put('assistant-conversations', 'main', { turns: [OLD], updatedAt: 1 })
  assert.deepEqual(f.a.view().conversation.turns, [OLD])
  f.a.turn('你好')
  await f.a.idle()
  assert.deepEqual(f.turns()[0], OLD)
  assert.equal(f.turns()[1].queueMs, 0)
})

test('统计脚本：合成库、空库、全是没有统计字段的轮次，且不输出正文与标识', (t) => {
  const dir = tmpRoot('mesh-test-turn-metrics-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = (name, turns) => {
    const path = join(dir, name)
    const store = new Store(path)
    if (turns) store.put('assistant-conversations', 'main', { turns, updatedAt: 1 })
    store.close()
    return path
  }
  const round = (origin, elapsedMs, extra = {}) => ({ ...OLD, id: `r${elapsedMs}`, origin, elapsedMs, ...extra })
  const path = db('mixed.sqlite', [
    OLD,
    { ...OLD, id: 'decision-x', origin: 'backflow' },
    round('user', 1000, { queueMs: 0 }),
    round('user', 3000, { queueMs: 20000, blockedBy: 'patrol', channel: { kind: 'wechat', ref: '渠道标识' } }),
    round('user', 5000, { queueMs: 10000, blockedBy: 'backflow' }),
    round('user', 7000, { queueMs: 30000, blockedBy: 'user' }),
    round('user', 10, { queueMs: 11000, blockedBy: 'compact', direct: true }),
    round('patrol', 4000),
    round('backflow', 2000),
    round('backflow', 6000),
  ])
  const out = summarizeTurns(readTurns(path))
  assert.equal(out.turns, 10)
  assert.equal(out.noData, 1)
  assert.equal(out.decisionCards, 1)
  assert.deepEqual(out.user, {
    samples: 4,
    elapsedMs: { median: 4000, max: 7000 },
    queueMs: { median: 15000, max: 30000 },
    blockedByBackground: 2,
    blockedBy: { backflow: 1, patrol: 1 },
    blockedOver10s: 1,
    blockedOver10sPercent: 25,
  })
  assert.equal(out.userDirect.samples, 1)
  assert.equal(out.userDirect.blockedOver10s, 1)
  assert.equal(out.userAll.samples, 5)
  assert.equal(out.userAll.blockedOver10sPercent, 40)
  assert.deepEqual(out.backflow, { samples: 2, elapsedMs: { median: 4000, max: 6000 } })
  assert.deepEqual(out.schedule, { samples: 0, elapsedMs: { median: null, max: null } })
  const printed = execFileSync(process.execPath, [script, path], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(printed), out)
  assert.doesNotMatch(printed, /旧正文|旧回复|渠道标识/)

  const empty = summarizeTurns(readTurns(db('empty.sqlite')))
  assert.equal(empty.turns, 0)
  assert.equal(empty.userAll.samples, 0)
  assert.equal(empty.userAll.blockedOver10sPercent, 0)
  const old = summarizeTurns(readTurns(db('old.sqlite', [OLD, { ...OLD, id: 'o2', origin: 'patrol' }])))
  assert.equal(old.noData, 2)
  assert.equal(old.userAll.samples, 0)
})
