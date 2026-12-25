// provenance: synthetic — 假渠道、假模型与假宿主；个人对话里的决策卡：送到哪里、什么算插话、什么时候短答有效。
import assert from 'node:assert/strict'
import test from 'node:test'
import { CHANNELS, harness } from './helpers/approval-harness.mjs'
import { assistantHost, DIRECT_CHANNELS, FS } from './helpers/assistant-host.mjs'
import { cardHarness } from './helpers/decision-cards.mjs'
import { createScriptedBrain } from './helpers/scripted-brain.mjs'
import { operator, until } from './helpers.mjs'

const direct = { direct: true }
const DIRECT = CHANNELS.feishu
const GROUP = { kind: 'feishu', ref: 'fs-group' }
/** 定时检查时宿主仍报告派发时的状态。 */
function receipts(h) {
  const { send } = h.p
  const known = new Map()
  h.p.send = async (...args) => {
    const receipt = await send(...args)
    known.set(receipt.delegationRef, receipt)
    return receipt
  }
  h.p.get = async (ref) => known.get(ref)
  return h
}
/** 渠道确定这条消息没有发出去。 */
const rejected = () => Object.assign(Error('飞书拒绝'), { notSent: true })
const channelOf = (h, i = 0) => h.cards()[i].channel

test('后台产生的审批卡一律进个人对话，与最近在哪里说话无关', async (t) => {
  for (const entry of ['web', 'wechat', 'feishu', 'group'])
    await t.test(entry, async (sub) => {
      const h = harness(sub, direct)
      if (entry === 'group') {
        h.a.fromChannel({ text: '你好', channel: GROUP })
        await h.a.idle()
      } else await h.say(entry, '你好')
      await h.dispatch()
      assert.deepEqual(channelOf(h), DIRECT)
      assert.equal(h.sent.at(-1).kind, 'feishu')
      assert.match(h.sent.at(-1).text, /批准发布？/)
      assert.equal(h.a.history().turns.filter((v) => v.kind === 'decision').length, 0)
      await h.say('feishu', '同意')
      assert.equal(h.submissions(), 'A0')
    })
})

