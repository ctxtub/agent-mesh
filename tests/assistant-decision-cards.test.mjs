// provenance: synthetic — 助理答复所有单题卡。假模型只模拟调用或不调用，不代表真实模型的理解能力。
import assert from 'node:assert/strict'
import test from 'node:test'
import { cardIntents } from './fixtures/approval-intents.mjs'
import { CHANNELS } from './helpers/approval-harness.mjs'
import { cardHarness } from './helpers/decision-cards.mjs'

const MINUTE = 60_000
const SAID = '有两个旧待办要不要清理，等你拍板'

test('现网故障：巡查提建议卡、回复先推微信后，本人在微信里两种原话都能提交“不办”且不派任务', async (t) => {
  for (const text of ['不办，那个待办没用了', '不办']) {
    await t.test(text, async (sub) => {
      const h = cardHarness(sub, { push: 'wechat' })
      await h.contact('wechat')
      await h.patrol(['清理旧待办'], SAID)
      assert.equal(h.sent.at(-1).text, SAID)
      assert.equal(h.cards()[0].channel, undefined)
      h.model([
        { id: 'd', type: 'function', function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(), choices: ['不办'], quote: text }) } },
      ])
      await h.say('wechat', text)
      assert.ok(h.offered.at(-1).includes('decision_answer'))
      assert.deepEqual(h.picked(), ['0:不办'])
      assert.equal(h.sends.length, 0)
      assert.equal(h.reply(), '已提交答复：清理旧待办\n好的')
    })
  }
})

for (const c of cardIntents) {
  test(`卡片意图 ${c.id}：${c.text}`, async (t) => {
    // feishu 是配置了个人对话的飞书：后台产生的卡都推到这里。
    for (const entry of ['web', 'wechat', 'voice', 'feishu']) {
      for (const mode of ['silent', 'call']) {
        await t.test(`${entry} ${mode}`, async (sub) => {
          const h = cardHarness(sub, { direct: entry === 'feishu' })
          await h.contact(entry)
          if (c.state === 'patrol') {
            assert.ok(c.cards.every((kind) => kind === 'proposal'))
            await h.patrol(
              c.cards.map((_, i) => '整理' + '甲乙'[i]),
              SAID,
            )
          } else for (const kind of c.cards) await h.add(kind)
          const voice = entry === 'voice' ? await h.call() : undefined
          if (c.state === 'chatted') {
            if (voice) {
              await voice.heard('帮我记一下买牛奶')
              await voice.turnComplete()
            } else {
              h.model([], '记好了')
              await h.say(entry, '帮我记一下买牛奶')
              h.hooks.model = null
            }
          }
          const picks = mode === 'silent' ? [] : (c.misfire ?? c.want)
          let want = mode === 'silent' ? [] : c.blocked ? [] : c.want.length ? c.want : c.misfire
          if (voice) {
            await voice.heard(c.text)
            for (const [i, pick] of picks.entries()) {
              const call = JSON.parse(h.toolCall(i, pick, c.text).function.arguments)
              await voice.decide(c.text, { card: Number(pick[0]), choices: call.choices ?? [] })
            }
          } else {
            h.model(picks.map((pick, i) => h.toolCall(i, pick, c.text)))
            await h.say(entry, c.text)
            // 推到渠道的提问卡按原有短句路径直接作答，不经模型。
            const pushed = ['wechat', 'feishu'].includes(entry) && h.a.history().turns.every((v) => v.input !== c.text)
            if (pushed) want = c.want
            // 个人对话里排在审批后面的卡还没推过来，说到它也不提交。
            const held = entry === 'feishu' ? c.cards.indexOf('approval') : -1
            if (held >= 0) want = want.filter((v) => Number(v[0]) <= held)
          }
          assert.deepEqual(h.picked(), want)
          assert.equal(h.approvals.length, want.filter((v) => c.cards[v[0]] === 'approval').length)
          assert.equal(h.sends.filter((v) => JSON.stringify(v).includes('整理旧待办')).length, want.filter((v) => v.endsWith(':去办')).length)
        })
      }
    }
  })
}

