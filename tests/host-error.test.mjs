import assert from 'node:assert/strict'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { compactEnvelope } from '../packages/collab/delegation/lib/envelope.js'
import { assembleFailureMessage, FAILURE_MESSAGE_MAX_BYTES, FAILURE_TRUNCATION_POINTER } from '../packages/collab/tasks/lib/failure-assembly.js'
import { node, request, rpc, until } from './helpers.mjs'

test('assembleFailureMessage: with hostError and no text', () => {
  const { message, hostError } = assembleFailureMessage({ agent: 'cloud/alpha', hostError: '503: unavailable' })
  assert.equal(message, 'cloud/alpha failed: 503: unavailable')
  assert.equal(hostError, '503: unavailable')
})

test('assembleFailureMessage: without hostError, with text and runtimeSessionId', () => {
  const { message, hostError } = assembleFailureMessage({
    agent: 'mac/beta',
    runtimeSessionId: 'sess-abc',
    text: 'partial analysis here',
  })
  assert.equal(message, 'mac/beta failed: the host returned no error detail\nHost session: sess-abc\n\nOutput before failure:\npartial analysis here')
  assert.equal(hostError, undefined)
})

test('assembleFailureMessage: hostError containing secret is redacted via safe function', () => {
  const safe = (v) => String(v).replace('sk-testsecret12345678', '[REDACTED]')
  const { message, hostError } = assembleFailureMessage({ agent: 'cloud/alpha', hostError: 'failed using token sk-testsecret12345678', safe })
  assert.equal(hostError, 'failed using token [REDACTED]')
  assert.equal(message, 'cloud/alpha failed: failed using token [REDACTED]')
})

test('assembleFailureMessage: failure text exceeding 8192 bytes is truncated with pointer', () => {
  const hugeText = 'x'.repeat(10000)
  const { message, hostError } = assembleFailureMessage({
    agent: 'cloud/alpha',
    hostError: 'some error',
    text: hugeText,
  })
  assert.equal(hostError, 'some error')
  assert.ok(Buffer.byteLength(message, 'utf8') <= FAILURE_MESSAGE_MAX_BYTES)
  assert.ok(message.endsWith(FAILURE_TRUNCATION_POINTER))
  assert.ok(message.startsWith('cloud/alpha failed: some error\n\nOutput before failure:'))
})

test('Kernel end-to-end failure assembly through real engine', async (t) => {
  const failingDriver = {
    online: true,
    describe: () => ({
      kind: 'fake',
      apiVersion: 'mesh.driver/2',
      inputModes: ['text/plain'],
      outputModes: ['text/plain'],
      resume: true,
      input: true,
      cancel: true,
      models: false,
      modelSelection: false,
    }),
    health: () => ({ online: true, status: 'ready' }),
    close: async () => {},
    async run(job) {
      job.checkpoint({ runtimeSessionId: 'session-xyz' })
      return {
        state: 'failed',
        text: 'pre-crash output',
        hostError: '503: No capacity available on server',
        reason: 'HOST_ERROR',
        hostFinal: true,
      }
    },
  }

  const agents = {
    one: {
      plugin: 'fake',
      cwd: process.cwd(),
    },
  }
  const drivers = new Map([['one', failingDriver]])
  const n = await node(t, { agents, drivers })

  const task = (await rpc(n, 'one', 'SendMessage', request('run test'))).data.result.task
  assert.equal(task.status.state, 'TASK_STATE_FAILED')
  await until(() => n.store.task(task.id).state === 'TASK_STATE_FAILED')

  const loadedTask = n.store.task(task.id).value
  const statusMsg = loadedTask.status.message.parts[0].text
  assert.equal(statusMsg, 'one failed: 503: No capacity available on server\nHost session: session-xyz\n\nOutput before failure:\npre-crash output')
  assert.equal(loadedTask.metadata.failureCode, 'HOST_ERROR')
  assert.equal(loadedTask.metadata.hostError, '503: No capacity available on server')
})

// 委派压缩保留 failureCode 与 hostError
test('compactEnvelope retains failureCode and hostError', () => {
  const origEnv = {
    task: {
      id: 't-1',
      contextId: 'ctx-1',
      status: {
        state: S.FAILED,
        message: { parts: [{ text: 'failingAgent failed: 503: unavailable' }] },
      },
      metadata: {
        failureCode: 'HOST_ERROR',
        hostError: '503: unavailable',
        approval: { granted: true },
        unrelated: 'secret',
      },
    },
  }

  const compact = compactEnvelope(origEnv)
  assert.deepEqual(compact.task.metadata, {
    failureCode: 'HOST_ERROR',
    approval: { granted: true },
    hostError: '503: unavailable',
  })
})
