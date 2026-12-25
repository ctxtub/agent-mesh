// provenance: synthetic — CLI continuation, durable journal, context identity and child-result IPC contracts.
// Each process performs one turn; disk state makes accidental new-session routing observable.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { connect } from '@agent-mesh/infra/ipc'

const [kind, journal, ...args] = process.argv.slice(2)
const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n')
const key = '--conversation'
process.on('SIGTERM', () => {
  writeFileSync(journal + '.terminated', 'forced shutdown')
  process.exit(143)
})
async function run(text) {
  const prior = existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
  const session = prior[0]?.session ?? `fixture-${kind}-same-session`
  const supplied = args.includes(key) ? args[args.indexOf(key) + 1] : null
  if (prior.length && supplied !== session) throw new Error('Continuation lost the exact session identity')
  if (args.includes('--continue') || args.includes('latest')) throw new Error('Do not guess the most recent session')
  emit({ event: 'init', conversation_id: session })
  let response, delegation
  if (!prior.length) {
    const hostFile = process.env.AGENT_MESH_HOST_FILE
    const credentials = JSON.parse(readFileSync(hostFile, 'utf8'))
    const peer = await connect(credentials.socket, { role: 'host', id: credentials.connectorId, token: credentials.token })
    const executionId = process.env.AGENT_MESH_EXECUTION_ID
    const rawEpoch = process.env.AGENT_MESH_EXECUTION_EPOCH
    const epoch = rawEpoch !== undefined && rawEpoch !== '' ? Number(rawEpoch) : undefined
    try {
      delegation = await peer.request('host.command', {
        agentId: credentials.agentId ?? 'alpha',
        ...(executionId ? { executionId, epoch } : {}),
        method: 'task.send',
        args: { to: 'test/child', text: 'normal delegated review', waitMs: 0 },
      })
    } finally {
      peer.close()
    }
    response = 'Waiting for the delegated review'
  } else {
    if (!text.includes('verified-child-result')) throw new Error('Child result not returned to parent')
    response = JSON.stringify({ session, remembered: prior[0].memo, continued: true })
  }
  appendFileSync(journal, JSON.stringify({ session, supplied, pid: process.pid, memo: 'remember-original-request', args, text, delegation }) + '\n')
  {
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: session, response } })
    setInterval(() => {}, 1000)
  }
}
{
  const input = createInterface({ input: process.stdin })
  input.once('line', (line) => {
    void run(JSON.parse(line).message.content).catch((e) => {
      console.error(e.message)
      process.exit(1)
    })
  })
  input.once('close', () => process.exit(0))
}
