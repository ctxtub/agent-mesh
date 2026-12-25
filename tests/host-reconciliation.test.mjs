// provenance: synthetic — isolated in-process host with explicit dispatch, observation and abort gates.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { finalReplyEvent } from '@agent-mesh/contracts/transcript'
import { provide } from '@agent-mesh/host'
import { S } from '@agent-mesh/kernel/a2a'
import { Store } from '@agent-mesh/store'
import { $transcriptCaps } from '@agent-mesh/tasks'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { FixtureDriver, node, operator, request, TOKEN, until } from './helpers.mjs'

const receipt = { runtimeSessionId: 'session-1', runtimeTurnId: 'turn-1', reference: { message: 'message-1' } }
const settled = (text = 'confirmed reply', value = receipt) => ({
  state: 'settled',
  receipt: value,
  result: { state: 'completed', text },
})
const prepare = (job, credentialGeneration = 'generation-1') =>
  job.prepareDispatch({ kind: job.binding.runtimeSessionId ? 'resume' : 'start', credentialGeneration, reference: { locator: job.executionId } })
const forAbort = (signal) => {
  signal.throwIfAborted()
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
}

class ReconcilableDriver extends FixtureDriver {
  constructor(run, observe) {
    super(run)
    this.reconcile = observe
  }

  bind({ reconcile }) {
    this.wake = reconcile
  }
}

const drivers = (driver) => new Map([['one', driver]])
const capped = (maxEvents) => [provide($transcriptCaps, { maxEvents })]
async function start(t, driver, config, options = {}) {
  const first = await node(null, { drivers: drivers(driver), config, ...options })
  t.after(() => first.close())
  return first
}
async function restart(t, first, driver, ports = []) {
  const { input, instanceRoot, plugins } = first.test
  const next = await new MeshNode(input, { instanceRoot, plugins, drivers: drivers(driver), env: { TEST_TOKEN: TOKEN }, ports }).start()
  t.after(() => next.close())
  return next
}

const submit = (n, text, contextId = 'context') => n.ctx.meshEngine.accept('one', 'peer', request(text, { contextId }))
const task = (n, id) => n.store.task(id).value
const byTask = (n, id) => n.store.all('attempts').find((a) => a.taskId === id)
const bindingOf = (n, id) => n.store.get('bindings', n.store.task(id).binding)
const waitState = (n, id, state) => until(() => task(n, id).status.state === state && task(n, id))
const audit = (n, id) => n.store.all('diagnostics').filter((d) => d.taskId === id && d.kind === 'dispatch-settled')

// Restore the exact persisted rows from immediately before graceful close. This exercises the hard
// restart window with the running phase and the lock as they would be on disk at process death.
function restoreCrashWindow(n, attempt, binding, savedTask) {
  const store = new Store(join(n.test.input.stateDir, 'mesh.sqlite'))
  try {
    store.tx(() => {
      store.put('attempts', attempt.id, attempt)
      store.put('bindings', binding.id, binding)
      store.saveTask(savedTask)
    })
  } finally {
    store.close()
  }
}

test('restart before the dispatch intent safely resumes the queued attempt', async (t) => {
  const ready = Promise.withResolvers()
  const before = new ReconcilableDriver(
    async (job) => {
      ready.resolve(job)
      await forAbort(job.signal)
    },
    () => assert.fail('a request without durable intent cannot need reconciliation'),
  )
  const n = await start(t, before)
  const sent = submit(n, 'not yet dispatched')
  const original = await ready.promise
  const snapshot = [byTask(n, sent.id), bindingOf(n, sent.id), task(n, sent.id)]
  assert.equal(snapshot[0].phase, 'running')
  assert.equal(snapshot[0].operation, undefined)
  await n.close()
  restoreCrashWindow(n, ...snapshot)

  let runs = 0
  const next = await restart(
    t,
    n,
    new ReconcilableDriver(
      async (job) => {
        runs++
        assert.equal(job.executionId, original.executionId)
        const operation = prepare(job)
        assert.equal(operation.requestKey, original.executionId)
        job.acceptDispatch(receipt)
        return { state: 'completed', hostFinal: true, text: job.text }
      },
      () => assert.fail('unexpected reconcile'),
    ),
  )
  assert.equal((await waitState(next, sent.id, S.COMPLETED)).artifacts[0].parts[0].text, 'not yet dispatched')
  assert.equal(runs, 1)
  assert.equal(audit(next, sent.id).length, 1)
})

