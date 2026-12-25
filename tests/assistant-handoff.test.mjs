// provenance: synthetic — 脚本化大脑；能力清单、验收说明随结果送达、依据解析和只补一次。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { capabilityText } from '../packages/assistant/assistant/lib/capabilities.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { acceptanceOf } from '../packages/assistant/assistant/lib/work.js'
import { validateAutomation } from './config.mjs'
import { assistantHost } from './helpers/assistant-host.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const call = (name, args = {}) => ({ content: '', toolCalls: [{ id: 'one', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const say = (content) => ({ content, toolCalls: [] })
const WX = { kind: 'wechat', ref: 'owner' }

function fixture(t, extra = {}) {
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-24T10:00:00+08:00') }
  const sent = []
  const seen = []
  const replies = []
  const logs = []
  const a = new Assistant({
    ...recordPorts(store),
    stateDir: tmpRoot(),
    brain: createScriptedBrain(async (messages) => {
      seen.push(structuredClone(messages))
      return replies.shift() ?? say('好的')
    }),
    signal: new AbortController().signal,
    now: () => clock.now,
    report: (e) => logs.push(['error', String(e)]),
    log: (...args) => logs.push(args),
    config: validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant,
    send: async (args) => {
      sent.push(args)
      return { delegationRef: `delegation:d${sent.length}`, conversation: 'c1', target: { nodeId: 'mac', agentId: 'dsh' }, disposition: 'pending' }
    },
    get: async () => ({ disposition: 'pending' }),
    steps: async () => ({ steps: [] }),
    ack() {},
    ...extra,
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  return {
    a,
    clock,
    sent,
    seen,
    replies,
    logs,
    done(id, text) {
      const w = a.ledger.work(id)
      a.ledger.observe(w, {
        delegationRef: w.delegationRef,
        disposition: 'completed',
        task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text }] }] },
      })
    },
    /** 跑一轮任务进展，返回模型看到的条目。 */
    async progress() {
      await a.tick()
      await a.idle()
      return JSON.parse(
        seen
          .at(-1)
          .find((m) => m.role === 'user')
          .content.split('</turnState>\n\n')[1],
      ).items
    },
  }
}

test('能力清单：每项一句话，按名字排，和库的更新顺序无关，超长截断，放不下的仍列名字', () => {
  const skills = [
    { name: 'obsidian', description: '查笔记，\n写笔记' },
    { name: 'apple-apps', description: '日历和提醒' },
  ]
  const mcps = [{ name: 'gmail', description: '只读邮件' }]
  const text = capabilityText({ skills, mcps })
  assert.match(text, /技能：\n- apple-apps：日历和提醒\n- obsidian：查笔记， 写笔记\nMCP：\n- gmail：只读邮件\n<\/capabilities>$/)
  assert.equal(text, capabilityText({ skills: skills.toReversed(), mcps }))
  assert.equal(capabilityText({ skills: [], mcps: [] }), '')
  const many = Array.from({ length: 100 }, (_, i) => ({ name: `s${String(i).padStart(3, '0')}`, description: '长'.repeat(500) }))
  const long = capabilityText({ skills: many, mcps: [{ name: 'last' }] })
  assert.ok(long.length < 10_000)
  assert.match(long, /- s000：长{200}…\n/)
  assert.match(long, /- s099\nMCP：\n- last\n/)
})

test('能力清单：每轮现取放进系统提示，读不到照常回复，并说明不等于没有能力', async (t) => {
  let library = async () => ({ skills: [{ name: 'apple-apps', description: '日历' }], mcps: [] })
  const f = fixture(t, { library: () => library() })
  f.a.turn('你好')
  await f.a.idle()
  assert.match(f.seen[0][0].content, /<capabilities>[\s\S]*- apple-apps：日历/)
  assert.doesNotMatch(f.seen[0][1].content, /capabilities/, '不写进会话历史')
  library = async () => {
    throw new Error('库读不出来')
  }
  f.a.turn('再来')
  await f.a.idle()
  assert.match(f.seen[1][0].content, /能力清单这次没有读到，不表示没有能力/)
  assert.equal(f.a.view().conversation.turns.at(-1).reply, '好的')
  assert.deepEqual(f.logs.at(-2).slice(0, 2), ['warn', '能力清单'])
})

test('能力清单：装配后取自真实的共享技能库', async (t) => {
  let system
  const brain = createScriptedBrain(async ([first]) => {
    system = first.content
    return say('好的')
  })
  const f = await assistantHost(t, { brain })
  await f.call('skill.update', { name: 'demo-skill', text: '---\nname: demo-skill\ndescription: 查示例数据\n---\n正文不给助理\n' })
  await f.call('assistant.turn', { text: '你好' })
  await f.idle()
  assert.match(system, /- demo-skill：查示例数据/)
  assert.doesNotMatch(system, /正文不给助理/)
})