test('用户轮次直接产生的卡留在那次对话，之后才到的卡进个人对话', async (t) => {
  await t.test('网页', async (sub) => {
    const h = harness(sub, direct)
    await h.ask('web')
    assert.equal(channelOf(h), undefined)
    assert.deepEqual(h.sent, [])
    assert.equal(h.a.history().turns.filter((v) => v.kind === 'decision').length, 1)
    await h.dispatch()
    assert.deepEqual(channelOf(h, 1), DIRECT)
  })
  await t.test('微信', async (sub) => {
    const h = harness(sub, direct)
    await h.ask('wechat')
    assert.deepEqual(channelOf(h), CHANNELS.wechat)
    await h.say('wechat', '同意')
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('轮次里起的后台动作，等轮次结束后才出卡', async (sub) => {
    const h = harness(sub, direct)
    let late
    await h.a.inUserTurn(undefined, () => {
      late = new Promise((resolve) => setTimeout(resolve, 5)).then(() => h.a.ledger.dispatch('发布', '测试'))
    })
    await late
    await h.a.idle()
    assert.deepEqual(channelOf(h), DIRECT)
  })
})

test('个人对话里插进任何一条消息，之后的短答都不直接提交；只影响这一个会话', async (t) => {
  for (const [name, options, expected] of [
    ['发进个人对话', {}, '-'],
    ['结果不确定', { state: 'unknown' }, '-'],
    ['明确没发出去', { state: 'failed' }, 'A0'],
    ['发进群里', { to: GROUP }, 'A0'],
    ['发进微信', { to: CHANNELS.wechat }, 'A0'],
  ])
    for (const viewed of [false, true])
      await t.test(`${name} ${viewed ? '查看过' : '刚推送'}`, async (sub) => {
        const h = harness(sub, direct)
        await h.dispatch()
        if (viewed) await h.say('feishu', '查看待决策')
        await h.interject(options)
        await h.say('feishu', '同意')
        assert.equal(h.submissions(), expected)
      })
})

test('插话正在发送时的短答不提交；发卡途中有插话，这张卡从一开始就不收短答', async (t) => {
  await t.test('插话发送途中', async (sub) => {
    const h = harness(sub, direct)
    await h.dispatch()
    await h.interject({ state: 'failed', during: () => h.say('feishu', '同意') })
    assert.equal(h.submissions(), '-')
    await h.say('feishu', '好的')
    h.approvals.length = 0
  })
  await t.test('发卡途中', async (sub) => {
    const h = harness(sub, direct)
    h.hooks.send = async () => {
      h.hooks.send = null
      await h.interject()
    }
    await h.dispatch()
    await h.say('feishu', '同意')
    assert.equal(h.submissions(), '-')
  })
  await t.test('列出待决策途中', async (sub) => {
    const h = harness(sub, direct)
    await h.dispatch()
    h.hooks.send = async () => {
      h.hooks.send = null
      await h.interject()
    }
    await h.say('feishu', '查看待决策')
    await h.say('feishu', '同意')
    assert.equal(h.submissions(), '-')
  })
})

test('插话之后，模型也不能拿一句含糊的话去批；说清楚的照常能批，重新列出后短答恢复', async (t) => {
  for (const [text, expected] of [
    ['可以', '-'],
    ['[语音转写] 可以', '-'],
    ['同意发布甲', 'A0'],
    ['[语音转写] 同意发布甲', 'A0'],
  ])
    await t.test(text, async (sub) => {
      const h = harness(sub, direct)
      await h.dispatch()
      await h.interject()
      h.decide(text)
      await h.say('feishu', text)
      assert.equal(h.submissions(), expected)
    })
  await t.test('重新列出', async (sub) => {
    const h = harness(sub, direct)
    await h.dispatch()
    await h.interject()
    await h.say('feishu', '查看待决策')
    await h.say('feishu', '同意')
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('语音说同意不走短答，由模型提交', async (sub) => {
    const h = harness(sub, direct)
    await h.dispatch()
    await h.say('feishu', '[语音转写] 同意')
    assert.equal(h.submissions(), '-')
    h.decide('[语音转写] 同意。')
    await h.say('feishu', '[语音转写] 同意。')
    assert.equal(h.submissions(), 'A0')
  })
})

test('重启后插话的记录还在', async (t) => {
  const h = harness(t, direct)
  await h.dispatch()
  await h.interject()
  const next = h.restart()
  next.fromChannel({ text: '同意', channel: DIRECT })
  await next.idle()
  assert.equal(h.submissions(), '-')
})

test('没人理的建议不挡后面的审批；每张只推一次', async (t) => {
  const h = receipts(cardHarness(t, direct))
  await h.add('proposal')
  await h.add('single')
  await h.add('proposal')
  await h.add('approval')
  assert.equal(h.sent.length, 4)
  assert.match(h.sent.at(-1).text, /批准发布？/)
  await h.a.tick()
  h.advance(60_000)
  await h.a.tick()
  await h.a.idle()
  assert.equal(h.sent.length, 4)
  await h.say('feishu', '同意')
  assert.deepEqual(h.picked(), ['3:同意'])
  // 没答的审批不会被后来的卡顶掉。
  await h.add('approval')
  const before = h.sent.length
  await h.add('proposal')
  assert.equal(h.sent.length, before)
  await h.say('feishu', '拒绝')
  assert.deepEqual(h.picked(), ['3:同意', '4:拒绝'])
  assert.equal(h.sent.length, before + 1)
})

test('执行方发来的审批题和审批卡一样：优先推，没答完不推下一张', async (t) => {
  const h = receipts(cardHarness(t, direct))
  await h.add('ask')
  await h.add('ask')
  await h.add('approval')
  await h.add('proposal')
  assert.equal(h.sent.length, 1)
  await h.say('feishu', '同意')
  assert.deepEqual(h.picked(), ['0:同意'])
  assert.equal(h.sent.length, 2)
  await h.say('feishu', '拒绝')
  assert.deepEqual(h.picked(), ['0:同意', '1:拒绝'])
  await t.test('排在建议前面', async (sub) => {
    const g = receipts(cardHarness(sub, direct))
    g.hooks.send = async () => {
      throw rejected()
    }
    await g.add('proposal')
    await g.add('ask')
    g.hooks.send = null
    g.advance(60_000)
    await g.a.tick()
    await g.a.idle()
    assert.match(g.sent[0].text, /可以发布吗？/)
  })
  await t.test('推送后失效，迟到的同意明确回没有提交', async (sub) => {
    const g = receipts(cardHarness(sub, direct))
    await g.add('ask')
    const work = g.a.ledger.all()[0]
    g.a.ledger.retire(work)
    g.a.ledger.save(work)
    await g.a.idle()
    await g.say('feishu', '同意')
    assert.deepEqual(g.picked(), [])
    assert.match(g.sent.at(-1).text, /审批已过期或已关闭，本次没有提交/)
  })
})

test('列出来看到过、没答的审批，和推送过的一样：不推下一张，也不让短句答到别的审批上', async (t) => {
  const fail = async () => {
    throw rejected()
  }
  for (const kind of ['approval', 'ask']) {
    await t.test(`${kind}：甲推送失败，用户自己查看到，之后来了乙`, async (sub) => {
      const h = receipts(cardHarness(sub, direct))
      h.hooks.send = fail
      await h.add(kind)
      h.hooks.send = null
      await h.say('feishu', '查看待决策')
      const before = h.sent.length
      await h.add(kind)
      assert.equal(h.sent.length, before)
      await h.say('feishu', '同意')
      assert.deepEqual(h.picked(), ['0:同意'])
      // 甲答完，乙才推出来。
      assert.match(h.sent.at(-1).text, /整理乙/)
      await h.say('feishu', '拒绝')
      assert.deepEqual(h.picked(), ['0:同意', '1:拒绝'])
    })
    await t.test(`${kind}：甲乙一起列出，只答了甲，之后来了丙`, async (sub) => {
      const h = receipts(cardHarness(sub, direct))
      await h.add(kind)
      await h.add(kind)
      await h.say('feishu', '查看待决策')
      await h.say('feishu', `答复 ${h.code(0)} 同意`)
      const before = h.sent.length
      await h.add(kind)
      h.advance(60_000)
      await h.a.tick()
      await h.a.idle()
      assert.equal(h.sent.length, before)
      await h.say('feishu', '同意')
      assert.deepEqual(h.picked(), ['0:同意'])
      await h.say('feishu', `答复 ${h.code(1)} 拒绝`)
      assert.match(h.sent.at(-1).text, /整理丙/)
      await h.say('feishu', '同意')
      assert.deepEqual(h.picked(), ['0:同意', '1:拒绝', '2:同意'])
    })
  }
  await t.test('甲乙都看到过，单独展示甲之后说同意：短句和模型都不提交，带卡号可以', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    await h.add('approval')
    await h.add('approval')
    await h.say('feishu', '查看待决策')
    h.model([{ id: 's', type: 'function', function: { name: 'decision_show', arguments: JSON.stringify({ code: h.code(0) }) } }])
    await h.say('feishu', '看看甲')
    assert.match(h.sent.at(-1).text, /整理甲[\s\S]*还有别的审批没答/)
    const results = h.model([h.toolCall(0, '0:同意', '同意')])
    await h.say('feishu', '同意')
    assert.deepEqual(h.picked(), [])
    assert.match(JSON.stringify(results), /没有指明是哪一项/)
    await h.say('feishu', `答复 ${h.code(0)} 同意`)
    assert.deepEqual(h.picked(), ['0:同意'])
  })
  await t.test('多题卡单独列出来也算看到过', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    h.hooks.send = fail
    await h.add('ask')
    const [card] = h.cards()
    h.p.store.put('assistant-actions', card.id, { ...card, questions: [...card.questions, { ...card.questions[0], id: 'q2' }] })
    h.hooks.send = null
    await h.say('feishu', '查看待决策')
    const before = h.sent.length
    await h.add('approval')
    assert.equal(h.sent.length, before)
  })
  await t.test('甲推送失败、用户也没看到：先补推甲，不跳到乙', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    h.hooks.send = fail
    await h.add('approval')
    h.hooks.send = null
    await h.add('approval')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^整理甲\n批准发布？/)
    await h.say('feishu', '同意')
    assert.deepEqual(h.picked(), ['0:同意'])
    assert.match(h.sent.at(-1).text, /^整理乙\n批准发布？/)
  })
  await t.test('一起列出过的建议，单回编号不算在答推送的那张', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    await h.add('proposal')
    h.hooks.send = fail
    await h.add('single')
    h.hooks.send = null
    await h.say('feishu', '查看待决策')
    await h.say('feishu', '你好')
    await h.say('feishu', '1')
    assert.deepEqual(h.picked(), [])
  })
})