test('connection lost before registering intent releases the binding without guessing or sending', async (t) => {
  let runs = 0
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        if (++runs === 1) throw new Error('disconnected during preflight')
        prepare(job)
        job.acceptDispatch(receipt)
        return { state: 'completed', hostFinal: true, text: job.text }
      },
      () => assert.fail('no intent means no possible acceptance'),
    ),
  )
  const first = submit(n, 'before wire')
  await waitState(n, first.id, S.REJECTED)
  assert.equal(byTask(n, first.id).operation, undefined)
  assert.equal(bindingOf(n, first.id).activeExecutionId, undefined)
  await waitState(n, submit(n, 'explicit next task').id, S.COMPLETED)
  assert.equal(runs, 2)
})

test('host accepted before receipt was saved: restart reconciles once, then dispatches the queued successor', async (t) => {
  const accepted = Promise.withResolvers()
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        const operation = prepare(job)
        accepted.resolve(operation) // Synthetic host accepted the request; no acceptDispatch checkpoint reached.
        await forAbort(job.signal)
      },
      () => assert.fail('original observation should be shut down'),
    ),
  )
  const first = submit(n, 'accepted unsaved')
  const operation = await accepted.promise
  const later = submit(n, 'next turn')
  const snapshot = [byTask(n, first.id), bindingOf(n, first.id), task(n, first.id)]
  assert.equal(snapshot[0].receipt, undefined)
  assert.equal(snapshot[1].activeExecutionId, snapshot[0].id)
  assert.ok(snapshot[1].epoch > snapshot[0].epoch)
  await n.close()
  restoreCrashWindow(n, ...snapshot)

  let queryCount = 0
  let dispatchCount = 0
  const observing = Promise.withResolvers()
  const response = Promise.withResolvers()
  const next = await restart(
    t,
    n,
    new ReconcilableDriver(
      async (job) => {
        dispatchCount++
        assert.equal(job.taskId, later.id)
        assert.equal(job.binding.runtimeSessionId, receipt.runtimeSessionId)
        assert.equal(prepare(job).kind, 'resume')
        job.acceptDispatch({ ...receipt, runtimeTurnId: 'turn-2' })
        return { state: 'completed', hostFinal: true, text: job.text }
      },
      async (query) => {
        queryCount++
        observing.resolve(query)
        return response.promise
      },
    ),
  )
  const query = await observing.promise
  assert.deepEqual(query.operation, operation)
  assert.equal(query.text, 'accepted unsaved')
  assert.equal(query.receipt, undefined)
  const sweeps = [next.ctx.meshEngine.sweep(), next.ctx.meshEngine.sweep()]
  assert.equal(dispatchCount, 0)
  assert.equal(task(next, later.id).status.state, S.SUBMITTED)
  response.resolve(settled())
  await Promise.all(sweeps)
  await waitState(next, later.id, S.COMPLETED)
  const visible = await next.ctx.meshAgentApi.rpc('one', 'peer', 'GetTask', { id: first.id })
  assert.equal(visible.status.state, S.COMPLETED)
  assert.deepEqual(
    visible.artifacts.map((artifact) => artifact.parts[0].text),
    ['confirmed reply'],
  )
  assert.deepEqual(byTask(next, first.id).receipt, receipt)
  assert.equal(audit(next, first.id).length, 1)
  await next.ctx.meshEngine.sweep()
  assert.equal(queryCount, 1)
  assert.equal(dispatchCount, 1)

  await next.close()
  const final = await restart(
    t,
    n,
    new ReconcilableDriver(
      () => assert.fail('settled attempts must not dispatch'),
      () => assert.fail('settled attempts must not query'),
    ),
  )
  assert.deepEqual(task(final, first.id).artifacts, visible.artifacts)
  assert.equal(audit(final, first.id).length, 1)
  assert.equal(final.ctx.meshEngine.transcriptForward(first.id, 0).events.filter(({ event }) => event.type === 'turn/end').length, 1)
})