test('工具对所有可见单题卡开放，定时、回流、巡查轮次仍没有，可见范围不变', async (t) => {
  for (const kind of ['proposal', 'recovery', 'single', 'multi', 'text']) {
    await t.test(kind, async (sub) => {
      const h = cardHarness(sub)
      await h.add(kind)
      await h.say('web', '随便聊聊')
      assert.ok(h.offered.at(-1).includes('decision_answer'))
      for (const origin of ['schedule', 'backflow', 'patrol']) {
        await h.a.run({ id: origin, input: '不办', origin })
        assert.ok(!h.offered.at(-1).includes('decision_answer'))
      }
      assert.deepEqual(h.picked(), [])
    })
  }
  await t.test('飞书和其他微信用户看不到无渠道建议卡', async (sub) => {
    const h = cardHarness(sub)
    await h.add('proposal')
    for (const channel of [CHANNELS.feishu, { kind: 'wechat', ref: 'someone-else' }]) {
      h.a.fromChannel({ text: '不办', channel })
      await h.a.idle()
      assert.ok(!h.offered.at(-1).includes('decision_answer'))
    }
    assert.deepEqual(h.picked(), [])
  })
})

test('选项：不存在时返回可用选项，单选只能一项，文字题不接受模型内容', async (t) => {
  async function refused(sub, kind, args, said, reason) {
    const h = cardHarness(sub)
    await h.add(kind)
    const results = h.model([
      { id: 'd', type: 'function', function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(), quote: said, ...args }) } },
    ])
    await h.say('web', said)
    assert.match(results[0].error, reason)
    assert.deepEqual(h.picked(), [])
    assert.equal(h.reply(), '好的')
  }
  await t.test('没有这个选项', (s) => refused(s, 'proposal', { choices: ['暂缓'] }, '缓一缓吧', /可用选项：「去办」、「不办」/))
  await t.test('没填选项', (s) => refused(s, 'single', {}, '就那个吧', /可用选项：「灰度发布」、「全量发布」/))
  await t.test('单选填两项', (s) => refused(s, 'single', { choices: ['灰度发布', '全量发布'] }, '都要', /只能选一项/))
  await t.test('多选重复', (s) => refused(s, 'multi', { choices: ['邮件', '邮件'] }, '邮件邮件', /不能重复/))
  await t.test('文字题忽略模型给的内容', async (sub) => {
    const h = cardHarness(sub)
    await h.add('text')
    h.model([
      {
        id: 'd',
        type: 'function',
        function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(), choices: ['模型改写'], quote: '用 7.0 吧' }) },
      },
    ])
    await h.say('web', '用 7.0 吧')
    assert.deepEqual(h.picked(), ['0:用 7.0 吧'])
    assert.match(h.inputs[0][1], /版本号和时间？ → 用 7\.0 吧$/)
  })
})

