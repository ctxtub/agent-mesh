import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { wechatState } from '../../../packages/channel/channel-wechat/lib/state.js'
import { createWechatStore } from '../../../packages/channel/channel-wechat/lib/store.js'

const empty = { getUpdatesBuf: '', contextToken: '', seenMessageIds: [], lastInboundAt: null }

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-wechat-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'channels')
  const errors = []
  const open = () => createWechatStore(dir, (error) => errors.push(error.message))
  return { dir, errors, open, path: join(dir, 'wechat.json') }
}

test('只留四项状态和最近 500 个有效 ID，忽略其余字段', () => {
  const seenMessageIds = Array.from({ length: 550 }, (_, i) => String(i))
  const json = Object.freeze({
    accountId: 'a',
    ownerUserId: 'u',
    botId: 'b',
    baseUrl: 'https://x.weixin.qq.com/',
    token: 'SECRET',
    heldBroadcasts: { count: 1 },
    contextToken: 'ctx',
    getUpdatesBuf: 'buf',
    lastInboundAt: 0,
    seenMessageIds: [...seenMessageIds, null, '', 1],
  })
  assert.deepEqual(wechatState(json), { getUpdatesBuf: 'buf', contextToken: 'ctx', lastInboundAt: 0, seenMessageIds: seenMessageIds.slice(50) })
  for (const invalid of [
    null,
    [],
    42,
    { getUpdatesBuf: 4, contextToken: [], lastInboundAt: '5', seenMessageIds: 'a' },
    { lastInboundAt: -1 },
    { lastInboundAt: Infinity },
  ]) {
    assert.deepEqual(wechatState(invalid), empty)
  }
})

test('缺失文件降级，状态原子更新后目录 0700、文件 0600，重新打开读到游标', async (t) => {
  const { dir, errors, open, path } = setup(t)
  const store = open()
  assert.deepEqual(store.state, empty)
  await store.update({ getUpdatesBuf: 'new', token: 'SECRET' })
  await store.update({ contextToken: 'next' })
  assert.deepEqual(open().state, { ...empty, getUpdatesBuf: 'new', contextToken: 'next' })
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir), ['wechat.json'])
  assert.doesNotMatch(readFileSync(path, 'utf8'), /SECRET/)
  assert.deepEqual(errors, [])
  writeFileSync(path, '{not json SECRET')
  assert.deepEqual(open().state, empty)
  assert.equal(errors.length, 1)
  assert.doesNotMatch(errors.join(''), /SECRET/)
})

test('写失败时游标不推进', async (t) => {
  const { dir, open } = setup(t)
  const store = open()
  writeFileSync(dir, 'blocker')
  await assert.rejects(store.update({ getUpdatesBuf: 'new' }), /状态写入失败/)
  assert.deepEqual(store.state, empty)
})
