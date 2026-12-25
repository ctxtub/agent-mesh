import assert from 'node:assert/strict'
import test from 'node:test'
import { validateDriver } from '@agent-mesh/contracts/driver'
import { S } from '@agent-mesh/kernel/a2a'
import { EchoDriver } from '../examples/echo-driver.mjs'
import { FixtureDriver, node, request, until } from './helpers.mjs'

test('invalid descriptors and method mismatches fail at the composition boundary', () => {
  for (const patch of [
    { apiVersion: 'mesh.driver/1' },
    { inputModes: [] },
    { inputModes: ['image/png'] },
    { input: 'yes' },
    { cancel: undefined },
    { models: true },
  ]) {
    const d = new EchoDriver(),
      base = d.describe()
    d.describe = () => ({ ...base, ...patch })
    assert.throws(() => validateDriver(d))
  }
  for (const method of ['run', 'health', 'close']) {
    const d = new EchoDriver()
    d[method] = undefined
    assert.throws(() => validateDriver(d), new RegExp(method))
  }
  const d = new EchoDriver()
  d.models = async () => ({ models: [] })
  assert.throws(() => validateDriver(d), /mismatch/)
})

test('model catalog and selection are independent capabilities', async () => {
  const catalog = new EchoDriver(),
    base = catalog.describe()
  catalog.models = async () => ({ models: [] })
  catalog.describe = () => ({ ...base, models: true })
  assert.equal(validateDriver(catalog).modelSelection, false)
  const selector = new EchoDriver()
  selector.describe = () => ({ ...base, modelSelection: true })
  assert.equal(validateDriver(selector).models, false)
})

test('minimal example executes through Mesh and rejects unsupported continuation and models', async (t) => {
  const n = await node(t, { drivers: new Map([['one', new EchoDriver()]]) })
  const first = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('original text'))).task
  assert.equal(first.status.state, S.COMPLETED)
  assert.equal(first.artifacts[0].parts[0].text, 'original text')
  await assert.rejects(
    n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('follow up', { contextId: first.contextId })),
    (e) => e.reason === 'UNSUPPORTED',
  )
  await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'peer', 'mesh.models.list'), (e) => e.reason === 'UNSUPPORTED')
  await assert.rejects(
    n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', request('work', { metadata: { mesh: { model: { id: 'unsupported' } } } })),
    (e) => e.reason === 'UNSUPPORTED',
  )
  assert.equal(n.store.tasks().length, 1)
})

test('unsupported cancellation and clarification cannot invoke native actions or pause a task', async (t) => {
  let release,
    started = false,
    hostSignal
  const gate = new Promise((resolve) => (release = resolve))
  const driver = new FixtureDriver(async (job) => {
    hostSignal = job.signal
    await assert.rejects(job.call('task.request_input', { question: 'Unsupported input?' }), (e) => e.reason === 'UNSUPPORTED')
    started = true
    await gate
    return { state: 'completed', hostFinal: true }
  })
  const base = driver.describe()
  driver.describe = () => ({ ...base, cancel: false, input: false })
  const n = await node(t, { drivers: new Map([['one', driver]]) })
  try {
    const task = (await n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', { ...request(), configuration: { returnImmediately: true } })).task
    await until(() => started)
    await assert.rejects(n.ctx.meshAgentApi.rpc('one', 'peer', 'CancelTask', { id: task.id }), (e) => e.reason === 'UNSUPPORTED')
    assert.equal(hostSignal.aborted, false)
    assert.equal(n.store.all('controls').length, 0)
    release()
    assert.equal((await n.ctx.meshEngine.wait('one', 'peer', task.id)).status.state, S.COMPLETED)
  } finally {
    release()
  }
})