test('definitive non-acceptance rejects the original dispatch without retrying it', async (t) => {
  let runs = 0
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job)
      if (++runs === 1) throw new Error('lost after registering request')
      job.acceptDispatch(receipt)
      return { state: 'completed', hostFinal: true, text: job.text }
    },
    async (query) => {
      assert.equal(query.receipt, undefined)
      return { state: 'notAccepted', evidence: 'definitive pre-acceptance rejection' }
    },
  )
  const n = await start(t, driver)
  const sent = submit(n, 'explicitly not accepted')
  const value = await waitState(n, sent.id, S.REJECTED)
  assert.equal(value.metadata.executionObservation, undefined)
  assert.equal(value.metadata.failureCode, 'HOST_NOT_STARTED')
  assert.equal(audit(n, sent.id)[0].basis, 'definitive pre-acceptance rejection')
  assert.equal(runs, 1)
  await waitState(n, submit(n, 'new request').id, S.COMPLETED)
  assert.equal(runs, 2)
})

test('unknown evidence keeps the binding, backs off sweeps and accepts a later reconnect notification', async (t) => {
  let queries = 0
  let observation = { state: 'unknown', reason: 'identity not proven' }
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job)
      throw new Error('transport closed')
    },
    async () => {
      queries++
      return observation
    },
  )
  const n = await start(t, driver)
  const sent = submit(n, 'uncertain')
  await until(() => byTask(n, sent.id)?.cause === 'identity not proven')
  const later = submit(n, 'must wait')
  await Promise.all([n.ctx.meshEngine.sweep(), n.ctx.meshEngine.sweep()])
  assert.equal(queries, 1)
  assert.equal(task(n, sent.id).status.state, S.WORKING)
  assert.equal(task(n, sent.id).metadata.executionObservation, 'uncertain')
  assert.equal(task(n, later.id).status.state, S.SUBMITTED)
  assert.equal(bindingOf(n, sent.id).activeExecutionId, byTask(n, sent.id).id)

  observation = { state: 'active', receipt }
  driver.wake()
  await until(() => byTask(n, sent.id).receipt)
  assert.equal(task(n, sent.id).metadata.executionObservation, undefined)
  assert.equal(task(n, later.id).status.state, S.SUBMITTED)
  observation = { state: 'notAccepted', evidence: 'lookup did not find the run' }
  driver.wake()
  await until(() => task(n, sent.id).metadata.executionObservation === 'uncertain')
  assert.equal(byTask(n, sent.id).receipt.runtimeTurnId, receipt.runtimeTurnId)
  assert.equal(task(n, sent.id).status.state, S.WORKING)

  observation = settled()
  driver.online = false // Keep the follow-up queued so it cannot change the probe count.
  driver.wake()
  await waitState(n, sent.id, S.COMPLETED)
  assert.equal(queries, 4)
})

