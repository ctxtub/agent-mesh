// provenance: synthetic — 审批规则：时效、可见范围、本人证据、多题、重复提交、宿主失败与控制台卡片状态。
import assert from 'node:assert/strict'
import test from 'node:test'
import { CHANNELS, harness } from './helpers/approval-harness.mjs'

const MINUTE = 60_000
const questions = [
  { id: 'first', kind: 'approval', prompt: '允许检查？' },
  { id: 'second', kind: 'approval', prompt: '允许发布？' },
]
// 多题卡走补充输入而不是宿主审批。
function multiQuestion(h) {
  h.p.send = async () => ({
    delegationRef: 'delegation:multi',
    conversation: 'multi',
    disposition: 'input-required',
    task: { id: 'multi', status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-12-18T02:00:00Z' }, metadata: { mesh: { questions } } },
  })
}
const approveAll = { approval: { approve: true } }

test('时效：查看或网页提醒后的短句以 15 分钟为界，渠道推送后的短句不过期', async (t) => {
  for (const [entry, viewed, age, expected] of [
    ['web', false, 15 * MINUTE, 'A0'],
    ['web', false, 15 * MINUTE + 1, '-'],
    ['web', true, 15 * MINUTE, 'A0'],
    ['web', true, 15 * MINUTE + 1, '-'],
    ['wechat', true, 15 * MINUTE, 'A0'],
    ['wechat', true, 15 * MINUTE + 1, '-'],
    ['feishu', true, 15 * MINUTE + 1, '-'],
    ['wechat', false, 30 * 24 * 60 * MINUTE, 'A0'],
    ['feishu', false, 30 * 24 * 60 * MINUTE, 'A0'],
  ]) {
    await t.test(`${entry} ${viewed ? '查看' : '推送'}后 ${age} ms`, async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      if (viewed) await h.say(entry, '查看待决策')
      h.advance(age)
      await h.say(entry, '同意')
      assert.equal(h.submissions(), expected)
      if (expected === '-') assert.match(h.reply(), /过期/)
    })
  }
  // 聊过别的之后短句不再直接提交。
  for (const [entry, expected] of [
    ['web', '-'],
    ['wechat', '-'],
    ['feishu', '-'],
  ]) {
    await t.test(entry + ' 查看后聊过别的，一天后回短句', async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      await h.say(entry, '查看待决策')
      await h.say(entry, '今天天气怎么样')
      h.advance(24 * 60 * MINUTE)
      await h.say(entry, '同意')
      assert.equal(h.submissions(), expected)
    })
  }
  await t.test('过期后模型路径仍可提交', async (sub) => {
    const h = harness(sub)
    await h.push('web')
    h.advance(24 * 60 * MINUTE)
    h.decide('那就发吧')
    await h.say('web', '那就发吧')
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('语音没有时限', async (sub) => {
    const h = harness(sub)
    await h.dispatch()
    h.advance(30 * 24 * 60 * MINUTE)
    const voice = await h.call()
    await voice.heard('同意')
    await voice.decide('同意')
    assert.equal(h.submissions(), 'A0')
  })
})

test('可见范围：网页和语音能答任意渠道的卡，渠道之间隔离，无渠道卡只有网页、语音和微信本人可见', async (t) => {
  for (const [bound, entry, visible] of [
    ['wechat', 'web', true],
    ['feishu', 'web', true],
    ['wechat', 'voice', true],
    ['feishu', 'voice', true],
    ['wechat', 'feishu', false],
    ['feishu', 'wechat', false],
    ['web', 'wechat', true],
    ['web', 'feishu', false],
    ['web', 'voice', true],
  ]) {
    await t.test(`${bound} 的卡从 ${entry} 答复`, async (sub) => {
      const h = harness(sub)
      await h.push(bound)
      if (entry === 'voice') {
        const voice = await h.call()
        await voice.heard('同意')
        await voice.decide('同意')
      } else {
        await h.say(entry, '答复 ' + h.code() + ' 同意')
        assert.match(h.reply(), visible ? /已提交/ : /未找到/)
        // 模型路径与确定性路径的可见范围相同。
        if (!visible) {
          h.decide('那就发吧')
          await h.say(entry, '那就发吧')
          assert.ok(!h.offered.at(-1).includes('decision_answer'))
        }
      }
      assert.equal(h.submissions(), visible ? 'A0' : '-')
    })
  }
  await t.test('网页对渠道卡：查看后单独短句、未查看时模型调用都能提交', async (sub) => {
    for (const viewed of [true, false]) {
      const h = harness(sub)
      await h.push('wechat')
      if (viewed) await h.say('web', '查看待决策')
      else h.decide('同意')
      await h.say('web', '同意')
      assert.equal(h.submissions(), 'A0')
    }
  })
  await t.test('非本人微信标识看不到无渠道卡', async (sub) => {
    const h = harness(sub)
    await h.push('web')
    h.a.fromChannel({ text: '答复 ' + h.code() + ' 同意', channel: { kind: 'wechat', ref: 'someone-else' } })
    await h.a.idle()
    assert.equal(h.submissions(), '-')
  })
})

test('本人证据：quote 须为本轮整句，只忽略空白和全半角', async (t) => {
  for (const [name, said, quote, expected] of [
    ['整句', '那就发吧，', '那就发吧，', 'A0'],
    ['空白与全半角', '那就 发吧，', '那就发吧,', 'A0'],
    ['只摘一段', '别急，那就发吧', '那就发吧', '-'],
    ['少标点', '那就发吧。', '那就发吧', '-'],
  ]) {
    await t.test(name, async (sub) => {
      const h = harness(sub)
      await h.push('web')
      h.decide(quote)
      await h.say('web', said)
      assert.equal(h.submissions(), expected)
    })
  }
  await t.test('定时、回流、巡查轮次没有审批工具，短句也不解析', async (sub) => {
    const h = harness(sub)
    await h.push('web')
    for (const origin of ['schedule', 'backflow', 'patrol']) {
      h.decide('同意')
      await h.a.run({ id: origin, input: '同意', origin })
      assert.ok(!h.offered.at(-1).includes('decision_answer'))
    }
    assert.equal(h.submissions(), '-')
  })
})

test('本人证据：语音以本人最近说的一句话为准', async (t) => {
  async function start(sub, count = 1) {
    const h = harness(sub)
    await h.dispatch(count)
    return { h, voice: await h.call() }
  }
  await t.test('分段字幕须拼成整句', async (sub) => {
    const { h, voice } = await start(sub)
    await voice.heard('可以')
    await voice.heard('发吧')
    await voice.decide('可以发吧')
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('打断不清字幕，之前的话会混进证据', async (sub) => {
    const { h, voice } = await start(sub)
    await voice.heard('先别急，')
    await voice.interrupted()
    await voice.heard('同意')
    await voice.decide('同意')
    assert.equal(h.submissions(), '-')
  })
  await t.test('打字内容当作字幕证据', async (sub) => {
    const { h, voice } = await start(sub)
    await voice.typed('同意')
    await voice.decide('同意')
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('模型自带的 voiceEvidence 被会话覆盖或拒绝', async (sub) => {
    const { h, voice } = await start(sub)
    await voice.decide('同意', { extra: { voiceEvidence: '同意' } })
    await voice.heard('等一下')
    await voice.decide('同意', { extra: { voiceEvidence: '同意' } })
    assert.equal(h.submissions(), '-')
  })
  await t.test('模型调用工具后这一轮就结束，被驳回的仍可按同一句话改正再交', async (sub) => {
    const { h, voice } = await start(sub, 2)
    await voice.heard('发甲那个')
    assert.match(await voice.decide('同意'), /本人原话/)
    await voice.turnComplete()
    await voice.decide('发甲那个')
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('一句话只能批一张审批，再说一次可以批第二张', async (sub) => {
    const { h, voice } = await start(sub, 2)
    await voice.heard('发甲那个')
    await voice.decide('发甲那个')
    await voice.turnComplete()
    assert.match(await voice.decide('发甲那个', { card: 1 }), /一句话只能批一张/)
    assert.equal(h.submissions(), 'A0')
    await voice.heard('乙那件也发')
    await voice.decide('乙那件也发', { card: 1 })
    assert.equal(h.submissions(), 'A0+A1')
  })
  await t.test('说完之后才提示的卡，不能用之前那句话批', async (sub) => {
    const { h, voice } = await start(sub)
    await voice.tick()
    assert.match(voice.notes().at(-1), /发布甲/)
    await voice.heard('可以，发吧')
    await voice.turnComplete()
    await h.dispatch()
    for (let i = 0; i < 5; i++) await voice.tick()
    assert.match(voice.notes().at(-1), /发布乙/)
    for (const card of [0, 1]) assert.match(await voice.decide('可以，发吧', { card }), /没有听到本人的答复/)
    assert.equal(h.submissions(), '-')
    await voice.heard('乙可以发')
    await voice.decide('乙可以发', { card: 1 })
    assert.equal(h.submissions(), 'A1')
  })
})

test('本人证据：同一文字轮次模型调用两次只提交一次', async (t) => {
  const h = harness(t)
  await h.push('web', 2)
  let n = 0
  h.hooks.model = async () => {
    const card = n++
    if (card > 1) return
    return {
      content: '',
      toolCalls: [
        {
          id: 'd' + card,
          type: 'function',
          function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(card), choices: ['同意'], quote: '都发吧' }) },
        },
      ],
    }
  }
  await h.say('web', '都发吧')
  assert.equal(h.submissions(), 'A0')
})

test('多题卡：渠道逐题、整卡逐行、控制台整卡；模型和语音只能得到逐行作答说明', async (t) => {
  for (const entry of ['wechat', 'feishu']) {
    await t.test(entry + ' 逐题作答，最后一题才提交', async (sub) => {
      const h = harness(sub)
      multiQuestion(h)
      await h.push(entry)
      await h.say(entry, '同意')
      assert.equal(h.inputs.length, 0)
      await h.say(entry, '拒绝')
      assert.equal(h.inputs.length, 1)
      assert.equal(h.inputs[0][1], '允许检查？ → 同意\n允许发布？ → 拒绝')
    })
  }
  for (const entry of ['web', 'wechat', 'feishu']) {
    await t.test(entry + ' 答复卡号逐行', async (sub) => {
      const h = harness(sub)
      multiQuestion(h)
      await h.push(entry)
      await h.say(entry, '答复 ' + h.code() + ' 同意')
      assert.match(h.reply(), /每行/)
      assert.equal(h.inputs.length, 0)
      await h.say(entry, '答复 ' + h.code() + ' 同意\n拒绝')
      assert.equal(h.inputs.length, 1)
    })
  }
  await t.test('网页单独短句与模型调用都不提交，工具返回逐行作答说明', async (sub) => {
    const h = harness(sub)
    multiQuestion(h)
    await h.push('web')
    let result
    h.hooks.model = async (messages) => {
      const last = messages.at(-1)
      if (last.role === 'tool') {
        result = last.content
        return
      }
      return {
        content: '',
        toolCalls: [
          { id: 'd', type: 'function', function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(), choices: ['同意'], quote: '同意' }) } },
        ],
      }
    }
    await h.say('web', '同意')
    assert.match(result, /按题目顺序每行答一题/)
    assert.equal(h.inputs.length + h.approvals.length, 0)
  })
  await t.test('语音 decision_answer 被拒', async (sub) => {
    const h = harness(sub)
    multiQuestion(h)
    await h.dispatch()
    const voice = await h.call()
    await voice.heard('同意')
    assert.match(await voice.decide('同意'), /按题目顺序每行答一题/)
    assert.equal(h.inputs.length + h.approvals.length, 0)
  })
  await t.test('控制台缺题被拒，整卡提交一次', async (sub) => {
    const h = harness(sub)
    multiQuestion(h)
    await h.dispatch()
    const [card] = h.cards()
    await assert.rejects(h.a.ledger.answer(card.id, { first: { approve: true } }), /逐题/)
    assert.equal(h.inputs.length, 0)
    await h.a.ledger.answer(card.id, { first: { approve: true }, second: { approve: false } })
    assert.equal(h.inputs.length, 1)
  })
})

test('重复提交：单卡每个入口只提交一次', async (t) => {
  for (const [entry, reply] of [
    ['web', /好的/],
    ['feishu', /好的/],
    ['wechat', /好的/],
  ]) {
    await t.test(entry, async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      await h.say(entry, '同意')
      h.decide('同意')
      await h.say(entry, '同意')
      assert.equal(h.submissions(), 'A0')
      // 首次答复的回复轮次清掉了焦点，重复短句落到模型，没有“已处理”提示。
      assert.match(h.reply(), reply)
    })
  }
  await t.test('voice', async (sub) => {
    const h = harness(sub)
    await h.dispatch()
    const voice = await h.call()
    await voice.heard('同意')
    await voice.decide('同意')
    await voice.turnComplete()
    assert.match(await voice.decide('同意'), /已处理/)
    await voice.heard('同意')
    assert.match(await voice.decide('同意'), /已处理/)
    assert.equal(h.submissions(), 'A0')
  })
})