test('任务进展：带上当时的说明和依据，缺依据时原任务补一次，不来回派，用户续派后重新算', async (t) => {
  const f = fixture(t)
  const w = await f.a.ledger.dispatch('明天的安排', '查明天的日程。\n验收：包含生日和重复日程', undefined, true, undefined, 'user', WX)
  f.done(w.id, '明天没有安排\n结论：明天没有安排')
  f.replies.push(call('work_message', { id: w.id, text: '补查生日和重复日程，写明查了哪些日历' }), say('先看到没有安排，生日还在核对'))
  const [first] = await f.progress()
  assert.equal(first.brief, '查明天的日程。\n验收：包含生日和重复日程')
  assert.equal(first.evidence, '没有写依据')
  assert.equal(first.text, '明天没有安排')
  assert.equal(f.sent.length, 2)
  assert.equal(f.sent[1].conversation, 'c1')
  assert.deepEqual(f.a.ledger.work(w.id).channel, WX, '补查时仍记得来自哪个渠道')

  f.done(w.id, '**依据：** 查了全部日历\n提醒事项没查到\n**结论：** 有一个生日')
  f.replies.push(call('work_message', { id: w.id, text: '再补' }), say('有一个生日'))
  const [second] = await f.progress()
  assert.equal(second.evidence, '查了全部日历\n提醒事项没查到')
  assert.match(second.followUp, /^续派：补查生日和重复日程/)
  assert.equal(second.text, '有一个生日')
  assert.equal(f.sent.length, 2, '任务进展里只补一次')
  assert.match(f.seen.at(-1).at(-1).content, /已经让这个任务补过一次/)

  // 公开视图不带内部字段。
  const { card } = f.a.view().conversation.turns.at(-1)
  assert.deepEqual(Object.keys(card.items[0]).sort(), ['text', 'title', 'workId'])

  await f.a.ledger.dispatch(w.title, '用户又问了', f.a.ledger.work(w.id), true)
  assert.equal(f.a.ledger.work(w.id).supplemented, false)
})

test('约了复查的结果被要求补查：补来的结果照常回报，摘要只取结论，用户的补充不被复查文字盖掉', async (t) => {
  const f = fixture(t)
  const w = await f.a.ledger.dispatch('盯构建', '看结果\n验收：看测试有没有全过')
  await f.a.ledger.dispatch(w.title, '只看主分支', f.a.ledger.work(w.id), true, undefined, 'user', WX)
  const long = '看了构建页。'.repeat(40)
  f.done(w.id, `依据：${long}\n结论：在跑\n复查：30｜看构建`)
  const [event] = f.a.ledger.work(w.id).events
  assert.equal(event.evidence, long)
  assert.match(event.text, /^在跑\n/)
  assert.equal(f.a.ledger.summary().running[0].conclusion, '在跑')
  f.replies.push(call('work_message', { id: w.id, text: '补查测试' }), say('构建在跑，测试还没核对'))
  await f.progress()
  f.done(w.id, '依据：测试全过\n结论：测试过了，还在部署\n复查：10｜看部署')
  const [supplied] = await f.progress()
  assert.match(supplied.text, /^测试过了，还在部署\n/, '第一次约过复查，补来的结果也要回报')
  assert.match(supplied.followUp, /补查测试/)

  await f.a.ledger.dispatch(w.title, '也看一下预发', f.a.ledger.work(w.id), true, undefined, 'user', WX)
  f.done(w.id, '依据：看了\n结论：在跑\n复查：10｜看部署')
  f.clock.now += 600_000
  await f.a.ledger.check(false)
  f.done(w.id, '依据：看了\n结论：好了')
  const items = await f.progress()
  assert.equal(items.at(-1).followUp, '续派：也看一下预发')
})

test('验收要求单独填，并到任务说明末尾；没填的原样派出', async (t) => {
  const f = fixture(t)
  f.replies.push(call('work_create', { title: '查日程', brief: '查明天的日程', acceptance: '查全部日历，包含生日' }), say('在查'))
  f.a.turn('明天有什么安排')
  await f.a.idle()
  assert.ok(f.sent[0].text.endsWith('\n查明天的日程\n验收：查全部日历，包含生日'))
  f.replies.push(call('work_create', { title: '查天气', brief: '查北京气温' }), say('在查'))
  f.a.turn('北京多少度')
  await f.a.idle()
  assert.ok(f.sent[1].text.endsWith('\n查北京气温'))
  const of = (title) => acceptanceOf(f.a.ledger.all().find((w) => w.title === title).brief)
  assert.deepEqual([of('查日程'), of('查天气')], ['查全部日历，包含生日', undefined])
  assert.equal(acceptanceOf('说明\n**验收：** 一\n二'), '一\n二')
})