test('credential change ends old observation and stale results cannot overwrite the new generation', async (t) => {
  const dispatching = Promise.withResolvers()
  const firstProbe = Promise.withResolvers()
  const releaseOldProbe = Promise.withResolvers()
  let queries = 0
  let generation = 'generation-1'
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job, generation)
      job.acceptDispatch(receipt)
      dispatching.resolve(job)
      await forAbort(job.signal)
    },
    async (query) => {
      if (++queries === 1) {
        firstProbe.resolve(query)
        // Simulate a transport that delivers a result after it is aborted.
        return releaseOldProbe.promise
      }
      assert.equal(generation, 'generation-3')
      assert.equal(query.operation.credentialGeneration, 'generation-1')
      assert.deepEqual(query.receipt, receipt)
      return { ...settled('verified by current generation'), transcript: { events: [{ ...finalReplyEvent('kept', 'current process'), turn: 99 }] } }
    },
  )
  const n = await start(t, driver)
  const sent = submit(n, 'rotate')
  const job = await dispatching.promise
  generation = 'generation-2'
  driver.wake()
  const query = await firstProbe.promise
  assert.equal(job.signal.reason, 'reconcile')
  generation = 'generation-3'
  driver.wake()
  assert.equal(query.signal.aborted, true)
  await n.ctx.meshEngine.sweep()
  assert.equal(queries, 1)
  releaseOldProbe.resolve({ ...settled('superseded generation'), transcript: { events: [finalReplyEvent('stale', 'stale process')] } })
  const value = await waitState(n, sent.id, S.COMPLETED)
  assert.equal(value.artifacts[0].parts[0].text, 'verified by current generation')
  const rows = n.ctx.meshEngine.transcriptForward(sent.id, 0).events.map(({ event }) => event)
  assert.equal(rows.find((row) => row.id === 'kept').turn, byTask(n, sent.id).epoch)
  assert.ok(!rows.some((row) => row.id === 'stale'))
  assert.equal(queries, 2)
  assert.equal(audit(n, sent.id).length, 1)
})

test('cancel intent survives timeout and restart, then cancels only the receipted attempt', async (t) => {
  const ready = Promise.withResolvers()
  const observed = Promise.withResolvers()
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job)
      job.acceptDispatch(receipt)
      ready.resolve(job)
      await forAbort(job.signal)
    },
    async (query) => {
      observed.resolve(query)
      await forAbort(query.signal)
    },
  )
  const n = await start(t, driver, { cancelMs: 100 })
  const sent = submit(n, 'cancel me')
  const job = await ready.promise
  const cancel = n.ctx.meshEngine.cancel('one', 'peer', sent.id)
  const query = await observed.promise
  assert.equal(job.signal.reason, 'cancel')
  assert.deepEqual(query.cancelIntent, byTask(n, sent.id).cancelIntent)
  assert.deepEqual(query.receipt, receipt)
  await assert.rejects(cancel, { reason: 'EXECUTION_UNKNOWN' })
  assert.equal(task(n, sent.id).status.state, S.WORKING)
  await n.close()
  assert.equal(query.signal.reason, 'shutdown')

  const next = await restart(
    t,
    n,
    new ReconcilableDriver(
      () => assert.fail('cancel must not replay'),
      async (recovered) => {
        assert.equal(recovered.executionId, query.executionId)
        assert.deepEqual(recovered.cancelIntent, query.cancelIntent)
        assert.deepEqual(recovered.receipt, receipt)
        return { state: 'settled', receipt, result: { state: 'canceled', text: 'confirmed interrupted' } }
      },
    ),
  )
  await waitState(next, sent.id, S.CANCELED)
  assert.equal((await next.ctx.meshEngine.cancel('one', 'peer', sent.id)).status.state, S.CANCELED)
  assert.equal(audit(next, sent.id).length, 1)
})

test('confirmed normal completion wins a concurrent cancel and stays idempotent', async (t) => {
  const ready = Promise.withResolvers()
  const completed = Promise.withResolvers()
  t.after(() => completed.resolve({ state: 'completed', hostFinal: true, text: '' }))
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        prepare(job)
        job.acceptDispatch(receipt)
        ready.resolve(job)
        return completed.promise
      },
      () => assert.fail('host final must settle without another query'),
    ),
  )
  const sent = submit(n, 'completion wins')
  const job = await ready.promise
  const canceled = n.ctx.meshEngine.cancel('one', 'peer', sent.id)
  assert.equal(job.signal.aborted, true)
  assert.ok(byTask(n, sent.id).cancelIntent)
  completed.resolve({ state: 'completed', hostFinal: true, text: 'already finished' })
  await assert.rejects(canceled, /did not enter canceled state/)
  const value = await waitState(n, sent.id, S.COMPLETED)
  assert.equal(value.artifacts[0].parts[0].text, 'already finished')
  await n.ctx.meshEngine.sweep()
  assert.equal(audit(n, sent.id).length, 1)
})