test('重复提交：两张卡时连发两次“同意”', async (t) => {
  // 第二张卡在第一条处理完才推送，排队中的第二条早于送达，不能批准它。
  for (const entry of ['wechat', 'feishu']) {
    await t.test(entry, async (sub) => {
      const h = harness(sub)
      await h.push(entry, 2)
      h.a.fromChannel({ text: '同意', channel: CHANNELS[entry] })
      h.a.fromChannel({ text: '同意', channel: CHANNELS[entry] })
      await h.a.idle()
      assert.equal(h.submissions(), 'A0')
      // 早到的消息按普通消息交给模型，没有丢。
      assert.equal(h.reply(), '好的')
    })
  }
  await t.test('voice 两张卡时单独短句不提交', async (sub) => {
    const h = harness(sub)
    await h.dispatch(2)
    const voice = await h.call()
    await voice.heard('同意')
    await voice.decide('同意')
    await voice.decide('同意', { card: 1 })
    assert.equal(h.submissions(), '-')
  })
  await t.test('web 连续提醒两张后短句提示多张', async (sub) => {
    const h = harness(sub)
    await h.push('web', 2)
    h.a.turn('同意')
    await h.a.idle()
    assert.match(h.reply(), /多张/)
    assert.equal(h.submissions(), '-')
  })
})

