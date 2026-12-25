// provenance: synthetic — 内存通知桶与注入时钟。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { AssistantInbox } from '../packages/assistant/assistant/lib/inbox.js'
import { recordPorts } from './helpers/record-ports.mjs'

test('收件箱起点、渠道、前缀、失败保留两次、过目和清理', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let now = Date.parse('2026-12-19T01:00:00Z')
  const at = new Date(now).toISOString()
  const inbox = new AssistantInbox({ ...recordPorts(store), now: () => now, config: { patrol: { timeZone: 'Asia/Shanghai' } } })
  const tools = inbox.tools()
  const list = (all = false) => tools.get('inbox_list').run(JSON.stringify({ all }))
  const read = (id) => tools.get('inbox_read').run(JSON.stringify({ id }))
  const put = (id, channels, created = at) =>
    store.put('automation-notices', id, { id, channels, created, title: id.slice(0, 2), source: '测试', urgency: 'normal', text: '全文', status: 'acked' })
  const id = 'abcd1234567890'
  put(id, { inbox: 'sent' })
  put('ax', { inbox: 'failed' })
  put('bb', { inbox: 'not_requested' })
  put('cc', {})
  put('dd', { inbox: 'sent' }, new Date(now - 1).toISOString())
  assert.equal(await list(), '收件箱是空的')
  store.put('assistant-patrol', 'state', { inboxSince: at })
  assert.equal(inbox.entries().length, 2)
  assert.match(await list(), /abcd12345678$/m)
  assert.match(await read('a'), /不唯一/)
  assert.match(await read('abc'), /全文/)
  assert.match(await read('dd'), /全文/, '巡查启用之前的也能按编号读')
  assert.match(await read('bb'), /找不到/)
  const failures = [{ tool: 'todo_add', reason: '容量' }]
  for (let count = 1; count <= 2; count++) {
    inbox.finish([id], at, 'r', failures)
    assert.deepEqual(store.get('assistant-inbox', id), { retry: { count, failures } })
    assert.match(await list(), /abcd/)
  }
  inbox.finish([id], at, 'r', failures)
  assert.doesNotMatch(await list(), /abcd/)
  assert.match(await list(true), /abcd/)
  assert.match(await read('abc'), /过目轮次：r/)
  assert.equal(store.get('automation-notices', id).status, 'acked')
  now += 8 * 86400000
  assert.equal(await list(true), '收件箱是空的')
  store.del('automation-notices', id)
  inbox.prune()
  assert.equal(store.get('assistant-inbox', id), undefined)
})
