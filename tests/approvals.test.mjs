import assert from 'node:assert/strict'
import test from 'node:test'
import { approvalRequest } from '@agent-mesh/contracts/approval'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { Approvals } from '../packages/collab/tasks/lib/approvals.js'
import { FixtureDriver, link, node, until } from './helpers.mjs'

// Synthetic Mesh approval request for the host-neutral lifecycle tests.
const details = () => ({
  schemaVersion: 'mesh.approval/1',
  kind: 'fixture.tool',
  message: 'Allow the fixture tool?',
  resource: { type: 'tool', id: 'fixture-tool' },
  risk: { level: 'unknown' },
  grant: { scope: 'once' },
  choices: ['approve', 'decline'],
  host: { requestId: 'fixture-request' },
})
function setup(t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const controller = new AbortController()
  store.createTask({
    agent: 'worker',
    owner: 'caller',
    binding: 'b',
    task: {
      id: 'task',
      status: { state: S.WORKING, timestamp: new Date().toISOString() },
      contextId: 'ctx',
      metadata: { mesh: { source: { nodeId: 'node', agentId: 'echo', assurance: 'local-agent' } } },
    },
  })
  const e = {
    store,
    c: { agents: { worker: {} } },
    active: new Map([['task', { attempt: { id: 'run', epoch: 1 }, controller }]]),
    owned: (...args) => store.owned(...args),
    mark: (id, state, text, patch) => {
      const r = store.task(id)
      r.value.status.state = state
      r.value.metadata = { ...r.value.metadata, ...patch }
      store.saveTask(r.value)
    },
  }
  const a = new Approvals(e),
    scope = { parentTaskId: 'task', executionId: 'run', epoch: 1 }
  return {
    a,
    e,
    store,
    controller,
    scope,
    start: (ms) => a.request(scope, details(), controller.signal, ms),
    reply: (id, decision = 'approve') => a.respond('worker', 'caller', { taskId: 'task', approvalId: id, decision }),
  }
}
test('approval request validation strips caller-supplied ownership and rejects invalid choices', () => {
  assert.equal(approvalRequest({ ...details(), id: 'forged', owner: 'forged' }).owner, undefined)
  assert.throws(() => approvalRequest({ ...details(), choices: ['approve'] }))
})
for (const decision of ['approve', 'decline'])
  test(`approval ${decision} is an operation decision with owner-bound idempotence`, async (t) => {
    const x = setup(t),
      p = x.start()
    const id = x.store.all('approvals')[0].id
    assert.equal(x.store.task('task').state, S.AUTH_REQUIRED)
    assert.throws(() => x.a.respond('worker', 'intruder', { taskId: 'task', approvalId: id, decision }))
    const receipt = x.reply(id, decision)
    assert.deepEqual(await p, receipt)
    assert.deepEqual(x.reply(id, decision), receipt)
    assert.throws(() => x.reply(id, decision === 'approve' ? 'decline' : 'approve'), /conflicts/)
    assert.equal(x.store.task('task').state, S.WORKING)
    assert.equal(x.store.task('task').value.metadata.approval, null)
  })
for (const action of ['expired', 'canceled', 'closed'])
  test(`approval ${action} invalidates late decisions`, async (t) => {
    const x = setup(t),
      p = x.start(action === 'expired' ? 10 : 1000),
      id = x.store.all('approvals')[0].id
    if (action === 'canceled') x.controller.abort()
    if (action === 'closed') x.a.closeExecution('run')
    const r = await p
    assert.equal(r.status, action)
    assert.equal(r.decision, 'decline')
    assert.throws(() => x.reply(id), /expired/)
  })
test('source delegation defaults closed and parallel requests do not replace pending approval', async (t) => {
  const x = setup(t)
  let row = x.store.task('task')
  row.value.metadata.mesh.source.assurance = 'unknown'
  x.store.saveTask(row.value)
  assert.equal((await x.start()).status, 'not-delegated')
  row = x.store.task('task')
  row.value.metadata.mesh.source.assurance = 'node-attested'
  x.store.saveTask(row.value)
  const p = x.start()
  assert.equal((await x.start()).status, 'busy')
  x.controller.abort()
  await p
})
test('recovery expires persisted approvals without replaying native response', async (t) => {
  const x = setup(t),
    p = x.start()
  const id = x.store.all('approvals')[0].id
  new Approvals(x.e).recover()
  assert.equal(x.store.get('approvals', id).status, 'expired')
  assert.equal(x.store.task('task').value.metadata.approval, null)
  x.controller.abort()
  await p
})
for (const remote of [false, true])
  test(`approval infrastructure through ${remote ? 'remote' : 'local'} initiating agent tools`, async (t) => {
    const targetDriver = new FixtureDriver(async (job) => {
      const r = await job.requestApproval(details())
      return { state: 'completed', text: `host handled ${r.decision}` }
    })
    const a = await node(t, {
      drivers: new Map([
        ['one', new FixtureDriver()],
        ['two', targetDriver],
      ]),
    })
    let b = a,
      to = 'test/two'
    if (remote) {
      b = await node(t, { drivers: new Map([['two', targetDriver]]), config: { nodeId: 'remote-node', alias: 'remote' } })
      link(a, 'remote', b, 'two')
      to = 'remote/two'
    }
    const scope = { id: 'caller-session', agentId: 'one' }
    const sent = await a.host.command(scope, 'task.send', { to, text: 'test', waitMs: 0 })
    const ref = sent.delegationRef
    assert.match(ref, /^delegation:/)
    const waiting = await until(async () => {
      const r = await a.host.command(scope, 'task.get', { ref })
      return r.disposition === 'auth-required' ? r : null
    })
    const approval = waiting.task.metadata.approval
    const notifications = a.store.all('inbox').filter((i) => i.approval?.id === approval.id)
    assert.equal(notifications.length, 1)
    a.ctx.meshDelegations.update(ref.slice('delegation:'.length), { task: waiting.task })
    assert.equal(a.store.all('inbox').filter((i) => i.approval?.id === approval.id).length, 1)
    await assert.rejects(a.host.command({ id: 'other', agentId: 'one' }, 'approval.respond', { ref, approvalId: approval.id, decision: 'approve' }))
    await a.host.command(scope, 'approval.respond', { ref, approvalId: approval.id, decision: 'decline' })
    assert.equal(a.store.all('inbox').find((i) => i.approval?.id === approval.id).status, 'acknowledged')
    const done = await until(async () => {
      const r = await a.host.command(scope, 'task.get', { ref })
      return r.disposition === 'completed' ? r : null
    })
    assert.match(JSON.stringify(done), /host handled decline/)
  })