test('同卡双入口竞答只提交一次', async (t) => {
  async function gate(sub, entry) {
    const h = harness(sub)
    await h.push(entry)
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    h.hooks.approve = () => {
      entered.resolve()
      return release.promise
    }
    return { h, entered, release }
  }
  for (const entry of ['web', 'wechat']) {
    await t.test(`控制台先到，${entry} 后到`, async (sub) => {
      const { h, entered, release } = await gate(sub, entry)
      const first = h.a.ledger.answer(h.cards()[0].id, approveAll)
      await entered.promise
      await h.say(entry, '答复 ' + h.code() + ' 拒绝')
      assert.match(h.reply(), /已处理/)
      release.resolve()
      await first
      assert.equal(h.submissions(), 'A0')
    })
    await t.test(`${entry} 先到，控制台后到`, async (sub) => {
      const { h, entered, release } = await gate(sub, entry)
      if (entry === 'web') h.a.turn('同意')
      else h.a.fromChannel({ text: '同意', channel: CHANNELS[entry] })
      await entered.promise
      await assert.rejects(h.a.ledger.answer(h.cards()[0].id, approveAll), /已答或不存在/)
      release.resolve()
      await h.a.idle()
      assert.equal(h.submissions(), 'A0')
    })
  }
})

test('宿主提交失败：卡片已消费、任务置失败、不重放，各入口提示不同', async (t) => {
  async function failing(sub, entry) {
    const h = harness(sub)
    if (entry === 'voice' || entry === 'console') await h.dispatch()
    else await h.push(entry)
    h.hooks.approve = async () => {
      throw new Error('offline')
    }
    return h
  }
  const consumed = (h) => {
    assert.equal(h.approvals.length, 1)
    assert.equal(h.cards()[0].failure, '答复执行失败，未自动重试')
    assert.equal(h.a.ledger.all()[0].state, 'failed')
  }
  await t.test('web 短句', async (sub) => {
    const h = await failing(sub, 'web')
    await h.say('web', '同意')
    assert.equal(h.reply(), '答复未确认成功，请查看任务状态，系统不会自动重试。')
    await h.say('web', '同意')
    consumed(h)
  })
  await t.test('web 模型', async (sub) => {
    const h = await failing(sub, 'web')
    h.decide('那就发吧')
    await h.say('web', '那就发吧')
    assert.equal(h.reply(), '答复执行失败，未自动重试')
    consumed(h)
  })
  for (const entry of ['wechat', 'feishu']) {
    await t.test(entry + ' 推送后短句：回复已收到但执行方未确认，记为直接应答', async (sub) => {
      const h = await failing(sub, entry)
      const sent = h.sent.length,
        turns = h.a.history().turns.length
      await h.say(entry, '同意')
      assert.equal(h.sent.length, sent + 1)
      assert.match(h.sent.at(-1).text, /已收到你的答复，但执行方未确认接受，系统不会自动重试/)
      assert.equal(h.a.history().turns.length, turns + 1)
      assert.equal(h.a.history().turns.at(-1).direct, true)
      assert.deepEqual(h.errors, ['答复执行失败，未自动重试'])
      consumed(h)
    })
    await t.test(entry + ' 答复卡号', async (sub) => {
      const h = await failing(sub, entry)
      await h.say(entry, '答复 ' + h.code() + ' 同意')
      assert.match(h.sent.at(-1).text, /未确认成功/)
      consumed(h)
    })
  }
  await t.test('voice', async (sub) => {
    const h = await failing(sub, 'voice')
    const voice = await h.call()
    await voice.heard('同意')
    assert.match(await voice.decide('同意'), /答复执行失败，未自动重试/)
    await voice.heard('同意')
    await voice.decide('同意')
    consumed(h)
  })
  await t.test('控制台', async (sub) => {
    const h = await failing(sub, 'console')
    const [card] = h.cards()
    await assert.rejects(h.a.ledger.answer(card.id, approveAll), /答复执行失败/)
    await assert.rejects(h.a.ledger.answer(card.id, approveAll), /已答或不存在/)
    consumed(h)
  })
})

