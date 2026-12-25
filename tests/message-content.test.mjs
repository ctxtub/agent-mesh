import assert from 'node:assert/strict'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { FixtureDriver, link, node, operator, request, rpc, TOKEN, taskCommand, until } from './helpers.mjs'

// Synthetic values only: exercise both registered credentials and token-shaped prose.
const content = `原文 /command\n${TOKEN}\nsk-example12345678901234567890\nBearer example12345678901234567890`

test('cross-node send, clarification, continuation, history, artifacts and inbox retain business text', async (t) => {
  let turns = 0,
    release
  const seen = [],
    gate = new Promise((resolve) => {
      release = resolve
    })
  t.after(() => release())
  const target = await node(t, {
    config: { nodeId: 'target-node' },
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (job) => {
          seen.push(job.text)
          job.progress(content)
          if (++turns === 1) {
            await job.call('task.request_input', { question: content })
            return { state: 'completed', text: 'waiting' }
          }
          await gate
          return { state: 'completed', text: content }
        }),
      ],
    ]),
  })
  const sender = await node(t, { config: { nodeId: 'sender-node' } })
  link(sender, 'target', target)
  const first = await taskCommand(sender, operator, 'task.send', { to: 'target/one', text: content })
  assert.equal(first.disposition, 'input-required')
  assert.equal(first.task.history[0].parts[0].text, content)
  assert.equal(first.task.status.message.parts[0].text, content)
  await sender.host.command(operator, 'task.input', { ref: first.taskRef, text: content, waitMs: 0 })
  release()
  await until(() => sender.store.all('inbox').some((i) => i.taskState === S.COMPLETED))
  const result = await sender.host.command(operator, 'task.get', { ref: first.taskRef })
  assert.equal(result.disposition, 'completed')
  assert.deepEqual(seen, [content, content])
  assert.equal(result.task.artifacts[0].parts[0].text, content)
  assert.equal(result.task.history.at(-1).parts[0].text, content)
  assert.equal(result.task.history.filter((m) => m.role === 'ROLE_USER')[1].parts[0].text, content)
  await until(() => sender.store.all('inbox').some((i) => i.taskState === S.COMPLETED))
  assert.equal(sender.store.all('inbox').find((i) => i.taskState === S.COMPLETED).text, content)
  assert.ok(target.store.events(result.task.id).some((e) => e.event.statusUpdate?.status.message?.parts[0].text === content))
})

test('runtime clarification text stays intact while thrown diagnostics remain redacted', async (t) => {
  const n = await node(t, {
    drivers: new Map([
      ['one', new FixtureDriver(async () => ({ state: 'input-required', text: content }))],
      [
        'two',
        new FixtureDriver(async () => {
          throw new Error(content)
        }),
      ],
    ]),
  })
  const paused = (await rpc(n, 'one', 'SendMessage', request(content))).data.result.task
  assert.equal(paused.status.message.parts[0].text, content)
  const failed = (await rpc(n, 'two', 'SendMessage', request('fail'))).data.result.task
  assert.equal(failed.status.state, S.FAILED)
  const error = n.store.all('diagnostics').find((d) => d.taskId === failed.id).error
  assert.ok(!error.includes(TOKEN))
  assert.ok(!error.includes('sk-example'))
  assert.match(error, /REDACTED/)
})