test('原话与模型给的选项、卡号、编号必须对得上', async (t) => {
  for (const entry of ['web', 'wechat', 'voice']) {
    for (const [name, kind, said, pick, reason] of [
      ['整句是选项标签', 'proposal', '不办。', '0:去办', /不一致/],
      ['建议卡拒绝短句', 'proposal', '拒绝', '0:去办', /不一致/],
      ['恢复卡同意短句', 'recovery', '同意', '0:放弃', /不一致/],
      ['卡号加编号', 'proposal', '{code} 2', '0:去办', /不一致/],
      ['卡号不符', 'proposal', '{other} 不办', '0:不办', /卡号/],
    ]) {
      await t.test(`${entry} ${name}`, async (sub) => {
        const h = cardHarness(sub)
        await h.contact(entry)
        await h.add(kind === 'recovery' ? 'recovery' : 'proposal')
        await h.add('proposal')
        // 只留一张同类卡时规则 8 不介入，卡号不符的场景需要第二张。
        if (name !== '卡号不符') await h.a.ledger.answer(h.cards()[1].id, { decision: '不办' })
        await h.a.idle()
        const before = h.picked()
        const text = said.replace('{code}', h.code()).replace('{other}', h.code(1))
        if (entry === 'voice') {
          const voice = await h.call()
          await voice.heard(text)
          assert.match(await voice.decide(text, { choices: [pick.slice(2)] }), reason)
        } else {
          const results = h.model([h.toolCall(0, pick, text)])
          await h.say(entry, text)
          assert.match(results[0].error, reason)
        }
        assert.deepEqual(h.picked(), before)
      })
    }
  }
  for (const entry of ['web', 'wechat']) {
    for (const [kind, said] of [
      ['proposal', '1'],
      ['single', '第二个'],
      ['text', '3'],
      ['multi', '1,3'],
    ]) {
      await t.test(`${entry} ${kind} 单独编号“${said}”不能经模型提交`, async (sub) => {
        const h = cardHarness(sub)
        await h.add(kind)
        const results = h.model([h.toolCall(0, `0:${kind === 'proposal' ? '去办' : kind === 'multi' ? '邮件、电话' : '灰度发布'}`, said)])
        await h.say(entry, said)
        assert.match(results[0].error, /编号/)
        assert.deepEqual(h.picked(), [])
      })
    }
  }
  await t.test('早于卡片送达的消息不能答建议卡', async (sub) => {
    const h = cardHarness(sub)
    await h.say('wechat', '你好')
    await h.add('proposal')
    const results = h.model([h.toolCall(0, '0:不办', '不办')])
    const turn = { id: 'early', input: '不办', at: h.clock.now, origin: 'user', channel: CHANNELS.wechat }
    await h.a.chat.reply({ history: h.a.history(), turn, arrivedAt: h.cards()[0].createdAt - 1 })
    assert.match(results[0].error, /之后才送达/)
    assert.deepEqual(h.picked(), [])
  })
})

test('查看只列出一张单选或多选卡时，下一条可以直接回编号或选项', async (t) => {
  for (const entry of ['web', 'wechat']) {
    for (const [kind, said, want] of [
      ['proposal', '不办', '0:不办'],
      ['proposal', '1', '0:去办'],
      ['single', '全量发布', '0:全量发布'],
      ['multi', '1,3', '0:邮件、电话'],
    ]) {
      await t.test(`${entry} ${kind} ${said}`, async (sub) => {
        const h = cardHarness(sub)
        await h.contact(entry)
        await h.add(kind)
        await h.say(entry, '查看待决策')
        assert.match(h.reply(), /可直接回复编号或选项文字/)
        await h.say(entry, said)
        assert.deepEqual(h.picked(), [want])
        assert.equal(h.a.history().turns.at(-1).direct, true)
        assert.equal(h.sends.filter((v) => JSON.stringify(v).includes('整理旧待办')).length, want === '0:去办' ? 1 : 0)
      })
    }
    await t.test(`${entry} 15 分钟后过期`, async (sub) => {
      const h = cardHarness(sub)
      await h.contact(entry)
      await h.add('proposal')
      await h.say(entry, '查看待决策')
      h.advance(15 * MINUTE + 1)
      await h.say(entry, '不办')
      assert.match(h.reply(), /过期/)
      assert.deepEqual(h.picked(), [])
    })
    await t.test(`${entry} 聊过别的就失效`, async (sub) => {
      const h = cardHarness(sub)
      await h.contact(entry)
      await h.add('proposal')
      await h.say(entry, '查看待决策')
      await h.say(entry, '今天天气怎么样')
      await h.say(entry, '1')
      assert.deepEqual(h.picked(), [])
    })
    await t.test(`${entry} decision_show 展示一张后同样可直接回`, async (sub) => {
      const h = cardHarness(sub)
      await h.contact(entry)
      await h.add('proposal')
      h.model([{ id: 's', type: 'function', function: { name: 'decision_show', arguments: '{}' } }])
      await h.say(entry, '那个建议是什么来着')
      h.hooks.model = null
      await h.say(entry, '不办')
      assert.deepEqual(h.picked(), ['0:不办'])
    })
  }
  await t.test('文字题不走直接路径', async (sub) => {
    const h = cardHarness(sub)
    await h.add('text')
    await h.say('web', '查看待决策')
    assert.doesNotMatch(h.reply(), /编号或选项/)
    await h.say('web', '这是什么')
    assert.deepEqual(h.picked(), [])
    assert.equal(h.a.history().turns.at(-1).direct, undefined)
  })
})