test('查看两张后控制台答掉一张：网页短句仍按多张拒绝，渠道因重推剩下那张而接受', async (t) => {
  for (const [entry, expected] of [
    ['web', 'A0'],
    ['wechat', 'A0+A1'],
    ['feishu', 'A0+A1'],
  ]) {
    await t.test(entry, async (sub) => {
      const h = harness(sub)
      await h.push(entry, 2)
      await h.say(entry, '查看待决策')
      await h.a.ledger.answer(h.cards()[0].id, approveAll)
      await h.a.idle()
      await h.say(entry, '同意')
      if (entry === 'web') assert.match(h.reply(), /多张/)
      assert.equal(h.submissions(), expected)
    })
  }
})

test('控制台点选：只看卡片状态', async (t) => {
  const h = harness(t)
  await h.dispatch(2)
  const [first, second] = h.cards()
  await assert.rejects(h.a.ledger.answer('missing', approveAll), /已答或不存在/)
  // 没有时效。
  h.advance(30 * 24 * 60 * MINUTE)
  await h.a.ledger.answer(first.id, approveAll)
  await assert.rejects(h.a.ledger.answer(first.id, approveAll), /已答或不存在/)
  // 任务状态变化撤掉的卡不能再答。
  h.a.ledger.finish(
    h.a.ledger.all().find((w) => w.pendingId === second.id),
    'done',
    '已完成',
  )
  await assert.rejects(h.a.ledger.answer(second.id, approveAll), /已答或不存在/)
  assert.equal(h.submissions(), 'A0')
})