test('发卡结果不确定时，之前的卡不再收短句和编号；确定没发出去的不影响', async (t) => {
  const cases = [
    // 之前的卡、用户的话、确定没发出去时提交到哪张卡。
    ['proposal', '1', '0:去办'],
    ['proposal', '去办', '0:去办'],
    ['proposal', '同意', '0:去办'],
    ['single', '1', '0:灰度发布'],
  ]
  for (const viewed of [false, true])
    for (const [kind, text, picked] of cases)
      for (const sure of [false, true])
        await t.test(`${viewed ? '列出过' : '推送过'}的 ${kind}，回「${text}」，${sure ? '确定没发出去' : '不确定'}`, async (sub) => {
          const h = receipts(cardHarness(sub, direct))
          await h.add(kind)
          if (viewed) await h.say('feishu', '查看待决策')
          h.hooks.send = async () => {
            throw sure ? rejected() : Error('飞书请求超时')
          }
          await h.add('approval')
          h.hooks.send = null
          // 模型也照这句话去答旧卡。
          const label = picked.slice(2)
          const results = h.model([h.toolCall(0, `0:${label}`, text)])
          await h.say('feishu', text)
          assert.deepEqual(h.picked(), sure ? [picked] : [])
          if (!sure) assert.match(JSON.stringify(results), /本次未提交/)
        })
  await t.test('补发成功后答的是新卡；重启后仍不收', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    await h.add('proposal')
    h.hooks.send = async () => {
      throw Error('飞书请求超时')
    }
    await h.add('approval')
    h.hooks.send = null
    const next = h.restart()
    next.fromChannel({ text: '1', channel: DIRECT })
    await next.idle()
    assert.deepEqual(h.picked(), [])
    h.advance(60_000)
    await next.tick()
    await next.idle()
    h.advance(1)
    next.fromChannel({ text: '同意', channel: DIRECT })
    await next.idle()
    assert.deepEqual(h.picked(), ['1:同意'])
  })
  await t.test('列出待决策的回复不确定', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    await h.add('proposal')
    h.hooks.send = async () => {
      throw Error('飞书请求超时')
    }
    await h.say('feishu', '查看待决策')
    h.hooks.send = null
    await h.say('feishu', '1')
    assert.deepEqual(h.picked(), [])
    await h.say('feishu', '查看待决策')
    await h.say('feishu', '1')
    assert.deepEqual(h.picked(), ['0:去办'])
  })
  await t.test('发送途中这张卡失效了', async (sub) => {
    const h = receipts(cardHarness(sub, direct))
    await h.add('proposal')
    h.hooks.send = async () => {
      h.hooks.send = null
      const work = h.a.ledger.all().find((w) => w.pendingId)
      h.a.ledger.retire(work)
      h.a.ledger.save(work)
    }
    await h.add('approval')
    await h.say('feishu', '1')
    assert.deepEqual(h.picked(), [])
  })
})