test('cancel invalidates an in-flight observation and does not mask proved completion', async (t) => {
  const observing = Promise.withResolvers()
  const old = Promise.withResolvers()
  let queries = 0
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        prepare(job)
        job.acceptDispatch(receipt)
        throw new Error('observation disconnected')
      },
      async (query) => {
        if (++queries === 1) {
          observing.resolve(query)
          return old.promise
        }
        assert.ok(query.cancelIntent)
        return settled('completed before interrupt')
      },
    ),
  )
  const sent = submit(n, 'cancel during recovery')
  const query = await observing.promise
  const cancel = n.ctx.meshEngine.cancel('one', 'peer', sent.id)
  assert.equal(query.signal.aborted, true)
  old.resolve({ state: 'unknown', reason: 'superseded observation' })
  await assert.rejects(cancel, /did not enter canceled state/)
  assert.equal(task(n, sent.id).artifacts[0].parts[0].text, 'completed before interrupt')
  assert.equal(audit(n, sent.id).length, 1)
})

test('receipt checkpoint rollback cannot leave only one record associated', async (t) => {
  const ready = Promise.withResolvers()
  const deliver = Promise.withResolvers()
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job)
      ready.resolve(job)
      await deliver.promise
      job.acceptDispatch(receipt)
      assert.fail('failed binding write must abort the checkpoint')
    },
    async (query) => {
      assert.equal(query.receipt, undefined)
      return settled()
    },
  )
  const n = await start(t, driver)
  const sent = submit(n, 'receipt arrives while storage faults')
  await ready.promise
  const put = n.store.put.bind(n.store)
  let interrupted = false
  n.store.put = (bucket, key, value) => {
    if (bucket === 'bindings' && value.runtimeSessionId === receipt.runtimeSessionId && !interrupted) {
      interrupted = true
      throw new Error('synthetic receipt transaction fault')
    }
    return put(bucket, key, value)
  }
  deliver.resolve()
  await waitState(n, sent.id, S.COMPLETED)
  assert.equal(interrupted, true)
  assert.deepEqual(byTask(n, sent.id).receipt, receipt)
  assert.equal(bindingOf(n, sent.id).runtimeSessionId, receipt.runtimeSessionId)
  assert.equal(audit(n, sent.id).length, 1)
})

test('observation deadline aborts and retries an unanswered query with the same attempt', async (t) => {
  // The production deadline is 10s; inject a short one so the real timer path runs quickly.
  const observed = Promise.withResolvers()
  let queries = 0
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job)
      throw new Error('lost connection')
    },
    async (query) => {
      if (++queries === 1) {
        observed.resolve(query)
        await forAbort(query.signal)
      }
      assert.equal(query.executionId, (await observed.promise).executionId)
      return settled('confirmed after timeout')
    },
  )
  const n = await start(t, driver, undefined, { recoveryQueryMs: 100 })
  const sent = submit(n, 'recover from timeout')
  const first = await observed.promise
  await waitState(n, sent.id, S.COMPLETED)
  assert.equal(first.signal.reason, 'query timed out')
  assert.equal(queries, 2)
  assert.equal(task(n, sent.id).artifacts[0].parts[0].text, 'confirmed after timeout')
})

test('stopping the node drops an unanswered query at once instead of waiting for its deadline', async (t) => {
  const observed = Promise.withResolvers()
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        prepare(job)
        throw new Error('lost connection')
      },
      (query) => {
        observed.resolve(query)
        return new Promise(() => {})
      },
    ),
  )
  submit(n, 'left unconfirmed')
  const { signal } = await observed.promise
  const closing = n.close()
  assert.equal(signal.reason, 'shutdown')
  await closing
})