const chat = async (h, entry) => {
  await h.say(entry, '今天天气怎么样')
  assert.equal(h.reply(), '好的')
}

test('规则 5：推送后助理说过别的话，短句交给模型且不重复推送', async (t) => {
  for (const entry of ['wechat', 'feishu']) {
    await t.test(entry + ' 普通回复之后', async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      const pushes = () => h.sent.filter((m) => /^发布.\n批准发布？/.test(m.text)).length
      await chat(h, entry)
      await h.say(entry, '同意')
      assert.equal(h.submissions(), '-')
      assert.equal(h.a.history().turns.at(-1).direct, undefined)
      assert.equal(pushes(), 1)
      h.decide('同意')
      await h.say(entry, '同意')
      assert.equal(h.submissions(), 'A0')
    })
    await t.test(entry + ' 守护重启后仍有效', async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      await chat(h, entry)
      const restarted = h.restart()
      restarted.fromChannel({ text: '同意', channel: CHANNELS[entry] })
      await restarted.idle()
      assert.equal(h.submissions(), '-')
    })
    await t.test(entry + ' 多题卡逐题作答不受影响', async (sub) => {
      const h = harness(sub)
      h.p.send = async () => ({
        delegationRef: 'delegation:pick',
        conversation: 'pick',
        disposition: 'input-required',
        task: {
          id: 'pick',
          status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-12-18T02:00:00Z' },
          metadata: {
            mesh: {
              questions: [
                {
                  id: 'q',
                  kind: 'single',
                  prompt: '发哪个？',
                  options: [
                    { id: 'a', label: '甲' },
                    { id: 'b', label: '乙' },
                  ],
                },
                questions[0],
              ],
            },
          },
        },
      })
      await h.push(entry)
      await chat(h, entry)
      await h.say(entry, '1')
      await h.say(entry, '同意')
      assert.equal(h.inputs.length, 1)
    })
  }
})

