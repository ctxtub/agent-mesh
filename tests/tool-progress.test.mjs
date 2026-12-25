import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'

const config = { nodeId: 'local', alias: 'local', agents: { target: {} } }

test('Delegations update dedup: identical task snapshot does not append redundant event', async (t) => {
  const store = new Store(':memory:')
  const d = new Delegations({ config, node: new NodeInfo(config), store, safe: String, peer: {}, localRpc: () => {} })
  t.after(async () => {
    await d.close()
    store.close()
  })
  const task = {
    id: 'remote-1',
    contextId: 'ctx-1',
    status: { state: S.WORKING, timestamp: '2026-10-24T00:00:00.000Z', message: { parts: [{ text: 'Running' }] } },
    artifacts: [],
    history: [],
  }
  store.put('delegations', 'del-1', {
    id: 'del-1',
    scope: 'caller',
    label: 'local/target',
    parentTaskId: 'parent',
    target: { nodeId: 'local', agentId: 'target' },
    remoteTaskId: task.id,
    phase: 'watching',
    notify: true,
    deliveryMode: 'manual-inbox',
    task: structuredClone(task),
  })

  // First identical snapshot update
  d.update('del-1', { task: structuredClone(task) })
  assert.equal(store.events('out:del-1').length, 0)

  // Second identical snapshot update
  d.update('del-1', { task: structuredClone(task) })
  assert.equal(store.events('out:del-1').length, 0)

  // Progress update: message and timestamp change
  const updated = structuredClone(task)
  updated.status.timestamp = '2026-10-24T00:00:01.000Z'
  updated.status.message.parts[0].text = 'Codex commandExecution activity'
  d.update('del-1', { task: updated })
  assert.equal(store.events('out:del-1').length, 1)
  assert.equal(store.events('out:del-1')[0].event.task.status.message.parts[0].text, 'Codex commandExecution activity')

  // Stale duplicate of that updated progress is also suppressed
  d.update('del-1', { task: structuredClone(updated) })
  assert.equal(store.events('out:del-1').length, 1)
})

