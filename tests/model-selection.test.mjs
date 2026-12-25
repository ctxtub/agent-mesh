import assert from 'node:assert/strict'
import test from 'node:test'
import { modelSelection, S } from '@agent-mesh/kernel/a2a'
import { FixtureDriver, link, node, operator, request, rpc, taskCommand } from './helpers.mjs'

test('model crosses nodes and stays on the same task through clarification; next task may choose again', async (t) => {
  const seen = []
  let turn = 0
  const d = new FixtureDriver(async (job) => {
    seen.push(job.model)
    return ++turn === 1 ? { state: 'input-required', text: 'more?' } : { state: 'completed', text: 'done' }
  })
  const a = await node(t, { config: { nodeId: 'caller', alias: 'caller' } }),
    b = await node(t, { drivers: new Map([['one', d]]), config: { nodeId: 'target', alias: 'target' } })
  link(a, 'target', b)
  const model = { id: 'first' }
  const first = await taskCommand(a, operator, 'task.send', { to: 'target/one', text: 'work', model })
  assert.equal(first.disposition, 'input-required')
  assert.deepEqual(first.task.metadata.mesh.requestedModel, model)
  const owner = b.store.task(first.task.id).owner
  const changed = request('changed', { taskId: first.task.id })
  changed.message.metadata = { mesh: { model: { id: 'other' } } }
  assert.throws(() => b.ctx.meshEngine.accept('one', owner, changed), /cannot change/)
  const second = await taskCommand(a, operator, 'task.input', { ref: first.taskRef, text: 'answer' })
  assert.equal(second.disposition, 'completed')
  await taskCommand(a, operator, 'task.send', { to: 'target/one', conversation: first.conversation, text: 'next', model: { id: 'second' } })
  assert.deepEqual(seen, [model, model, { id: 'second' }])
})

test('known selected default is persisted and reused for later turns of a task', async (t) => {
  const seen = []
  const d = new FixtureDriver(async (job) => {
    seen.push(job.model)
    job.checkpoint({ model: { id: 'default-host-model' } })
    return seen.length === 1 ? { state: 'input-required', text: 'more' } : { state: 'completed', text: 'ok' }
  })
  const n = await node(t, { drivers: new Map([['one', d]]) })
  const first = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request())).task
  assert.equal(first.metadata.mesh.selectedModel.id, 'default-host-model')
  await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('answer', { taskId: first.id }))
  assert.deepEqual(seen, [undefined, { id: 'default-host-model' }])
})

test('local commands and inbound RPC reject unsupported models before creating work', async (t) => {
  let runs = 0
  const d = new FixtureDriver(async () => {
    runs++
    return { state: 'completed' }
  })
  const describe = d.describe.bind(d)
  d.describe = () => ({ ...describe(), modelSelection: false })
  const n = await node(t, { drivers: new Map([['one', d]]) })
  const local = await taskCommand(n, operator, 'task.send', { to: 'test/one', text: 'work', model: { id: 'chosen' } })
  assert.equal(local.disposition, 'failed')
  assert.match(local.error, /does not support/)
  const incoming = request('work', { metadata: { mesh: { model: { id: 'chosen' } } } })
  assert.throws(
    () => n.ctx.meshEngine.accept('one', 'peer', incoming),
    (e) => e.reason === 'UNSUPPORTED',
  )
  assert.equal((await rpc(n, 'one', 'SendMessage', incoming)).data.error.data[0].reason, 'UNSUPPORTED')
  assert.equal(runs, 0)
  assert.equal(n.store.tasks().length, 0)
  assert.equal(n.store.all('bindings').length, 0)
})

test('a peer without model-selection support cannot silently ignore an explicit model', async (t) => {
  const d = new FixtureDriver()
  const describe = d.describe.bind(d)
  d.describe = () => ({ ...describe(), modelSelection: false })
  const a = await node(t, { config: { nodeId: 'caller', alias: 'caller' } }),
    b = await node(t, { drivers: new Map([['one', d]]), config: { nodeId: 'old', alias: 'old' } })
  link(a, 'old', b)
  const r = await taskCommand(a, operator, 'task.send', { to: 'old/one', text: 'work', model: { id: 'chosen' } })
  assert.equal(r.disposition, 'failed')
  assert.match(r.error, /does not support/)
  assert.equal(b.store.db.prepare('select count(*) n from tasks').get().n, 0)
})