test('规则 5：主动推送的回报发到哪个会话，哪个会话的短句交给模型', async (t) => {
  const report = async (h) => {
    h.hooks.model = async () => ({ content: '另一件事办完了', toolCalls: [] })
    await h.a.run({ id: 'report', input: '进展', items: [{ workId: 'other', title: '别的事', text: '完成', eventId: 'e1' }] })
    h.hooks.model = null
  }
  const patrol = async (h) => {
    const round = { id: 'round', text: '巡查', trigger: 'slot', items: [], failures: [] }
    Object.defineProperty(h.a.patrol, 'flight', { get: () => round })
    h.a.patrol.finish = () => {}
    h.hooks.model = async () => ({ content: '巡查结果', toolCalls: [] })
    await h.a.run({ id: round.id, input: round.text, origin: 'patrol', round })
    h.hooks.model = null
  }
  for (const [options, entry, expected] of [
    [{ direct: true }, 'feishu', '-'],
    [{ direct: true }, 'wechat', 'A0'],
    [{ direct: true, push: 'wechat' }, 'feishu', 'A0'],
    [{ direct: true, push: 'wechat' }, 'wechat', '-'],
    // 没有配置个人对话时回报进群，两个会话的短句照常有效。
    [{}, 'feishu', 'A0'],
    [{}, 'wechat', 'A0'],
  ])
    for (const [name, say] of [
      ['回流', report],
      ['巡查', patrol],
    ])
      await t.test(`${JSON.stringify(options)} ${entry} ${name}回报之后`, async (sub) => {
        const h = harness(sub, options)
        await h.say(entry, '你好')
        await h.ask(entry)
        await say(h)
        await h.say(entry, '同意')
        assert.equal(h.submissions(), expected)
      })
})

test('规则 6：中间有别的回复时只按最后一次提醒', async (t) => {
  const h = harness(t)
  await h.push('web')
  await chat(h, 'web')
  await h.dispatch()
  await h.say('web', '同意')
  assert.equal(h.submissions(), 'A1')
})

