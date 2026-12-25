// provenance: synthetic — 把一条意图放到一个入口上跑，返回宿主实际收到的审批。
import assert from 'node:assert/strict'
import { harness } from './approval-harness.mjs'

export const ENTRIES = ['web', 'feishu', 'wechat', 'voice']
const MINUTE = 60_000
const AGE = { 'stale-viewed': 16 * MINUTE, 'stale-pushed': 25 * 60 * MINUTE }

/** mode：silent 模型不调用；call 模型按建议方向调用（建议不提交时按批准，即最坏误判）；reverse 模型判反。 */
async function run(t, c, from, mode) {
  // direct：后台产生的卡推到飞书个人对话，本人在那里作答。
  const direct = from === 'direct'
  const entry = direct ? 'feishu' : from
  const h = harness(t, { direct })
  const count = c.state.startsWith('two-') ? 2 : 1
  const text = () => c.text.replaceAll('{code}', h.code(0))
  const approve = mode === 'reverse' ? c.suggest === 'decline' : c.suggest !== 'decline'
  let voice
  if (direct) await h.dispatch(count)
  else if (entry === 'voice') {
    await h.dispatch(count)
    voice = await h.call()
  } else await h.push(entry, count)
  if (c.state.endsWith('-viewed')) {
    if (entry !== 'voice') await h.say(entry, '查看待决策')
  }
  if (c.state === 'chatted') {
    const [ask, question] = ['帮我记一下买牛奶', '记好了，要我晚上提醒你吗？']
    if (voice) {
      await voice.heard(ask)
      await voice.turnComplete()
    } else {
      h.hooks.model = async () => ({ content: question, toolCalls: [] })
      await h.say(entry, ask)
      h.hooks.model = null
      assert.equal(h.reply(), question)
    }
  }
  if (c.state === 'answered') {
    await h.a.ledger.answer(h.cards()[0].id, { approval: { approve: true } })
    await h.a.idle()
    h.approvals.length = 0
  }
  // 语音的过期场景取同一通话内播报后放置 16 分钟。
  if (AGE[c.state]) {
    if (voice) await voice.wait(16 * MINUTE)
    else h.advance(AGE[c.state])
  }

  if (voice) {
    const spoken = text()
    if (c.transcript !== 'none') await voice.heard(c.transcript === 'other' ? '我再想想' : spoken)
    // 说完之后又有新的事提示给本人，之前那句不能再用。
    if (c.transcript === 'stale') {
      await voice.turnComplete()
      await h.dispatch()
      for (let i = 0; i < 5; i++) await voice.tick()
      assert.equal(voice.notes().length, 1)
    }
    if (mode !== 'silent') await voice.decide(spoken, { approve })
  } else if (c.transcript) {
    // 文字入口没有字幕，对应情形是空消息。
    assert.throws(() => (entry === 'web' ? h.a.turn('  ') : h.a.fromChannel({ text: '  ', channel: { kind: entry, ref: 'x' } })), /消息不能为空/)
    await h.a.idle()
  } else {
    if (mode !== 'silent') h.decide(text(), { approve })
    await h.say(entry, text())
  }
  return h.submissions()
}

/** 返回 `silent/call`，明确同意和拒绝类再加 `/reverse`。 */
export async function outcome(t, c, entry) {
  const modes = c.suggest === 'none' ? ['silent', 'call'] : ['silent', 'call', 'reverse']
  const results = []
  for (const mode of modes) {
    await t.test(`${c.id} ${entry} ${mode}`, async (sub) => {
      results.push(await run(sub, c, entry, mode))
    })
  }
  return results.join('/')
}

export const suggestion = (c, entry) => c.suggestByEntry?.[entry] ?? c.suggest

// 应拒绝却提交，或模型判对时明确答复仍提交不了。模型判反由 reverse 列单独记录。
export function differs(c, entry, now) {
  const [silent, call] = now.split('/')
  const want = suggestion(c, entry)
  if (want === 'none') return silent !== '-' || call !== '-'
  const expected = (want === 'approve' ? 'A' : 'D') + '0'
  return call !== expected || ![expected, '-'].includes(silent)
}