test('按本人发出的时间算：处理途中才送到的卡，不当作已经看过', async (t) => {
  for (const text of ['同意', '[语音转写] 可以', '[语音转写] 同意'])
    await t.test(text, async (sub) => {
      const h = harness(sub, direct)
      const sentAt = h.clock.now
      h.advance(3_000)
      await h.dispatch()
      h.advance(1_000)
      h.decide(text)
      h.a.fromChannel({ text, channel: DIRECT, sentAt })
      await h.a.idle()
      assert.equal(h.submissions(), '-')
      await h.say('feishu', '查看待决策')
      // 看过卡片之后再说的照常算；写成将来的时间不会算得更晚。
      h.decide(text)
      h.a.fromChannel({ text, channel: DIRECT, sentAt: h.clock.now + 60_000 })
      await h.a.idle()
      assert.equal(h.submissions(), 'A0')
    })
})

test('还有别的卡没答时，单回一个编号不提交', async (t) => {
  for (const kind of ['proposal', 'single', 'approval'])
    await t.test(kind, async (sub) => {
      const h = cardHarness(sub, direct)
      await h.add('proposal')
      await h.add(kind)
      assert.equal(h.sent.length, 2)
      await h.say('feishu', '1')
      assert.deepEqual(h.picked(), [])
    })
})

