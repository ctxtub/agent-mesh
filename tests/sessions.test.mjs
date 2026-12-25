import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { node } from './helpers.mjs'

const cli = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
function invoke(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '',
      err = ''
    p.stdout.on('data', (b) => (out += b))
    p.stderr.on('data', (b) => (err += b))
    p.once('error', reject)
    p.once('close', (code) => resolve({ code, out, err }))
  })
}

test('mesh run preserves the explicit conversation: new Task, same context', async (t) => {
  const n = await node(t)
  const flags = ['--socket', n.socket, '--admin-file', join(n.config.stateDir, 'operator.json'), '--json']
  const first = await invoke(['run', '--agent', 'one', '--text', 'first', '--conversation', 'review-thread', '--wait', '1s', ...flags])
  const second = await invoke(['run', '--agent', 'one', '--text', 'follow-up', '--conversation', 'review-thread', '--wait', '1s', ...flags])
  assert.equal(first.code, 0, first.err)
  assert.equal(second.code, 0, second.err)
  const a = JSON.parse(first.out),
    b = JSON.parse(second.out)
  assert.equal(a.conversation, 'review-thread')
  assert.equal(b.conversation, 'review-thread')
  assert.equal(a.task.contextId, b.task.contextId)
  assert.notEqual(a.task.id, b.task.id)
})
