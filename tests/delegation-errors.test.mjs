import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeInfo } from '@agent-mesh/host/node'
import { S } from '@agent-mesh/kernel/a2a'
import { MeshError } from '@agent-mesh/kernel/errors'
import { Store } from '@agent-mesh/store'
import { waitTask } from '../packages/collab/delegation/lib/commands.js'
import { Delegations } from '../packages/collab/delegation/lib/delegation.js'
import { isTransientObservationError } from '../packages/collab/delegation/lib/observation.js'

function setup(t) {
  const store = new Store(':memory:')
  const config = { nodeId: 'local', alias: 'local', agents: { target: {} } }
  const d = new Delegations({ config, node: new NodeInfo(config), store, safe: String, peer: {}, localRpc: () => {} })
  t.after(async () => {
    await d.close()
    store.close()
  })
  return { store, d }
}

test('native transport failure leaves a delegation uncertain', async (t) => {
  const { store, d } = setup(t)
  let calls = 0
  d.rpc = async () => {
    calls++
    throw new MeshError(-32004, 'Transport failed', 'TRANSPORT_ERROR')
  }
  const result = await d.send({ id: 'caller', operator: true }, { to: 'local/target', text: 'work', conversation: 'thread', waitMs: 0 })
  assert.equal(result.disposition, 'uncertain')
  assert.equal(result.task, null)
  assert.equal(calls, 1)
  assert.equal(store.all('delegations')[0].phase, 'uncertain')
  d.rpc = async () => {
    calls++
    return { message: { messageId: 'reply', role: 'ROLE_AGENT', parts: [{ text: 'new result' }] } }
  }
  const next = await d.send({ id: 'caller', operator: true }, { to: 'local/target', text: 'new explicit work', conversation: 'thread', waitMs: 0 })
  assert.equal(next.disposition, 'completed')
  assert.equal(calls, 2)
  assert.notEqual(next.delegationRef, result.delegationRef)
})

test('host not-found ends observation and delivers an error with the last known state', async (t) => {
  const { store, d } = setup(t)
  let calls = 0
  const task = { id: 'native-task', contextId: 'context', status: { state: S.WORKING } }
  store.put('delegations', 'call', {
    id: 'call',
    scope: 'caller',
    label: 'local/target',
    parentTaskId: 'parent',
    target: { nodeId: 'local', agentId: 'target' },
    remoteTaskId: task.id,
    phase: 'watching',
    notify: true,
    deliveryMode: 'manual-inbox',
    task,
  })
  d.rpc = async () => {
    calls++
    throw new MeshError(-32001, 'Native task was removed')
  }
  await d.pollOne('call')
  await d.pollOne('call')
  await d.observe('call')
  const record = store.get('delegations', 'call')
  assert.equal(record.phase, 'error')
  assert.equal(record.notify, false)
  assert.deepEqual(record.task, task)
  assert.equal(d.envelope(record).disposition, 'failed')
  assert.equal(calls, 1)
  const inbox = store.all('inbox')
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0].parentTaskId, 'parent')
  assert.equal(inbox[0].observationError, true)
  assert.equal(inbox[0].taskState, S.WORKING)
  assert.match(inbox[0].text, /Native task was removed/)
})

for (const reason of ['TRANSPORT_ERROR', 'PEER_UNREACHABLE'])
  test(`background ${reason} retries after backoff and recovers`, async (t) => {
    const { store, d } = setup(t)
    let calls = 0
    const task = { id: 'task', status: { state: S.WORKING } }
    store.put('delegations', 'call', {
      id: 'call',
      scope: 'caller',
      remoteTaskId: 'task',
      phase: 'watching',
      notify: true,
      task,
      lastActivityAt: 123,
      lastActivityKind: 'event',
    })
    d.rpc = async () => {
      calls++
      throw new MeshError(-32004, 'connection interrupted', reason)
    }
    await d.pollOne('call')
    d.tick()
    let r = store.get('delegations', 'call')
    assert.equal(calls, 1)
    assert.equal(r.phase, 'watching')
    assert.equal(r.notify, true)
    assert.equal(r.lastError, 'connection interrupted')
    assert.equal(r.observationFailures, 1)
    assert.equal(r.lastActivityAt, 123)
    assert.equal(r.lastActivityKind, 'event')
    assert.equal(store.all('inbox').length, 0)
    store.put('delegations', 'call', { ...r, lastErrorAt: Date.now() - 5001 })
    d.tick()
    await Promise.allSettled([...d.operations])
    await new Promise(setImmediate)
    assert.equal(calls, 2)
    assert.equal(store.get('delegations', 'call').observationFailures, 2)
    d.rpc = async () => ({ ...task, status: { state: S.COMPLETED } })
    await d.pollOne('call')
    r = store.get('delegations', 'call')
    assert.equal(d.envelope(r).disposition, 'completed')
    for (const key of ['lastError', 'lastErrorAt', 'observationFailures']) assert.equal(r[key], undefined)
  })

