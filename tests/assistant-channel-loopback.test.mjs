// provenance: synthetic — 回环渠道、脚本大脑与假宿主驱动；渠道只以插件形式挂进真实插件树。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { cardCode } from '../packages/assistant/assistant/lib/approval.js'
import { approval, LOOP_KEY, loopbackHost, OWNER } from './helpers/loopback-host.mjs'
import { FixtureDriver, operator, until } from './helpers.mjs'

/** 默认的执行方：交代里写了「需审批」就先申请一次审批。 */
async function publish(job, decisions) {
  if (!job.text.includes('需审批')) return { state: 'completed', text: '检查完毕' }
  const { decision } = await job.requestApproval(approval)
  decisions.push(decision)
  return { state: 'completed', text: `发布结果 ${decision}` }
}

function world(t, run = publish) {
  const decisions = []
  const w = loopbackHost(t, { executor: 'test/one', driver: new FixtureDriver((job) => run(job, decisions)) })
  const turns = () => w.store().get('assistant-conversations', 'main')?.turns ?? []
  return { ...w, decisions, turns, approvals: () => w.store().all('approvals') }
}

const PHOTO = fileURLToPath(new URL('./fixtures/channels/photo.jpg', import.meta.url))

test('回环渠道只挂一个插件即可接入：收发、派单、回流、审批、重启去重与停用', async (t) => {
  const w = world(t)
  const { server, script, prompts } = w
  await w.start()
  assert.equal(server.listeners.size, 1)

  w.deliver('stranger', '冒充', 'someone-else')
  script.push({ when: '你好', reply: '你好，我在' })
  assert.equal(await w.say('m1', '你好'), '你好，我在')
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].tools.includes('loopback_send_file'))
  assert.ok(!prompts[0].tools.includes('wechat_send_file'))
  await until(() => server.sent.some((e) => e.type === 'typing' && !e.on))
  assert.deepEqual(
    server.sent.filter((e) => e.type === 'typing').map((e) => e.on),
    [true, false],
  )
  assert.equal(server.sent.find((e) => e.type === 'text').ref, OWNER)

  // 派单、发文件和任务回流。
  script.push({
    when: '去查一下',
    calls: [
      ['work_create', { title: '例行检查', brief: '看一下' }],
      ['loopback_send_file', { path: PHOTO }],
    ],
    reply: '已派出',
  })
  assert.equal(await w.say('m2', '去查一下'), '已派出')
  assert.deepEqual(
    w.works().map((v) => v.channel),
    [{ kind: 'loopback', ref: OWNER, messageId: 'm2' }],
  )
  assert.deepEqual(
    server.sent.filter((e) => e.type === 'file'),
    [{ type: 'file', ref: OWNER, path: PHOTO }],
  )
  assert.deepEqual(
    w
      .turns()
      .find((turn) => turn.sent)
      ?.sent.map(({ kind, name }) => [kind, name]),
    [['image', 'photo.jpg']],
  )
  const backflow = await w.pump(() => w.turns().find((turn) => turn.origin === 'backflow'))
  assert.match(backflow.input, /例行检查：检查完毕/)
  assert.equal(w.works()[0].state, 'done')
  // 回流走通知投递出口，不回原渠道。
  assert.equal(server.sent.filter((e) => e.type === 'text').length, 2)

  // 审批短句：按推送卡直接作答，不进模型也不另发回复。
  let from = server.sent.length
  script.push({ when: '发布一版', calls: [['work_create', { title: '发布', brief: '需审批' }]], reply: '已派发布' })
  await w.say('m3', '发布一版')
  await w.pushedCard(from)
  w.deliver('m4', '同意')
  await w.pump(() => w.decisions.length === 1)
  assert.ok(prompts.every((p) => !p.text.endsWith('同意')))
  await w.pump(() => w.works().every((v) => v.state === 'done'))

  // 长句由模型答复待决策卡。
  from = server.sent.length
  script.push({ when: '再来一版', calls: [['work_create', { title: '二次发布', brief: '需审批' }]], reply: '已派二次发布' })
  await w.say('m5', '再来一版')
  await w.pushedCard(from)
  const said = '这次发布我看过改动了，同意让它往下走'
  const [card] = w.cards()
  script.push({ when: said, calls: [['decision_answer', { code: cardCode(card), choices: ['同意'], quote: said }]], reply: '已替你同意' })
  const count6 = prompts.length
  assert.equal(await w.say('m6', said), '已提交答复：二次发布')
  assert.ok(prompts.slice(count6).some((p) => p.text.endsWith(said)))
  await w.pump(() => w.decisions.length === 2)
  assert.deepEqual(w.decisions, ['approve', 'approve'])
  assert.deepEqual(w.cards(), [])
  await w.done()

  // 没配通知投递出口时回流只留一条错误日志，渠道收发没有别的错误。
  assert.deepEqual(
    [
      ...new Set(
        w
          .store()
          .all('assistant-logs')
          .filter((d) => d.level === 'error')
          .map((d) => `${d.source}：${d.text}`),
      ),
    ],
    ['通知：notify is not enabled'],
  )

  // 守护重启：旧消息编号已持久化，不重复执行。
  await w.start()
  assert.equal(server.listeners.size, 1)
  const userTurns = () =>
    w
      .turns()
      .filter((turn) => turn.origin === 'user')
      .map((turn) => turn.input)
  const before = userTurns()
  w.deliver('m1', '你好')
  script.push({ when: '重启以后', reply: '收到' })
  assert.equal(await w.say('m7', '重启以后'), '收到')
  assert.deepEqual(userTurns(), [...before, '重启以后'])
  assert.equal(server.sent.filter((e) => e.replyTo === 'm1' && e.type === 'text').length, 1)

  // 停用：不建实例，不收消息。
  const count = prompts.length
  await w.start({ enabled: false })
  assert.equal(server.listeners.size, 0)
  assert.ok(!w.host().secrets.list().includes(LOOP_KEY))
  w.deliver('m8', '还在吗')
  const view = await w.command('assistant.view', { panel: 'settings' })
  assert.deepEqual(view.channels, [{ kind: 'loopback', name: '回环', enabled: false, state: 'stopped' }])
  await w.stop()
  assert.equal(prompts.length, count)
  assert.equal(server.listeners.size, 0)
})

