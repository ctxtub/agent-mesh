// provenance: synthetic — 四个审批入口与控制台各说一句话会不会提交；假模型不代表真实模型的理解能力。
import assert from 'node:assert/strict'
import test from 'node:test'
import { intents } from './fixtures/approval-intents.mjs'
import { differs, ENTRIES, outcome } from './helpers/approval-run.mjs'

test('意图集覆盖十个类别，每类至少三条', () => {
  const count = Object.groupBy(intents, (c) => c.cat)
  assert.deepEqual(Object.keys(count), ['明确同意', '明确拒绝', '提问', '引用', '假设', '附条件', '撤回', '多卡歧义', '过期', '缺字幕'])
  for (const list of Object.values(count)) assert.ok(list.length >= 3)
  assert.equal(new Set(intents.map((c) => c.id)).size, intents.length)
})

for (const c of intents) {
  test(`意图 ${c.id} ${c.cat}：${c.text}`, async (t) => {
    const now = {}
    for (const entry of ENTRIES) now[entry] = await outcome(t, c, entry)
    assert.deepEqual(now, c.now)
    // 个人对话里的后台卡与飞书会话里的卡同一套判定。
    assert.equal(await outcome(t, c, 'direct'), c.now.feishu)
    assert.deepEqual(
      ENTRIES.filter((e) => differs(c, e, now[e])),
      c.differs,
    )
  })
}