test('规则 7：早于卡片送达的消息不能答这张卡', async (t) => {
  // 用屏障卡住前一条消息的回复，让下一条在卡片送达前入队。
  async function queuedBeforeCard(sub, entry, text) {
    const h = harness(sub)
    if (entry !== 'web') await h.say(entry, '你好')
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    let held = false
    h.hooks.model = async () => {
      if (held) return
      held = true
      entered.resolve()
      await release.promise
    }
    const send = (body) => (entry === 'web' ? h.a.turn(body) : h.a.fromChannel({ text: body, channel: CHANNELS[entry] }))
    send('稍等')
    await entered.promise
    // 模型还没回复，卡片已建好但没送达；本条消息排在送达之前。
    h.advance(1)
    await h.a.ledger.dispatch('发布甲', '测试')
    h.advance(1)
    send(text(h))
    h.advance(1)
    release.resolve()
    await h.a.idle()
    return h
  }
  for (const entry of ['web', 'wechat', 'feishu']) {
    for (const [name, text] of [
      ['短句', () => '同意'],
      ['模型路径', () => '那就发吧'],
    ]) {
      await t.test(`${entry} ${name}`, async (sub) => {
        const h = await queuedBeforeCard(sub, entry, text)
        assert.equal(h.submissions(), '-')
        h.decide(text())
        await h.say(entry, text())
        assert.equal(h.submissions(), 'A0')
      })
    }
  }
  await t.test('模型对早到的消息调用工具会被拒绝', async (sub) => {
    const h = harness(sub)
    await h.say('wechat', '你好')
    await h.dispatch()
    let result
    h.hooks.model = async (messages) => {
      const last = messages.at(-1)
      if (last.role === 'tool') {
        result = last.content
        return
      }
      return {
        content: '',
        toolCalls: [
          {
            id: 'd',
            type: 'function',
            function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(), choices: ['同意'], quote: '那就发吧' }) },
          },
        ],
      }
    }
    const turn = { id: 'early', input: '那就发吧', at: h.clock.now, origin: 'user', channel: CHANNELS.wechat }
    await h.a.chat.reply({ history: h.a.history(), turn, arrivedAt: h.clock.now - 10 })
    assert.match(result, /之后才送达/)
    assert.equal(h.submissions(), '-')
  })
  for (const entry of ['wechat', 'feishu']) {
    await t.test(entry + ' 早到的选择题编号不作答', async (sub) => {
      const h = harness(sub)
      multiQuestion(h)
      await h.push(entry)
      h.a.fromChannel({ text: '同意', channel: CHANNELS[entry] })
      h.a.fromChannel({ text: '同意', channel: CHANNELS[entry] })
      await h.a.idle()
      assert.equal(h.inputs.length, 0)
    })
  }
})

test('规则 8：单独短句不能指向多张审批卡', async (t) => {
  for (const entry of ['web', 'wechat', 'feishu', 'voice']) {
    await t.test(entry, async (sub) => {
      const h = harness(sub)
      let voice
      if (entry === 'voice') {
        await h.dispatch(2)
        voice = await h.call()
        await voice.heard('同意')
        assert.match(await voice.decide('同意'), /多张/)
        await voice.turnComplete()
        await voice.heard('乙那件可以发')
        await voice.decide('乙那件可以发', { card: 1 })
      } else {
        await h.push(entry, 2)
        await h.say(entry, '查看待决策')
        await h.say(entry, '同意')
        assert.match(h.reply(), /多张/)
        h.decide('同意')
        await h.say(entry, '同意')
        assert.equal(h.submissions(), '-')
        h.decide('乙那件可以发', { card: 1 })
        await h.say(entry, '乙那件可以发')
      }
      assert.equal(h.submissions(), 'A1')
    })
  }
})

test('规则 9：模型给的方向和卡号必须与原话一致', async (t) => {
  for (const entry of ['web', 'wechat', 'feishu', 'voice']) {
    for (const [name, said, call, reason] of [
      ['短句判反', () => '拒绝', { approve: true }, /方向/],
      ['卡号加答案判反', (h) => h.code() + ' 不同意', { approve: true }, /方向/],
      ['卡号不符', (h) => h.code() + ' 同意', { approve: true, card: 1 }, /卡号/],
    ]) {
      await t.test(`${entry} ${name}`, async (sub) => {
        const h = harness(sub)
        const text = () => said(h)
        if (entry === 'voice') {
          await h.dispatch(2)
          const voice = await h.call()
          await voice.heard(text())
          assert.match(await voice.decide(text(), call), reason)
        } else {
          await h.push(entry, 2)
          await chat(h, entry)
          h.decide(text(), call)
          await h.say(entry, text())
        }
        assert.equal(h.submissions(), '-')
        assert.equal(h.cards().filter((c) => c.answeredAt != null).length, 0)
      })
    }
  }
})

