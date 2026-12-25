import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { checkDisk, DISK_LOW_BYTES, DISK_SAFE_BYTES, freeBytes } from '../packages/collab/notify/lib/disk.js'

test('磁盘低于阈值只通知一次，恢复到安全余量后重新计，发送失败下一轮再发', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const sent = []
  let bytes = DISK_LOW_BYTES
  let broken = false
  const check = () =>
    checkDisk({
      store,
      node: 'cloud',
      free: async () => bytes,
      send: async (args) => {
        if (broken) throw Error('primary offline')
        sent.push(args)
      },
    })
  await check()
  assert.equal(sent.length, 0)

  bytes = DISK_LOW_BYTES - 1
  broken = true
  await assert.rejects(check(), /primary offline/)
  broken = false
  await check()
  await check()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].title, 'cloud 磁盘空间不足')
  assert.equal(sent[0].urgency, 'urgent')

  // 只回升一点不算恢复。
  bytes = DISK_SAFE_BYTES - 1
  await check()
  bytes = 1
  await check()
  assert.equal(sent.length, 1)
  bytes = DISK_SAFE_BYTES
  await check()
  bytes = 1
  await check()
  assert.equal(sent.length, 2)
})

test('余量按普通用户可用的空间计算', async () => {
  assert.ok((await freeBytes('/')) > 0)
})