test('explicit get restores error phase from an identical WORKING snapshot', async (t) => {
  const { store, d } = setup(t),
    task = { id: 'task', status: { state: S.WORKING } }
  store.put('delegations', 'call', { id: 'call', scope: 'caller', remoteTaskId: 'task', phase: 'error', task, error: 'old' })
  d.rpc = async () => structuredClone(task)
  assert.equal((await d.get({ id: 'caller' }, 'call')).disposition, 'pending')
  assert.equal(store.get('delegations', 'call').lastActivityKind, 'phase:watching')
})

for (const completes of [true, false])
  test(`task.wait tolerates unreachable peer, completes=${completes}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 })
    const { store, d } = setup(t)
    let calls = 0
    store.put('delegations', 'call', {
      id: 'call',
      scope: 'caller',
      remoteTaskId: 'task',
      phase: 'watching',
      task: { id: 'task', status: { state: S.WORKING } },
    })
    d.rpc = async () => {
      calls++
      if ((!completes || calls < 3) && Date.now() < 1003000) setImmediate(() => t.mock.timers.tick(1000))
      if (!completes || calls === 1) throw new MeshError(-32004, 'offline', 'PEER_UNREACHABLE')
      return { id: 'task', status: { state: calls === 2 ? S.WORKING : S.COMPLETED } }
    }
    const result = await waitTask(d, { id: 'caller' }, { ref: 'call', timeoutMs: 3000 }, new AbortController().signal)
    assert.equal(result.disposition, completes ? 'completed' : 'pending')
    assert.equal(result.error, undefined)
    if (completes) assert.equal(calls, 3)
    else assert.ok(store.get('delegations', 'call').observationFailures >= 3)
    t.mock.timers.reset()
  })

test('cancel rejection returns the host error without polling or background retry', async (t) => {
  const { store, d } = setup(t),
    calls = []
  const error = new MeshError(-32002, 'Host cannot cancel')
  store.put('delegations', 'call', {
    id: 'call',
    scope: 'caller',
    target: { nodeId: 'local', agentId: 'target' },
    remoteTaskId: 'task',
    phase: 'watching',
    notify: false,
    cancelRequested: true,
    task: { id: 'task', status: { state: S.WORKING } },
  })
  d.rpc = async (r, method) => {
    calls.push(method)
    throw error
  }
  await assert.rejects(d.cancel({ id: 'caller' }, 'call'), (e) => e === error)
  d.tick()
  d.repair()
  d.tick()
  assert.deepEqual(calls, ['CancelTask'])
  assert.equal(store.get('delegations', 'call').task.status.state, S.WORKING)
  assert.equal(store.get('delegations', 'call').cancelRequested, undefined)
  assert.equal(d.envelope(store.get('delegations', 'call')).cancelError, 'Host cannot cancel')
  await assert.rejects(d.cancel({ id: 'caller' }, 'call'), (e) => e === error)
  assert.deepEqual(calls, ['CancelTask', 'CancelTask'])
})

test('canceling a cached terminal task still reports the host cancellation response', async (t) => {
  const { store, d } = setup(t)
  store.put('delegations', 'call', {
    id: 'call',
    scope: 'caller',
    remoteTaskId: 'task',
    phase: 'settled',
    task: { id: 'task', status: { state: S.COMPLETED } },
  })
  d.rpc = async () => {
    throw new MeshError(-32002, 'Already completed')
  }
  await assert.rejects(d.cancel({ id: 'caller' }, 'call'), (e) => e.code === -32002)
})

for (const phase of ['watching', 'settled', 'error'])
  test(`explicit get queries host even when cached phase is ${phase}`, async (t) => {
    const { store, d } = setup(t)
    let calls = 0
    const task = { id: 'task', status: { state: phase === 'settled' ? S.COMPLETED : S.WORKING } }
    store.put('delegations', 'call', { id: 'call', scope: 'caller', remoteTaskId: 'task', phase, task, error: 'old error' })
    const error = new MeshError(-32001, 'Host removed task')
    d.rpc = async () => {
      calls++
      throw error
    }
    await assert.rejects(d.get({ id: 'caller' }, 'call'), (e) => e === error)
    assert.equal(calls, 1)
    const cached = await d.get({ id: 'caller' }, 'call', false)
    assert.deepEqual(cached.task, task)
    assert.equal(calls, 1)
    d.rpc = async (r, method) => {
      calls++
      assert.equal(method, 'GetTask')
      return { ...task, status: { state: S.COMPLETED }, artifacts: [] }
    }
    const result = await d.get({ id: 'caller' }, 'call')
    assert.equal(result.disposition, 'completed')
    assert.equal(result.error, undefined)
    assert.equal(calls, 2)
  })

test('get with unknown identity reports inability to query and permits explicit cached read', async (t) => {
  const { store, d } = setup(t)
  store.put('delegations', 'call', { id: 'call', scope: 'caller', phase: 'uncertain' })
  d.rpc = async () => assert.fail('must not invent a task identity')
  await assert.rejects(d.get({ id: 'caller' }, 'call'), /identity is unknown/)
  assert.equal((await d.get({ id: 'caller' }, 'call', false)).disposition, 'uncertain')
})

test('slow native acceptance returns a queryable delegation and retains its late receipt without replay', async (t) => {
  const { d } = setup(t),
    scope = { id: 'caller', operator: true }
  let finish,
    sends = 0
  const receipt = new Promise((resolve) => {
    finish = resolve
  })
  d.rpc = async (record, method) => {
    assert.equal(method, 'SendMessage')
    sends++
    return receipt
  }
  try {
    const result = await d.send(scope, { to: 'local/target', text: 'work', waitMs: 0 })
    assert.equal(result.disposition, 'pending')
    assert.equal(result.taskRef, null)
    assert.equal((await d.get(scope, result.delegationRef)).delivery.status, 'dispatching')
    await assert.rejects(d.get({ id: 'other' }, result.delegationRef), /not found/)
    finish({ task: { id: 'native-late', status: { state: S.COMPLETED }, artifacts: [{ parts: [{ text: 'late reply' }] }] } })
    await Promise.all([...d.operations])
    const final = await d.get(scope, result.delegationRef, false)
    assert.equal(final.disposition, 'completed')
    assert.equal(final.task.id, 'native-late')
    assert.equal(final.task.artifacts[0].parts[0].text, 'late reply')
    assert.equal(sends, 1)
  } finally {
    finish({ task: { id: 'native-late', status: { state: S.COMPLETED } } })
  }
})

test('late send transport failure remains uncertain and is never retried', async (t) => {
  const { d } = setup(t)
  let rejectSend,
    calls = 0
  const gate = new Promise((resolve, reject) => {
    rejectSend = reject
  })
  d.rpc = () => {
    calls++
    return gate
  }
  try {
    const sent = await d.send({ id: 'caller', operator: true }, { to: 'local/target', text: 'work', waitMs: 0 })
    assert.equal(sent.disposition, 'pending')
    rejectSend(new MeshError(-32004, 'Native reply lost', 'TRANSPORT_ERROR'))
    await Promise.all([...d.operations])
    const result = await d.get({ id: 'caller' }, sent.delegationRef, false)
    assert.equal(result.disposition, 'uncertain')
    assert.equal(result.taskRef, null)
    assert.match(result.error, /Native reply lost/)
    assert.equal(calls, 1)
  } finally {
    rejectSend(new Error('test cleanup'))
  }
})

test('late direct message remains queryable without a native task id and reaches inbox once', async (t) => {
  const { d, store } = setup(t)
  let finish
  const gate = new Promise((resolve) => {
    finish = resolve
  })
  d.rpc = () => gate
  try {
    const sent = await d.send({ id: 'caller', operator: true }, { to: 'local/target', text: 'work', waitMs: 0 })
    finish({ message: { messageId: 'direct-late', role: 'ROLE_AGENT', parts: [{ text: 'direct reply' }] } })
    await Promise.all([...d.operations])
    const result = await d.get({ id: 'caller' }, sent.delegationRef)
    assert.equal(result.disposition, 'completed')
    assert.equal(result.taskRef, null)
    assert.equal(store.all('inbox').length, 1)
    assert.equal(store.all('inbox')[0].text, 'direct reply')
  } finally {
    finish({ message: { messageId: 'cleanup', role: 'ROLE_AGENT', parts: [{ text: 'cleanup' }] } })
  }
})

test('MeshError：metadata 序列化与逐字节基线保持', () => {
  const withoutMeta = new MeshError(-32004, 'Peer unreachable', 'PEER_UNREACHABLE')
  assert.deepEqual(withoutMeta.json(), {
    code: -32004,
    message: 'Peer unreachable',
    data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', domain: 'agent-mesh', reason: 'PEER_UNREACHABLE' }],
  })

  const withMeta = new MeshError(-32004, 'Peer unreachable', 'PEER_UNREACHABLE', { peer: 'laptop', cause: 'ECONNREFUSED' })
  assert.deepEqual(withMeta.json(), {
    code: -32004,
    message: 'Peer unreachable',
    data: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        domain: 'agent-mesh',
        reason: 'PEER_UNREACHABLE',
        metadata: { peer: 'laptop', cause: 'ECONNREFUSED' },
      },
    ],
  })

  // 无 reason 时不产生 data 字段
  const noReason = new MeshError(-32602, 'Invalid arg')
  assert.deepEqual(noReason.json(), { code: -32602, message: 'Invalid arg' })
})

test('Delegation not found 附带 hint 结构化详情', () => {
  const store = {
    get: () => null,
  }
  const delegations = new Delegations({
    store,
    safe: (m) => String(m),
  })
  assert.throws(
    () => delegations.owned({ operator: false, id: 'my-scope' }, 'task:not-found'),
    (e) => {
      assert.ok(e instanceof MeshError)
      assert.equal(e.code, -32001)
      assert.equal(e.message, 'Delegation not found')
      assert.equal(e.reason, 'DELEGATION_NOT_FOUND')
      assert.match(e.metadata?.hint, /agent-mesh whoami/)
      assert.match(e.metadata?.hint, /--host-file/)
      assert.match(e.metadata?.hint, /--admin-file/)
      return true
    },
  )
})

test('observation error classification keeps protocol and authorization failures deterministic', () => {
  for (const reason of ['PEER_UNREACHABLE', 'PEER_RATE_LIMITED', 'TRANSPORT_ERROR', 'HTTP_ERROR', 'TIMEOUT', 'CONNECTION_LOST'])
    assert.equal(isTransientObservationError(new MeshError(-32004, 'temporary', reason)), true)
  assert.equal(isTransientObservationError(new TypeError('fetch failed')), true)
  assert.equal(isTransientObservationError(new MeshError(-32050, 'timeout')), true)
  for (const error of [
    new MeshError(-32001, 'missing', 'TASK_NOT_FOUND'),
    new MeshError(-32006, 'Invalid peer Task'),
    new MeshError(-32004, 'denied', 'UNAUTHORIZED'),
    new MeshError(-32603, 'internal'),
  ])
    assert.equal(isTransientObservationError(error), false)
})

test('explicit get records transient failure and identical successful observation clears it without activity', async (t) => {
  const { store, d } = setup(t),
    task = { id: 'task', status: { state: S.WORKING } }
  store.put('delegations', 'call', {
    id: 'call',
    scope: 'caller',
    remoteTaskId: 'task',
    phase: 'watching',
    task,
    lastActivityAt: 123,
    lastActivityKind: 'event',
  })
  const error = new MeshError(-32004, 'offline', 'PEER_UNREACHABLE')
  d.rpc = async () => {
    throw error
  }
  await assert.rejects(d.get({ id: 'caller' }, 'call'), (e) => e === error)
  assert.equal(store.get('delegations', 'call').observationFailures, 1)
  assert.equal((await d.get({ id: 'caller' }, 'call', false)).error, undefined)
  d.rpc = async () => task
  await d.pollOne('call')
  const r = store.get('delegations', 'call')
  for (const key of ['lastError', 'lastErrorAt', 'observationFailures']) assert.equal(r[key], undefined)
  assert.equal(r.lastActivityAt, 123)
  assert.equal(r.lastActivityKind, 'event')
})

test('delegation routes all directed pairs across two nodes, including same-name agents', () => {
  const endpoints = [
    ['node-mac', 'mac', 'echo'],
    ['node-mac', 'mac', 'dsh'],
    ['node-cloud', 'cloud', 'alpha'],
    ['node-cloud', 'cloud', 'dsh'],
  ]
  const store = new Store(':memory:')
  try {
    for (const [sourceNode, sourceAlias, sourceAgent] of endpoints) {
      const localAgents = endpoints.filter(([nodeId]) => nodeId === sourceNode)
      const [peerNode, peerAlias] = endpoints.find(([nodeId]) => nodeId !== sourceNode)
      const peer = { alias: peerAlias, baseUrl: 'http://synthetic.invalid' }
      const config = {
        nodeId: sourceNode,
        alias: sourceAlias,
        agents: Object.fromEntries(localAgents.map(([, , agent]) => [agent, {}])),
        peers: { [peerNode]: peer },
      }
      const delegations = new Delegations({ config, node: new NodeInfo(config), store })
      for (const [nodeId, alias, agentId] of endpoints) {
        if (nodeId === sourceNode && agentId === sourceAgent) continue
        for (const label of [alias, nodeId]) {
          const target = delegations.resolve(`${label}/${agentId}`)
          assert.deepEqual(target, { nodeId, agentId })
          assert.deepEqual(
            delegations.route(target),
            nodeId === sourceNode ? { local: true, agent: agentId } : { local: false, key: `${nodeId}/${agentId}`, config: peer },
          )
        }
      }
    }
  } finally {
    store.close()
  }
})