test('一轮多张：非审批卡逐张提交，最终回复逐张如实列出', async (t) => {
  async function two(sub) {
    const h = cardHarness(sub)
    await h.add('proposal')
    await h.add('proposal')
    return h
  }
  await t.test('都不办', async (sub) => {
    const h = await two(sub)
    h.model([h.toolCall(0, '0:不办', '都不办'), h.toolCall(1, '1:不办', '都不办')], '两条都回掉了')
    await h.say('web', '都不办')
    assert.equal(h.reply(), '已提交答复：整理甲\n已提交答复：整理乙\n两条都回掉了')
  })
  await t.test('第二张派发失败：列出失败，不重放，不能换工具重做', async (sub) => {
    const h = await two(sub)
    // 只剩一个在跑名额，第二张确定派不出去。
    h.p.config.maxRunning = 1
    const results = h.model(
      [
        h.toolCall(0, '0:去办', '都去办'),
        h.toolCall(1, '1:去办', '都去办'),
        h.toolCall(2, '1:去办', '都去办', 'again'),
        { id: 'w', type: 'function', function: { name: 'work_create', arguments: JSON.stringify({ title: '换个名字', brief: '再来一次' }) } },
      ],
      '都办好了',
    )
    await h.say('web', '都去办')
    assert.equal(h.sends.length, 1)
    assert.match(results[2].error, /已处理/)
    assert.match(results[3].error, /不自动重试/)
    assert.equal(h.reply(), '已提交答复：整理甲\n答复执行失败，未自动重试：整理乙\n其他说明（答复结果以上面为准）：都办好了')
  })
  await t.test('同句里还有别的事：其他工具仍可用，模型说明保留，去办只派一次', async (sub) => {
    const h = await two(sub)
    await h.a.ledger.answer(h.cards()[1].id, { decision: '不办' })
    await h.a.idle()
    const said = '去办吧，另外帮我查下天气'
    const results = h.model(
      [
        h.toolCall(0, '0:去办', said),
        { id: 'same', type: 'function', function: { name: 'work_create', arguments: JSON.stringify({ title: '整理甲', brief: '照办' }) } },
        { id: 'other', type: 'function', function: { name: 'work_create', arguments: JSON.stringify({ title: '查天气', brief: '查北京天气' }) } },
      ],
      '天气也派出去查了',
    )
    await h.say('web', said)
    assert.match(results[1].error, /不要重复派发/)
    assert.equal(results[2].error, undefined)
    assert.equal(h.sends.length, 2)
    assert.equal(h.reply(), '已提交答复：整理甲\n天气也派出去查了')
  })
  await t.test('答完非审批卡后模型出错，仍报告已提交', async (sub) => {
    const h = await two(sub)
    let step = 0
    h.hooks.model = async () => {
      if (step++) throw new Error('boom')
      return { content: '', toolCalls: [h.toolCall(0, '0:不办', '甲不办，再帮我看看乙')] }
    }
    await h.say('web', '甲不办，再帮我看看乙')
    assert.equal(h.reply(), '已提交答复：整理甲\n其余内容本轮处理失败，请查看任务进展。')
  })
  await t.test('非审批卡之后可以答一张审批卡，审批之后不能再答', async (sub) => {
    const h = cardHarness(sub)
    await h.add('proposal')
    await h.add('approval')
    await h.add('proposal')
    const said = '整理甲不办，发布同意，整理丙也不办'
    const results = h.model([h.toolCall(0, '0:不办', said), h.toolCall(1, '1:同意', said), h.toolCall(2, '2:不办', said)])
    await h.say('web', said)
    assert.deepEqual(h.picked(), ['0:不办', '1:同意'])
    assert.match(results[2].error, /工具未开启/)
    assert.equal(h.approvals.length, 1)
    assert.equal(h.reply(), '已提交答复：整理甲\n已提交答复：整理乙')
  })
})