test('canceling a queued successor leaves the in-flight binding untouched', async (t) => {
  const ready = Promise.withResolvers()
  const complete = Promise.withResolvers()
  let runs = 0
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        runs++
        prepare(job)
        job.acceptDispatch(receipt)
        ready.resolve(job)
        return Promise.race([complete.promise, forAbort(job.signal)])
      },
      () => assert.fail('canceling a different task must not query the active attempt'),
    ),
  )
  const first = submit(n, 'first turn')
  const job = await ready.promise
  const queued = submit(n, 'queued turn')
  const canceled = await n.ctx.meshEngine.cancel('one', 'peer', queued.id)
  assert.equal(canceled.status.state, S.CANCELED)
  assert.equal(job.signal.aborted, false)
  assert.equal(byTask(n, first.id).cancelIntent, undefined)
  assert.equal(bindingOf(n, first.id).activeExecutionId, job.executionId)
  complete.resolve({ state: 'completed', hostFinal: true, text: 'first turn completed' })
  await waitState(n, first.id, S.COMPLETED)
  await until(() => byTask(n, queued.id).phase === 'discarded')
  assert.equal(runs, 1)
})

test('recovery sees durable process snapshots and spends the reserved slot on one authoritative final', async (t) => {
  const ready = Promise.withResolvers()
  const initial = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        prepare(job)
        job.acceptDispatch(receipt)
        job.transcript(finalReplyEvent('earlier', '活跃过程'))
        job.transcript(finalReplyEvent('second', '仍在配额内'))
        job.transcript(finalReplyEvent('active-over-quota', 'dropped before restart'))
        ready.resolve()
        await forAbort(job.signal)
      },
      () => assert.fail('original observation should be shut down'),
    ),
    {},
    { ports: capped(6) },
  )
  const sent = submit(initial, 'restart with process')
  await ready.promise
  await initial.close()
  const reply = '最终正文'.repeat(3000)
  const n = await restart(
    t,
    initial,
    new ReconcilableDriver(
      () => assert.fail('restart must not dispatch'),
      async (query) => {
        assert.ok(query.transcript.deadline > performance.now())
        assert.ok(query.transcript.read().some((row) => row.id === 'earlier' && row.display.text === '活跃过程'))
        return {
          ...settled(reply),
          result: { ...settled(reply).result, transcriptFinal: { id: 'confirmed' } },
          transcript: { events: [finalReplyEvent('after', 'after restart'), finalReplyEvent('over-quota', 'first to drop')] },
        }
      },
    ),
    capped(6),
  )
  const value = await waitState(n, sent.id, S.COMPLETED)
  assert.equal(value.artifacts[0].parts[0].text, reply)
  const rows = n.ctx.meshEngine.transcriptForward(sent.id, 0).events.map(({ event }) => event)
  assert.equal(rows.filter((row) => row.type === 'turn/start').length, 1)
  const final = rows.filter((row) => row.display?.final === true)
  assert.equal(final.length, 1)
  assert.equal(final[0].id, 'confirmed')
  assert.equal(final[0].truncated, true)
  assert.ok(reply.startsWith(final[0].display.text))
  assert.equal(final[0].display.text.includes('�'), false)
  assert.deepEqual(rows.at(-1).display.final, ['confirmed'])
  assert.equal(
    rows.some((row) => row.id === 'over-quota' || row.id === 'active-over-quota'),
    false,
  )
  assert.equal(rows.filter((row) => row.data.code === 'TRANSCRIPT_QUOTA').length, 1)
  assert.equal(rows.filter((row) => row.type === 'turn/end').length, 1)
})

test('live settlement writes an authoritative final even when engine events have used the entire quota', async (t) => {
  const n = await start(
    t,
    new ReconcilableDriver(
      async (job) => {
        prepare(job)
        job.acceptDispatch(receipt)
        job.transcript(finalReplyEvent('over-quota', 'process only'))
        return { state: 'completed', hostFinal: true, text: 'confirmed reply', transcriptFinal: {} }
      },
      () => assert.fail('live completion must not query'),
    ),
    {},
    { ports: capped(2) },
  )
  const sent = submit(n, 'live with exhausted quota')
  const value = await waitState(n, sent.id, S.COMPLETED)
  assert.equal(value.artifacts[0].parts[0].text, 'confirmed reply')
  const rows = n.ctx.meshEngine.transcriptForward(sent.id, 0).events.map(({ event }) => event)
  assert.equal(
    rows.some((row) => row.id === 'over-quota'),
    false,
  )
  const final = rows.filter((row) => row.display?.final === true)
  assert.equal(final.length, 1)
  assert.equal(final[0].display.text, 'confirmed reply')
  assert.deepEqual(rows.at(-1).display.final, [final[0].id])
})