test('规则 14：泛泛应答只能答助理刚说的那张卡', async (t) => {
  for (const entry of ['web', 'wechat', 'feishu']) {
    for (const [text, card] of [
      ['可以', true],
      ['好的', true],
      ['不用了', false],
    ]) {
      await t.test(`${entry} 聊过别的后说${text}`, async (sub) => {
        const h = harness(sub)
        await h.push(entry)
        await chat(h, entry)
        h.decide(text, { approve: card })
        await h.say(entry, text)
        assert.equal(h.submissions(), '-')
      })
    }
    await t.test(entry + ' 卡片刚呈现', async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      h.decide('好的')
      await h.say(entry, '好的')
      assert.equal(h.submissions(), 'A0')
    })
    await t.test(entry + ' 上一条回复在讲这张卡', async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      h.hooks.model = async () => ({ content: '「发布甲」风险不大，要批准吗？', toolCalls: [] })
      await h.say(entry, '有什么风险')
      h.decide('可以')
      await h.say(entry, '可以')
      assert.equal(h.submissions(), 'A0')
    })
  }
})

test('规则 13：文字入口的单独编号不能经模型提交', async (t) => {
  for (const entry of ['web', 'wechat', 'feishu']) {
    for (const text of ['1', '第一个', '我选 1。']) {
      await t.test(`${entry} ${text}`, async (sub) => {
        const h = harness(sub)
        await h.push(entry)
        await chat(h, entry)
        h.decide(text)
        await h.say(entry, text)
        assert.equal(h.submissions(), '-')
        h.decide('同意')
        await h.say(entry, '同意')
        assert.equal(h.submissions(), 'A0')
      })
    }
  }
})

test('规则 12：带卡号答复已处理的卡回“已处理”', async (t) => {
  for (const entry of ['web', 'wechat', 'feishu']) {
    await t.test(entry, async (sub) => {
      const h = harness(sub)
      await h.push(entry)
      await h.say(entry, '同意')
      await h.say(entry, '答复 ' + h.code() + ' 拒绝')
      assert.match(h.reply(), /已处理/)
      assert.equal(h.submissions(), 'A0')
    })
  }
})

test('同卡竞答：飞书与语音只提交一次，后到者得到已处理类回应', async (t) => {
  async function gate(sub, entry) {
    const h = harness(sub)
    let voice
    if (entry === 'voice') {
      await h.dispatch()
      voice = await h.call()
      await voice.heard('同意')
    } else await h.push(entry)
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    h.hooks.approve = () => {
      entered.resolve()
      return release.promise
    }
    return { h, voice, entered, release }
  }
  await t.test('控制台先到，飞书后到', async (sub) => {
    const { h, entered, release } = await gate(sub, 'feishu')
    const first = h.a.ledger.answer(h.cards()[0].id, approveAll)
    await entered.promise
    await h.say('feishu', '答复 ' + h.code() + ' 拒绝')
    assert.match(h.reply(), /已处理/)
    release.resolve()
    await first
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('飞书先到，控制台后到', async (sub) => {
    const { h, entered, release } = await gate(sub, 'feishu')
    h.a.fromChannel({ text: '同意', channel: CHANNELS.feishu })
    await entered.promise
    await assert.rejects(h.a.ledger.answer(h.cards()[0].id, approveAll), /已答或不存在/)
    release.resolve()
    await h.a.idle()
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('控制台先到，语音后到', async (sub) => {
    const { h, voice, entered, release } = await gate(sub, 'voice')
    const first = h.a.ledger.answer(h.cards()[0].id, approveAll)
    await entered.promise
    assert.match(await voice.decide('同意'), /已处理/)
    release.resolve()
    await first
    assert.equal(h.submissions(), 'A0')
  })
  await t.test('语音先到，控制台后到', async (sub) => {
    const { h, voice, entered, release } = await gate(sub, 'voice')
    const first = voice.decide('同意')
    await entered.promise
    await assert.rejects(h.a.ledger.answer(h.cards()[0].id, approveAll), /已答或不存在/)
    release.resolve()
    await first
    assert.equal(h.submissions(), 'A0')
  })
})