test('Delegations activity timestamp: send, external event, phase change, input continuation, poll non-refresh, and legacy fallback', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const store = new Store(':memory:')
  const scope = { id: 'caller', operator: true }
  let remoteTask = {
    id: 'rt-activity-1',
    contextId: 'ctx-activity-1',
    status: { state: S.WORKING, timestamp: '2026-11-02T00:00:00.000Z', message: { parts: [{ text: 'Starting' }] } },
    artifacts: [],
    history: [],
  }
  const d = new Delegations({
    config,
    node: new NodeInfo(config),
    store,
    safe: String,
    peer: {},
    localRpc: async (_agent, _owner, method) => {
      if (method === 'SendMessage') return { task: structuredClone(remoteTask) }
      if (method === 'GetTask') return structuredClone(remoteTask)
      throw new Error(`Unexpected method: ${method}`)
    },
  })
  t.after(async () => {
    await d.close()
    store.close()
  })

  // 1. send 初派落地 lastActivityAt 与 kind: 'dispatched'
  const beforeSend = Date.now()
  const sent = await d.send(scope, { to: 'local/target', text: 'initial work', waitMs: 0 })
  const afterSend = Date.now()
  assert.equal(sent.progress.lastActivityKind, 'dispatched')
  assert.ok(typeof sent.progress.lastActivityAt === 'number')
  assert.ok(sent.progress.lastActivityAt >= beforeSend && sent.progress.lastActivityAt <= afterSend)
  assert.ok(sent.progress.silentForMs >= 0)
  const tDispatched = sent.progress.lastActivityAt

  // 2. 轮询不刷新（未变化快照）：内容和 task.status.timestamp 均未变时，主动 get(refresh: true) 与 get(refresh: false) 不推进 lastActivityAt
  now += 25
  const polledUnchanged = await d.get(scope, sent.taskRef, true)
  assert.equal(polledUnchanged.progress.lastActivityAt, tDispatched, 'active get(refresh:true) with unchanged snapshot must not advance lastActivityAt')
  assert.equal(polledUnchanged.progress.lastActivityKind, 'dispatched')
  assert.ok(polledUnchanged.progress.silentForMs >= 20)

  const polledCached = await d.get(scope, sent.taskRef, false)
  assert.equal(polledCached.progress.lastActivityAt, tDispatched, 'cached get(refresh:false) must not advance lastActivityAt')
  assert.equal(polledCached.progress.lastActivityKind, 'dispatched')

  // 2b. 轮询发现新信息（快照内容确实变化）：推进 lastActivityAt 且 lastActivityKind === 'polled'
  now += 25
  remoteTask = {
    ...remoteTask,
    status: { state: S.WORKING, timestamp: '2026-11-02T00:00:01.000Z', message: { parts: [{ text: 'Progress discovered by poll' }] } },
    artifacts: [{ artifactId: 'art-1', parts: [{ text: 'partial output' }] }],
  }
  const polledChanged = await d.get(scope, sent.taskRef, true)
  assert.ok(polledChanged.progress.lastActivityAt > tDispatched, 'active get(refresh:true) with changed snapshot must advance lastActivityAt')
  assert.equal(polledChanged.progress.lastActivityKind, 'polled')
  const tPolled = polledChanged.progress.lastActivityAt

  // 3. 外部事件刷新（observeEvent 推送与 watcher pollOne）：推进 lastActivityAt 且 kind 为 'event'
  now += 25
  const id = sent.delegationRef.replace(/^delegation:/, '')
  remoteTask = {
    ...remoteTask,
    status: { state: S.WORKING, timestamp: '2026-11-02T00:00:02.000Z', message: { parts: [{ text: 'External push progress' }] } },
  }
  await d.observeEvent(id, {
    statusUpdate: {
      taskId: remoteTask.id,
      contextId: remoteTask.contextId,
      status: structuredClone(remoteTask.status),
    },
  })
  const afterEvent = await d.get(scope, sent.taskRef, false)
  assert.ok(afterEvent.progress.lastActivityAt > tPolled, 'external event must advance lastActivityAt')
  assert.equal(afterEvent.progress.lastActivityKind, 'event')
  const tEvent = afterEvent.progress.lastActivityAt

  // 4. phase 变更（进入 input-paused）：推进 lastActivityAt 且 kind 为 'phase:input-paused'
  now += 25
  remoteTask = {
    ...remoteTask,
    status: { state: S.INPUT_REQUIRED, timestamp: '2026-11-02T00:00:03.000Z', message: { parts: [{ text: 'Need clarification' }] } },
  }
  await d.pollOne(id)
  const afterPause = await d.get(scope, sent.taskRef, false)
  assert.equal(afterPause.disposition, 'input-required')
  assert.ok(afterPause.progress.lastActivityAt > tEvent, 'phase change must advance lastActivityAt')
  assert.equal(afterPause.progress.lastActivityKind, 'phase:input-paused')
  const tPaused = afterPause.progress.lastActivityAt

  // 5. input() 续派刷新：推进 lastActivityAt 且 kind 为 'input'
  now += 25
  remoteTask = {
    ...remoteTask,
    status: { state: S.WORKING, timestamp: '2026-11-02T00:00:04.000Z', message: { parts: [{ text: 'Resumed work' }] } },
  }
  const resumed = await d.input(scope, { ref: sent.taskRef, text: 'clarification answer', waitMs: 0 })
  assert.equal(resumed.disposition, 'pending')
  assert.ok(resumed.progress.lastActivityAt > tPaused, 'input() continuation must advance lastActivityAt')
  assert.equal(resumed.progress.lastActivityKind, 'input')
  const tInput = resumed.progress.lastActivityAt

  // 续派后再次主动轮询，依然不得刷新 lastActivityAt
  now += 20
  const polledAfterInput = await d.get(scope, sent.taskRef, true)
  assert.equal(polledAfterInput.progress.lastActivityAt, tInput, 'poll after input() must not advance lastActivityAt')
  assert.equal(polledAfterInput.progress.lastActivityKind, 'input')

  // 6. 老记录无 lastActivityAt 字段时回落到 created，且 silentForMs 可算
  const legacyCreated = Date.now() - 5000
  store.put('delegations', 'legacy-1', {
    id: 'legacy-1',
    scope: 'caller',
    target: { nodeId: 'local', agentId: 'target' },
    conversation: 'conv-legacy',
    phase: 'watching',
    deliveryMode: 'manual-inbox',
    created: legacyCreated,
    remoteTaskId: 'rt-legacy',
    task: { id: 'rt-legacy', status: { state: S.WORKING } },
  })
  const legacyEnv = await d.get(scope, 'delegation:legacy-1', false)
  assert.equal(legacyEnv.progress.lastActivityAt, legacyCreated)
  assert.equal(legacyEnv.progress.lastActivityKind, null)
  assert.ok(typeof legacyEnv.progress.silentForMs === 'number' && legacyEnv.progress.silentForMs >= 5000)
})
