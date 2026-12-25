// provenance: synthetic — 内存 KV 与固定时钟。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { applyQuietShift, defaultRemindAt, Memo, nextReminder, parseLocalTime } from '../packages/assistant/assistant/lib/memo.js'

const at = (time, day = 19) => Date.parse(`2026-12-${day}T${time}+08:00`)
const now = at('09:00')
function fixture(t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const memo = new Memo({ store, now: () => now, env: () => ({ tz: 'Asia/Shanghai', slots: ['08:30', '13:00'], quietHours: '22:00-08:30' }) })
  const tools = memo.tools('backflow')
  return { store, memo, tools, run: (name, args = {}) => tools.get(name).run(JSON.stringify(args)) }
}
test('本地日期、偏移、默认与夜间提醒', () => {
  assert.equal(parseLocalTime('2026-12-19 09:00'), now)
  assert.equal(parseLocalTime('2026-12-19'), at('23:59:59'))
  assert.equal(parseLocalTime('2026-12-19T02:00:00+01:00'), now)
  assert.throws(() => parseLocalTime('2026-02-30'))
  assert.equal(defaultRemindAt({ now, dueMs: at('20:00') }), at('19:00'))
  assert.equal(defaultRemindAt({ now }), at('14:00'))
  assert.deepEqual(applyQuietShift(at('23:01')), { at: at('09:00', 20), shifted: true })
  assert.deepEqual(applyQuietShift(at('23:01'), { urgency: 'urgent' }), { at: at('23:01'), shifted: false })
})
test('退避和 D1 合并', () => {
  for (const [firstAt, sequence] of [
    [now, [at('14:00'), 20, 22, 26]],
    [at('23:00'), [20, 22, 26]],
  ]) {
    sequence.forEach((x, i) =>
      assert.deepEqual(nextReminder({ firstAt, count: i + 1, now }), { at: x < 32 ? at('09:00', x) : x, final: i === sequence.length - 1 }),
    )
    assert.equal(nextReminder({ firstAt, count: sequence.length + 1, now }), null)
  }
})
test('八个工具、截断、关闭和删除', async (t) => {
  const { memo, tools, run } = fixture(t)
  assert.equal(memo.render(now), '')
  assert.match(tools.get('todo_add').schema.function.description, /8:30\/13 点.*22:00–8:30/)
  assert.ok((await run('todo_add')).error)
  assert.match(await run('todo_add', { title: '测试', detail: '文'.repeat(501) }), /截掉末尾 1 字/)
  await run('note_add', { title: '便签' })
  const data = memo.read(),
    id = data.todos[0].id,
    n = data.notes[0].id
  assert.equal(data.todos[0].createdIn, 'backflow')
  assert.match(await run('todo_read', { id }), /文{500}/)
  assert.match(await run('note_read', { id: n }), /便签/)
  assert.match(await run('todo_update', { id, status: 'done' }), /已关掉/)
  assert.match(await run('note_update', { id: n, status: 'removed' }), /已删掉/)
  assert.match(await run('todo_list'), /没有/)
  assert.match(await run('note_list'), /没有/)
  assert.equal(memo.render(now), '')
})
test('容量与摘要上限', async (t) => {
  const { memo, run } = fixture(t)
  for (const [kind, max] of [
    ['todo', 50],
    ['note', 30],
  ]) {
    for (let i = 0; i < max; i++) assert.equal(typeof (await run(kind + '_add', { title: '字'.repeat(60) })), 'string')
    assert.match((await run(kind + '_add', { title: '满' })).error, /已有/)
  }
  assert.ok([...memo.render(now)].length <= 2000)
  assert.match(memo.render(now), /todo_list/)
})
test('两桶分别清理 90 天和 300 条', async (t) => {
  const { store, memo, run } = fixture(t)
  await run('todo_add', { title: '保留' })
  await run('note_add', { title: '保留' })
  const data = memo.read()
  for (const kind of ['todos', 'notes']) {
    const [base] = data[kind]
    for (let i = 0; i < 302; i++) {
      const stamp = new Date(now - (i === 0 ? 91 * 86400000 : 302 - i)).toISOString()
      const id = `${kind[0]}-${i}`
      store.put(`assistant-${kind}`, id, { ...base, id, ...(kind === 'todos' ? { status: 'done', closedAt: stamp } : { expiresAt: stamp }) })
    }
  }
  assert.equal(memo.prune(now), 4)
  for (const rows of [memo.read().todos, memo.read().notes]) {
    assert.equal(rows.length, 301)
    assert.ok(!rows.some((x) => /^[tn]-[01]$/.test(x.id)))
  }
})
