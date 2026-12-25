// provenance: synthetic — 回环渠道、脚本大脑与假宿主驱动；主节点经 HTTP 连到另一台真实 MeshNode，执行与审批在那里发生。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test from 'node:test'
import { resolveSource } from '@agent-mesh/contracts/source'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { cardCode } from '../packages/assistant/assistant/lib/approval.js'
import { approval, loopbackHost } from './helpers/loopback-host.mjs'
import { FixtureDriver, link, node, operator, request, rpc, TOKEN, until } from './helpers.mjs'

const askApproval = (held) => async (job, decisions) => {
  const { decision } = await job.requestApproval(approval)
  decisions.push(decision)
  await held?.promise
  return { state: 'completed', text: `发布结果 ${decision}` }
}

/** 助理在主节点，执行方 remote/one 是另一台节点上的假宿主。 */
async function world(t, run = askApproval()) {
  const decisions = []
  const drivers = new Map([['one', new FixtureDriver((job) => run(job, decisions))]])
  let remote = await node(null, { config: { nodeId: 'remote-node', alias: 'remote' }, drivers })
  const { input, instanceRoot, plugins, directory } = remote.test
  const w = loopbackHost(t, { identity: { nodeId: 'main-node', alias: 'main' }, executor: 'remote/one', driver: new FixtureDriver() })
  // 先停主节点，再停执行节点。
  t.after(async () => {
    await remote.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const mesh = await w.start()
  link(mesh, 'remote', remote)
  const restartRemote = async () => {
    const port = Number(new URL(remote.http.url).port)
    await remote.close()
    remote = await new MeshNode({ ...input, listen: { host: '127.0.0.1', port } }, { instanceRoot, drivers, env: { TEST_TOKEN: TOKEN }, plugins }).start()
    link(mesh, 'remote', remote)
  }
  const delegations = () => mesh.store.all('delegations').sort((a, b) => a.created - b.created)
  return { ...w, mesh, remote: () => remote, decisions, delegations, restartRemote }
}

const approvals = (w) =>
  w
    .remote()
    .store.all('approvals')
    .sort((a, b) => a.created - b.created)
const CLOSED = /审批已过期或已关闭，本次没有提交/

test('派到其他节点的任务出审批卡：同意与拒绝各提交一次，重复与冲突答复不算没有提交', async (t) => {
  const w = await world(t)
  for (const [i, [said, decision]] of [
    ['同意', 'approve'],
    ['拒绝', 'decline'],
  ].entries()) {
    const card = await w.dispatched(`m${i}a`, `${said}件`)
    const record = approvals(w)[i]
    assert.equal(record.status, 'pending')
    assert.equal(record.source.assurance, 'node-assistant')
    assert.equal(record.source.agentId, null)
    assert.equal(record.source.principal, 'main-node')
    assert.equal(w.delegations()[i].source.assurance, 'local-assistant')
    w.deliver(`m${i}b`, said)
    await w.done()
    assert.equal(approvals(w)[i].decision, decision)
    assert.equal(w.mesh.store.get('assistant-actions', card.id).failure, undefined)
  }
  assert.deepEqual(w.decisions, ['approve', 'decline'])

  const ref = `delegation:${w.delegations()[0].id}`
  const respond = (decision) => w.mesh.command(operator, 'approval.respond', { ref, approvalId: approvals(w)[0].id, decision })
  assert.equal((await respond('approve')).status, 'decided')
  await assert.rejects(respond('decline'), (e) => e.reason !== 'APPROVAL_CLOSED' && /conflicts/.test(e.message))
})

test('远端审批过期后本人迟到的同意：回没有提交，任务不记失败', async (t) => {
  const held = Promise.withResolvers()
  t.after(() => held.resolve())
  const w = await world(t, askApproval(held))
  const card = await w.dispatched('m1', '过期件')
  for (const p of [...w.remote().ctx.meshEngine.approvals.pending.values()]) p.finish('expired')
  assert.match(await w.say('m2', '同意'), CLOSED)
  const stored = w.mesh.store.get('assistant-actions', card.id)
  assert.match(stored.failure, CLOSED)
  assert.equal(stored.answeredBy, undefined)
  assert.equal(stored.answers, undefined)
  const [work] = w.works()
  assert.equal(work.state, 'running')
  assert.equal(work.answer, undefined)
  held.resolve()
  await w.done()
  assert.deepEqual(w.decisions, ['decline'])
})

test('执行节点重启后迟到的同意不提交', async (t) => {
  const w = await world(t)
  const card = await w.dispatched('m1', '重启件')
  await w.restartRemote()
  assert.match(await w.say('m2', '同意'), CLOSED)
  assert.match(w.mesh.store.get('assistant-actions', card.id).failure, CLOSED)
  assert.notEqual(approvals(w)[0].status, 'decided')
  assert.equal(w.decisions.includes('approve'), false)
})

test('答复结果不明时不能回没有提交，也不自动重试', async (t) => {
  const w = await world(t)
  const card = await w.dispatched('m1', '断网件')
  await w.remote().close()
  const reply = await w.say('m2', '同意')
  assert.doesNotMatch(reply, CLOSED)
  assert.match(reply, /执行方未确认接受/)
  const stored = w.mesh.store.get('assistant-actions', card.id)
  assert.equal(stored.failure, '答复执行失败，未自动重试')
  assert.equal(stored.answeredBy, 'user')
  assert.equal(w.works()[0].state, 'failed')
})

test('助理标记只认节点凭据背书；非助理作用域不带标记', async (t) => {
  const w = await world(t)
  const remote = w.remote()
  const mark = { nodeId: 'main-node', assistant: true }
  const send = (source) => rpc(remote, 'one', 'SendMessage', request('需审批', { metadata: { mesh: { source } } }))
  for (const forged of [
    { ...mark, nodeId: 'other-node' },
    { ...mark, assistant: false },
    { ...mark, assistant: 'true' },
    { ...mark, agentId: 'worker' },
    { ...mark, agentId: null },
    { ...mark, assurance: 'node-assistant' },
    { nodeId: 'main-node', assurance: 'local-assistant' },
    { nodeId: 'main-node' },
  ])
    assert.ok((await send(forged)).data.error, JSON.stringify(forged))
  assert.throws(() => resolveSource({ agents: {}, peers: {} }, 'main-node', mark), /not attested/)
  assert.equal(remote.store.tasks().length, 0)

  // operator 作用域与自报 assistant 身份的作用域都不发标记。
  for (const [i, scope] of [operator, { id: 'assistant', deliveryMode: 'manual-inbox' }].entries())
    await w.mesh.command(scope, 'task.send', { to: 'remote/one', text: `需审批 ${i}`, waitMs: 0 })
  await until(() => w.decisions.length === 2)
  assert.deepEqual(w.decisions, ['decline', 'decline'])
  assert.deepEqual(
    approvals(w).map((v) => [v.status, v.source.assurance]),
    [
      ['not-delegated', 'unknown'],
      ['not-delegated', 'unknown'],
    ],
  )
})

test('旧会话续派不报来源冲突：补充输入按记录沿用，同一会话的新任务可审批', async (t) => {
  let turn = 0
  const w = await world(t, async (job, decisions) => {
    if (++turn === 1) return { state: 'input-required', text: '发哪个版本？' }
    return askApproval()(job, decisions)
  })
  w.script.push({ when: '发一版', calls: [['work_create', { title: '发版', brief: '需审批' }]], reply: '已派' })
  await w.say('m1', '发一版')
  await w.pump(() => w.cards().length === 1)
  const [question] = w.cards()
  await w.pump(() => w.server.sent.some((e) => e.text?.includes('发哪个版本')))

  // 把两端改成升级前的样子：委派、任务和会话绑定里都没有助理身份。
  const [record] = w.delegations()
  delete record.source.assurance
  w.mesh.store.put('delegations', record.id, record)
  const { store } = w.remote()
  const row = store.task(record.remoteTaskId)
  row.value.metadata.mesh.source.assurance = 'unknown'
  store.saveTask(row.value)
  const binding = store.get('bindings', row.binding)
  binding.source.assurance = 'unknown'
  store.put('bindings', row.binding, binding)

  await w.say('m2', `答复 ${cardCode(question)} 二点零`)
  await until(() => w.decisions.length === 1)
  assert.deepEqual(w.decisions, ['decline'])
  assert.equal(approvals(w)[0].status, 'not-delegated')
  await w.done()

  const [work] = w.works()
  const from = w.server.sent.length
  w.script.push({ when: '接着再发', calls: [['work_message', { id: work.id, text: '需审批' }]], reply: '已续派' })
  await w.say('m3', '接着再发')
  await w.pushedCard(from)
  assert.equal(w.delegations().length, 2)
  assert.equal(w.delegations()[1].conversation, record.conversation)
  assert.equal(approvals(w)[1].source.assurance, 'node-assistant')
  w.deliver('m4', '同意')
  await until(() => w.decisions.length === 2)
  assert.equal(w.decisions[1], 'approve')
  await w.done()
})