test('助理派到本机的任务出审批卡：拒绝提交一次，过期和取消后不能再提交', async (t) => {
  const w = world(t)
  await w.start()

  await w.dispatched('m1', '拒绝件')
  assert.equal(w.store().all('delegations')[0].source.assurance, 'local-assistant')
  assert.equal(w.approvals()[0].source.agentId, null)
  w.deliver('m2', '拒绝')
  await w.pump(() => w.decisions.length === 1)
  assert.deepEqual(w.decisions, ['decline'])
  assert.equal(w.approvals()[0].status, 'decided')
  await w.done()

  // 过期：直接触发 5 分钟定时器的回调，账本还没巡检时本人的“同意”不能提交，任务也不能被记成失败。
  const expired = await w.dispatched('m3', '过期件')
  for (const p of [...w.host().ctx.meshEngine.approvals.pending.values()]) p.finish('expired')
  assert.match(await w.say('m4', '同意'), /过期或已关闭.*没有提交/)
  const stored = w.store().get('assistant-actions', expired.id)
  assert.equal(stored.answeredBy, undefined)
  assert.match(stored.failure, /过期或已关闭/)
  await w.done()
  assert.deepEqual(w.decisions, ['decline', 'decline'])

  // 取消：执行被停掉后卡片退役。
  const canceled = await w.dispatched('m5', '取消件')
  const work = w.works().find((v) => v.id === canceled.workId)
  await w.command('assistant.work.stop', { workId: work.id })
  await w.pump(() => w.cards().length === 0)
  assert.equal(w.approvals().find((v) => v.id === canceled.approvalId).status, 'canceled')
  await assert.rejects(w.command('assistant.answer', { actionId: canceled.id, answers: { approval: { approve: true } } }), /已答或不存在/)
})