test('running input requires a receipt and records concurrent message retries once in the same epoch', async (t) => {
  const dispatch = Promise.withResolvers(),
    acknowledged = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const replacement = { ...receipt, runtimeTurnId: 'steered-turn' }
  const driver = new ReconcilableDriver(
    async (job) => {
      prepare(job)
      dispatch.resolve(job)
      await Promise.race([acknowledged.promise, forAbort(job.signal)])
      job.acceptDispatch(receipt)
      await Promise.race([finish.promise, forAbort(job.signal)])
      return { ...settled().result, hostFinal: true }
    },
    () => ({ state: 'active', receipt: replacement }),
  )
  const describe = driver.describe.bind(driver)
  driver.describe = () => ({ ...describe(), steer: true })
  const calls = []
  driver.steer = async (req) => {
    calls.push(req)
    return { delivery: 'restarted', receipt: replacement }
  }
  const n = await start(t, driver)
  t.after(() => finish.resolve())
  const row = submit(n, 'work')
  const input = request('add this', { taskId: row.id, contextId: row.contextId })
  const send = (params = input) =>
    n.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', {
      ...params,
      configuration: { returnImmediately: true },
    })
  await assert.rejects(send(), (e) => e.code === -32004 && /retry/.test(e.message))
  const job = await dispatch.promise
  await assert.rejects(send(), (e) => e.code === -32004 && /acknowledged/.test(e.message))
  acknowledged.resolve()
  await until(() => byTask(n, row.id)?.receipt)
  const [first, retry] = await Promise.all([send(), send()])
  assert.deepEqual(first, retry)
  assert.equal(first.task.history.length, 2)
  assert.equal(first.task.history[1].metadata.mesh.steer, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].requestKey, `steer:${job.executionId}:${input.message.messageId}`)
  assert.equal(n.store.all('attempts').length, 1)
  assert.equal(bindingOf(n, row.id).activeExecutionId, job.executionId)
  assert.deepEqual(byTask(n, row.id).receipt, replacement)
  assert.deepEqual(
    n.ctx.meshEngine
      .transcriptForward(row.id, 0)
      .events.filter(({ event }) => event.type === 'user/message')
      .map(({ event }) => [event.turn, event.display.text]),
    [
      [job.epoch, 'work'],
      [job.epoch, 'add this'],
    ],
  )
  await assert.rejects(send({ ...input, message: { ...input.message, parts: [{ text: 'different' }] } }), /messageId reused/)
  finish.resolve()
  await waitState(n, row.id, S.COMPLETED)
  await assert.rejects(send(request('late', { taskId: row.id })), (e) => e.code === -32004 && /same conversation/.test(e.message))
  assert.equal((await send()).task.status.state, S.COMPLETED)
})

test('a running delegation survives an unsupported steer on a non-steerable driver', async (t) => {
  const active = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const driver = new FixtureDriver(async (job) => {
    active.resolve()
    await Promise.race([finish.promise, forAbort(job.signal)])
    return { state: 'completed', text: 'original reply' }
  })
  const n = await start(t, driver)
  t.after(() => finish.resolve())
  const sent = await n.host.command(operator, 'task.send', { to: `${n.config.alias}/one`, text: 'original message', waitMs: 0 })
  await active.promise
  const initial = n.store.all('delegations')[0]
  assert.equal(initial.phase, 'watching')
  await assert.rejects(
    n.host.command(operator, 'task.input', { ref: sent.taskRef, text: 'add this', waitMs: 0 }),
    (e) => e.code === -32004 && e.reason === 'UNSUPPORTED',
  )
  const current = n.store.get('delegations', initial.id)
  assert.equal(current.phase, 'watching')
  assert.equal(current.messageId, initial.messageId)
  assert.equal(current.error, undefined)
  finish.resolve()
  assert.equal((await n.host.command(operator, 'task.wait', { ref: sent.taskRef, timeoutMs: 5000 })).disposition, 'completed')
})