test('modelSelection validates effort shape and preserves host values', () => {
  const value = { id: 'model', provider: 'provider', effort: 'HOST-Level' }
  assert.deepEqual(modelSelection(value), value)
  assert.deepEqual(modelSelection({ id: 'model', effort: 'x'.repeat(64) }), { id: 'model', effort: 'x'.repeat(64) })
  for (const effort of [null, 1, '', 'x'.repeat(65)]) {
    assert.throws(() => modelSelection({ id: 'model', effort }), /model\.effort: invalid string/)
  }
  assert.throws(() => modelSelection({ id: 'model', extra: true }), /Unknown model field/)
})

test('undeclared effort support rejects task creation and still accepts model-only tasks', async (t) => {
  const seen = []
  const d = new FixtureDriver(async (job) => {
    seen.push(job.model)
    return { state: 'completed' }
  })
  const n = await node(t, { drivers: new Map([['one', d]]) })
  const send = (model) => taskCommand(n, operator, 'task.send', { to: 'test/one', text: 'work', model })
  const rejected = await send({ id: 'model', effort: 'high' })
  assert.equal(rejected.disposition, 'failed')
  assert.match(rejected.error, /This runtime does not accept model\.effort/)
  assert.equal(n.store.tasks().length, 0)
  assert.equal((await send({ id: 'model' })).disposition, 'completed')
  assert.deepEqual(seen, [{ id: 'model' }])
})

test('effort crosses nodes and cannot change during clarification', async (t) => {
  const seen = []
  const d = new FixtureDriver(async (job) => {
    seen.push(job.model)
    return seen.length === 1 ? { state: 'input-required', text: 'more?' } : { state: 'completed' }
  })
  const describe = d.describe.bind(d)
  d.describe = () => ({ ...describe(), effortSelection: true })
  const a = await node(t, { config: { nodeId: 'caller', alias: 'caller' } })
  const b = await node(t, { config: { nodeId: 'target', alias: 'target' }, drivers: new Map([['one', d]]) })
  link(a, 'target', b)
  const model = { id: 'model', effort: 'high' }
  const first = await taskCommand(a, operator, 'task.send', { to: 'target/one', text: 'work', model })
  assert.equal(first.disposition, 'input-required')
  const changed = request('answer', { taskId: first.task.id, metadata: { mesh: { model: { ...model, effort: 'low' } } } })
  assert.throws(() => b.ctx.meshEngine.accept('one', b.store.task(first.task.id).owner, changed), /Model cannot change within a task/)
  const second = await taskCommand(a, operator, 'task.input', { ref: first.taskRef, text: 'answer' })
  assert.equal(second.disposition, 'completed')
  assert.deepEqual(seen, [model, model])
})

test('checkpoint effort is replaced per turn and never becomes a model selection', async (t) => {
  const seen = []
  const driver = new FixtureDriver(async (job) => {
    seen.push(job.model)
    job.checkpoint({ model: { id: 'model' }, effort: { requested: null, reported: seen.length === 1 ? 'high' : null } })
    return seen.length === 1 ? { state: 'input-required', text: 'more?' } : { state: 'completed' }
  })
  const n = await node(t, { drivers: new Map([['one', driver]]) })
  const first = await taskCommand(n, operator, 'task.send', { to: 'test/one', text: 'work' })
  assert.deepEqual(first.task.metadata.mesh.effort, { requested: null, reported: 'high' })
  const second = await taskCommand(n, operator, 'task.input', { ref: first.taskRef, text: 'answer' })
  assert.deepEqual(second.task.metadata.mesh.effort, { requested: null, reported: null })
  assert.deepEqual(seen, [undefined, { id: 'model' }])
})

test('checkpoint validates effort and turn/start records the request only', async (t) => {
  const driver = new FixtureDriver(async (job) => {
    for (const effort of [null, [], { requested: 'high' }, { requested: 1, reported: null }, { requested: null, reported: 'x'.repeat(65) }]) {
      assert.throws(() => job.checkpoint({ effort }), /Invalid checkpoint effort/)
    }
    job.checkpoint({ effort: { requested: 'high', reported: 'low' } })
    return { state: 'completed' }
  })
  const describe = driver.describe.bind(driver)
  driver.describe = () => ({ ...describe(), effortSelection: true })
  const n = await node(t, { drivers: new Map([['one', driver]]) })
  const model = { id: 'model', effort: 'high' }
  const result = await taskCommand(n, operator, 'task.send', { to: 'test/one', text: 'work', model })
  assert.equal(result.task.status.state, S.COMPLETED)
  assert.deepEqual(result.task.metadata.mesh.effort, { requested: 'high', reported: 'low' })
  const events = n.ctx.meshEngine.transcriptForward(result.task.id, 0).events
  assert.deepEqual(events.find(({ event }) => event.type === 'turn/start').event.data.model, model)
})