test('守护重启后旧审批卡退役，迟到的同意不提交', async (t) => {
  const w = world(t)
  await w.start()
  const card = await w.dispatched('m1', '重启件')
  await w.start()
  await w.pump(() => w.store().get('assistant-actions', card.id).answeredAt != null)
  assert.equal(w.approvals().find((v) => v.id === card.approvalId).status === 'pending', false)
  w.script.push({ when: '同意', reply: '现在没有待审批的事' })
  assert.match(await w.say('m2', '同意'), /过期或已关闭.*没有提交/)
  assert.deepEqual(
    w.decisions.filter((d) => d === 'approve'),
    [],
  )
})

test('伪造来源、operator CLI、定时与对端任务仍判未委派', async (t) => {
  const w = world(t)
  const host = await w.start()
  const forged = { assurance: 'local-assistant', agentId: null, nodeId: 'node-test' }
  // 命令参数里的同名字段直接被拒。
  await assert.rejects(host.command(operator, 'task.send', { to: 'test/one', text: '需审批', source: forged }), /Unknown argument/)
  // operator 作用域和自报 assistant 身份的作用域都得不到标记。
  for (const [i, scope] of [
    operator,
    { id: 'assistant', deliveryMode: 'manual-inbox' },
    { ...operator, assurance: 'local-assistant', source: forged },
  ].entries())
    await host.command(scope, 'task.send', { to: 'test/one', text: `需审批 ${i}`, waitMs: 0 })
  const message = (extra) => ({ messageId: `wire-${Math.random()}`, role: 'ROLE_USER', parts: [{ text: '需审批' }], ...extra })
  await assert.rejects(host.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', { message: message({ metadata: { mesh: { source: forged } } }) }), /source/i)
  await host.ctx.meshAgentApi.rpc('one', 'peer', 'SendMessage', {
    message: message({ metadata: { source: forged, assurance: 'local-assistant' } }),
    configuration: { returnImmediately: true },
  })
  await w.pump(() => w.decisions.length === 4)
  assert.deepEqual(w.decisions, ['decline', 'decline', 'decline', 'decline'])
  assert.deepEqual([...new Set(w.approvals().map((v) => v.status))], ['not-delegated'])
  assert.ok(host.store.all('delegations').every((d) => d.source.assurance === undefined))
  assert.equal(w.cards().length, 0)
})

test('补充输入沿用原来源：助理派出的续派后可审批，来源不明的不交给助理审批且不报来源冲突', async (t) => {
  for (const [unknown, expected] of [
    [false, 'approve'],
    [true, 'decline'],
  ]) {
    await t.test(unknown ? '来源不明' : '助理派出', async (sub) => {
      let turn = 0
      const w = world(sub, async (job, decisions) => {
        if (++turn === 1) return { state: 'input-required', text: '发哪个版本？' }
        const { decision } = await job.requestApproval(approval)
        decisions.push(decision)
        return { state: 'completed', text: `结果 ${decision}` }
      })
      const host = await w.start()
      w.script.push({ when: '发一版', calls: [['work_create', { title: '发版', brief: '需审批' }]], reply: '已派' })
      await w.say('m1', '发一版')
      await w.pump(() => w.cards().length === 1)
      const [question] = w.cards()
      await w.pump(() => w.server.sent.some((e) => e.text?.includes('发哪个版本')))
      if (unknown) {
        // 委派、任务和会话绑定里都没有助理标记。
        const [record] = host.store.all('delegations')
        delete record.source.assurance
        host.store.put('delegations', record.id, record)
        const row = host.store.task(record.remoteTaskId)
        row.value.metadata.mesh.source.assurance = 'unknown'
        host.store.saveTask(row.value)
        const binding = host.store.get('bindings', row.binding)
        binding.source.assurance = 'unknown'
        host.store.put('bindings', row.binding, binding)
      }
      const from = w.server.sent.length
      await w.say('m2', `答复 ${cardCode(question)} 二点零`)
      if (!unknown) {
        await w.pushedCard(from)
        w.deliver('m3', '同意')
      }
      await w.pump(() => w.decisions.length === 1)
      assert.deepEqual(w.decisions, [expected])
      assert.equal(w.approvals()[0].status, unknown ? 'not-delegated' : 'decided')
      assert.equal(host.store.all('delegations').length, 1)
      await w.done()
    })
  }
})