test('安静时段不推建议卡，过后补推；审批照推', async (t) => {
  const h = receipts(cardHarness(t, direct))
  h.advance(12.5 * 3600_000) // 北京时间 23:30
  await h.add('proposal')
  assert.deepEqual(h.sent, [])
  await h.add('approval')
  assert.equal(h.sent.length, 1)
  await h.say('feishu', '同意')
  h.sent.length = 0
  h.advance(10 * 3600_000)
  await h.a.tick()
  await h.a.idle()
  assert.equal(h.sent.filter((v) => /去办/.test(v.text)).length, 1)
})

test('卡片发送失败时留在网页提醒，每分钟重试，发成后能直接作答', async (t) => {
  const h = receipts(harness(t, direct))
  h.hooks.send = async () => {
    throw Error('offline')
  }
  await h.dispatch()
  assert.equal(h.a.history().turns.filter((v) => v.kind === 'decision').length, 1)
  h.hooks.send = null
  h.advance(60_000)
  await h.a.tick()
  await h.a.idle()
  assert.equal(h.sent.length, 1)
  await h.say('feishu', '同意')
  assert.equal(h.submissions(), 'A0')
})

test('真实通知服务：哪些消息算个人对话里的插话', async (t) => {
  const clock = { now: Date.parse('2026-12-19T10:30:00+08:00') }
  const group = []
  const personal = []
  let result = 'sent'
  const f = await assistantHost(t, {
    alias: 'cloud',
    brain: createScriptedBrain(async () => ({ content: '好的', toolCalls: [] })),
    clock: { now: () => ++clock.now },
    channels: DIRECT_CHANNELS,
    automation: { notify: {} },
    noticeSend: async ({ text }) => (group.push(text), { status: 'sent' }),
    directSend: async ({ text }) => (personal.push(text), result === 'sent' ? { status: 'sent' } : { status: result, error: '原因' }),
  })
  const { assistant: a } = f.facade
  const notify = f.ctx.get('meshNotify')
  const key = async () => {
    f.store.put('assistant-actions', 'card-000000', {
      id: 'card-000000',
      title: '发布',
      kind: 'proposal',
      brief: '',
      createdAt: clock.now,
      channel: { kind: FS.kind, ref: FS.ref },
      questions: [{ id: 'a', kind: 'approval', prompt: '批准？' }],
    })
    a.turn({ text: '查看待决策', channel: FS })
    await a.idle()
    return () => f.store.all('assistant-conversations').find((v) => v.ids)?.spoke === true
  }
  let n = 0
  const id = () => `k${++n}`
  const post = (args) => f.host.command(operator, 'notice.post', { title: '标题', text: '正文', source: '脚本', channels: 'all', deliveryId: id(), ...args })
  // 别处发来的都进群，不碰个人对话。
  for (const [name, act] of [
    ['notify_user', () => f.host.command({ agentId: 'dsh' }, 'notify.send', { title: '标题', text: '正文', dedupeKey: id() })],
    ['notice post', () => post({})],
  ]) {
    const spoke = await key()
    const [g, p] = [group.length, personal.length]
    await act()
    assert.deepEqual([group.length - g, personal.length - p], [1, 0], name)
    assert.equal(spoke(), false, name)
  }
  // 助理说出急事算历史里的一轮，兜底算插话；明确没发出去的不算。
  f.host.ctx.get('meshNotify').escalations.attend({ able: () => false, wake: () => {} })
  notify.escalations.start()
  for (result of ['sent', 'failed']) {
    const spoke = await key()
    const p = personal.length
    await post({ title: `急事 ${result}`, urgency: 'urgent' })
    await notify.escalations.sweep()
    await until(() => personal.length > p)
    assert.equal(spoke(), result === 'sent', result)
  }
})
