import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { messageIdTimestampMs, pruneRecentMessages, RECENT_MESSAGE_LIMIT, resolveFromRecent } from '../../../packages/channel/channel-wechat/lib/quote.js'

const NOW = Date.parse('2026-11-15T15:40:00.000Z')
const idAt = (ms) => String((BigInt(ms) << 22n) | 7n)

describe('wechat-quote', () => {
  it('从 64 位消息 ID 解出毫秒时间；不像的 ID 返回 null', () => {
    assert.equal(messageIdTimestampMs(idAt(NOW - 1000), NOW), NOW - 1000)
    assert.equal(messageIdTimestampMs('dsh-bot-abc', NOW), null)
    assert.equal(messageIdTimestampMs('123', NOW), null)
  })

  it('按 ID 精确匹配优先于时间', () => {
    const list = [
      { dir: 'out', ids: ['a'], text: '甲', at: NOW - 5000, until: NOW - 4000 },
      { dir: 'in', ids: ['b'], text: '乙', at: NOW - 5000 },
    ]
    assert.deepEqual(resolveFromRecent(list, { messageId: 'b' }, NOW), { text: '乙', dir: 'in', by: 'id' })
  })

  it('时间窗里收发各一条时取发出的；两条发出则不确定返回 null', () => {
    const t = NOW - 60_000
    const one = [
      { dir: 'in', ids: [], text: '问', at: t - 3000 },
      { dir: 'out', ids: [], text: '答', at: t, until: t + 200 },
    ]
    assert.equal(resolveFromRecent(one, { messageId: idAt(t + 1000) }, NOW).text, '答')
    const two = [...one, { dir: 'out', ids: [], text: '答二', at: t + 300, until: t + 400 }]
    assert.equal(resolveFromRecent(two, { messageId: idAt(t + 1000) }, NOW), null)
  })

  it('过期和超量的记录被清掉', () => {
    const old = { dir: 'out', ids: [], text: '旧', at: NOW - 31 * 86_400_000 }
    const many = Array.from({ length: RECENT_MESSAGE_LIMIT + 5 }, (_, i) => ({ dir: 'out', ids: [], text: `m${i}`, at: NOW - 1000 + i }))
    const pruned = pruneRecentMessages([old, ...many], NOW)
    assert.equal(pruned.length, RECENT_MESSAGE_LIMIT)
    assert.equal(pruned[0].text, 'm5')
  })
})