test('建议卡“去办”重复、竞答、失败都只派一次', async (t) => {
  async function gate(sub) {
    const h = cardHarness(sub)
    await h.add('proposal')
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    const send = h.p.send
    h.p.send = async (args) => {
      entered.resolve()
      await release.promise
      return send(args)
    }
    return { h, entered, release }
  }
  await t.test('控制台先到，模型后到', async (sub) => {
    const { h, entered, release } = await gate(sub)
    const first = h.a.ledger.answer(h.cards()[0].id, { decision: '去办' })
    await entered.promise
    const voice = await h.call()
    await voice.heard('去办吧')
    assert.match(await voice.decide('去办吧', { choices: ['去办'] }), /已处理/)
    release.resolve()
    await first
    assert.equal(h.sends.length, 1)
  })
  await t.test('模型先到，控制台与短句后到', async (sub) => {
    const { h, entered, release } = await gate(sub)
    h.model([h.toolCall(0, '0:去办', '去办吧'), h.toolCall(0, '0:去办', '去办吧', 'again')])
    h.a.turn('去办吧')
    await entered.promise
    await assert.rejects(h.a.ledger.answer(h.cards()[0].id, { decision: '去办' }), /已答或不存在/)
    release.resolve()
    await h.a.idle()
    h.hooks.model = null
    await h.say('web', '答复 ' + h.code() + ' 去办')
    assert.match(h.reply(), /已处理/)
    assert.equal(h.sends.length, 1)
  })
  await t.test('派发失败不重放，不说成功', async (sub) => {
    const h = cardHarness(sub)
    await h.add('proposal')
    h.p.config.maxRunning = 0
    const results = h.model([h.toolCall(0, '0:去办', '去办吧'), h.toolCall(0, '0:去办', '去办吧', 'again')], '已经派出去了')
    await h.say('web', '去办吧')
    assert.match(results[0].error, /答复执行失败/)
    assert.match(results[1].error, /已处理/)
    assert.equal(h.sends.length, 0)
    assert.equal(h.reply(), '答复执行失败，未自动重试\n其他说明（答复结果以上面为准）：已经派出去了')
  })
  await t.test('派发结果不明也只发一次，留待核对', async (sub) => {
    const h = cardHarness(sub)
    await h.add('proposal')
    let calls = 0
    h.p.send = async () => {
      calls++
      throw new Error('offline')
    }
    h.model([h.toolCall(0, '0:去办', '去办吧'), h.toolCall(0, '0:去办', '去办吧', 'again')])
    await h.say('web', '去办吧')
    h.hooks.model = null
    await h.say('web', '去办吧')
    assert.equal(calls, 1)
    assert.equal(h.a.ledger.pendingVerification().length, 1)
  })
})

test('语音：接通时已有和通话中新出现的建议卡都让模型知道，一句话可以答几张', async (t) => {
  const h = cardHarness(t)
  await h.add('proposal', '清理旧待办')
  const instructions = []
  const open = h.voice.command.bind(h.voice)
  h.voice.command = async (method, ...rest) => {
    const result = await open(method, ...rest)
    if (method === 'assistant.voice.open') instructions.push(result.instructions)
    return result
  }
  const voice = await h.call()
  assert.match(instructions[0], new RegExp(`## 待决策卡（卡号不要念出）\\n- 卡号 ${h.code()}：清理旧待办。.*选项：去办、不办`))
  const board = async () => (await h.voice.command('assistant.voice.board', { callId: voice.callId() }, 'operator')).works
  assert.equal((await board())[0].pendingAction.kind, 'proposal')
  await voice.tick()
  assert.equal(voice.notes().length, 0)
  await h.add('proposal', '归档旧记录')
  await voice.tick()
  const [note] = voice.notes()
  assert.match(note, /有一条建议「归档旧记录」等用户决定/)
  assert.ok(note.includes(h.code(1)))
  await voice.heard('都不办')
  await voice.decide('都不办', { choices: ['不办'] })
  await voice.turnComplete()
  await voice.decide('都不办', { card: 1, choices: ['不办'] })
  assert.deepEqual(h.picked(), ['0:不办', '1:不办'])
  assert.equal(h.sends.length, 0)
})
