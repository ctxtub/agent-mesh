import assert from 'node:assert/strict'
import test from 'node:test'
import { budgetMark, OBSERVE_BYTE_BUDGET } from '@agent-mesh/host/paging'
import { bucketStates, S, stateBucket } from '@agent-mesh/kernel/a2a'
import { node } from './helpers.mjs'

// tasks 观察段服务端筛选（bucket / targetNode / targetAgent / since / q）。
const M = new Date(2026, 0, 15).getTime() // 本地「今天」零点
const NOW = M + 12 * 3600 * 1000
const iso = (ms) => new Date(ms).toISOString()
const userText = (text) => [{ role: 'ROLE_USER', parts: [{ text }] }]

// received 夹具：id → [wire 状态, agent, updated, prompt, source]
const RECEIVED = {
  'r-working': [S.WORKING, 'one', M + 1000, 'Build The Widget', { agentId: 'codex', alias: 'macbook', nodeId: 'mac-1' }],
  'r-input': [S.INPUT_REQUIRED, 'one', M + 2000, 'Need approval please', { agentId: null, alias: 'cloud', nodeId: 'cloud-1' }],
  'r-auth': [S.AUTH_REQUIRED, 'two', M + 3000, 'Login first', { agentId: 'codex', alias: 'macbook', nodeId: 'mac-1' }],
  'r-submitted': [S.SUBMITTED, 'two', M, 'Queued job', undefined],
  'r-failed': [S.FAILED, 'one', M - 3600 * 1000, 'Broken build', { agentId: 'claude', alias: 'cloud', nodeId: 'cloud-1' }],
  'r-rejected': [S.REJECTED, 'two', M - 2 * 3600 * 1000, 'Rejected thing', undefined],
  'r-completed': [S.COMPLETED, 'one', M + 4000, 'All done', undefined],
  'R-Canceled-UPPER': [S.CANCELED, 'two', M - 5 * 3600 * 1000, 'Stopped', undefined],
}

// delegated 夹具：id → [phase, task 状态, updated, prompt, target, source]
const T_BEE = { nodeId: 'bee-primary', alias: 'bee', agentId: 'codex' }
const T_MAC = { nodeId: 'mac-1', alias: 'macbook', agentId: 'claude' }
const DELEGATED = {
  'd-pending': ['dispatching', S.SUBMITTED, M + 1000, 'Delegate build widget', T_BEE, { agentId: 'orchestrator', alias: 'cloud', nodeId: 'cloud-1' }],
  'd-input': ['input-paused', S.INPUT_REQUIRED, M + 2000, 'Delegate needs input', T_MAC, undefined],
  'd-auth': ['auth-paused', S.AUTH_REQUIRED, M + 3000, 'Delegate needs auth', T_BEE, undefined],
  'd-error': ['error', S.FAILED, M - 3600 * 1000, 'Delegate exploded', T_MAC, undefined],
  'd-failed': ['settled', S.FAILED, M - 2 * 3600 * 1000, 'Delegate failed settle', T_BEE, undefined],
  'd-completed': ['settled', S.COMPLETED, M + 4000, 'Delegate completed', T_MAC, undefined],
  'D-Canceled': ['settled', S.CANCELED, M - 6 * 3600 * 1000, 'Delegate canceled', T_BEE, undefined],
}

function seed(mesh, { bigPrompt } = {}) {
  for (const [id, [state, agent, updated, prompt, source]] of Object.entries(RECEIVED)) {
    const task = {
      id,
      contextId: `ctx-${id}`,
      status: { state, timestamp: iso(updated) },
      history: userText(bigPrompt ?? prompt),
      ...(source ? { metadata: { mesh: { source } } } : {}),
    }
    mesh.store.createTask({ task, agent, owner: 'peer', binding: 'b' })
  }
  for (const [id, [phase, state, updated, prompt, target, source]] of Object.entries(DELEGATED)) {
    const task = { id: `rt-${id}`, contextId: `rctx-${id}`, status: { state, timestamp: iso(updated) }, history: userText(bigPrompt ?? prompt) }
    mesh.store.put('delegations', id, { id, created: updated - 1000, phase, conversation: `c-${id}`, task, target, ...(source ? { source } : {}) })
  }
}

const harness = async (t, opts) => {
  const mesh = await node(t)
  seed(mesh, opts)
  const read = (kind, params = {}) => mesh.host.observation.local('tasks', { kind, limit: 200, ...params })
  const ids = (page) => page.items.map((x) => x.id ?? x.delegationRef.replace('delegation:', ''))
  const sorted = (page) => ids(page).sort()
  return { mesh, read, ids, sorted }
}

const ALL_R = Object.keys(RECEIVED).sort()
const ALL_D = Object.keys(DELEGATED).sort()

test('tasks filter: 不传筛选参数时返回全部（total/items，无 nextOffset/nextCursor）', async (t) => {
  const { read, sorted } = await harness(t)
  const r = await read('received')
  const d = await read('delegated')
  assert.deepEqual(sorted(r), ALL_R)
  assert.deepEqual(sorted(d), ALL_D)
  assert.equal(r.total, ALL_R.length)
  assert.equal(d.total, ALL_D.length)
  for (const page of [r, d]) {
    assert.equal('nextOffset' in page, false)
    assert.equal('nextCursor' in page, false)
    assert.equal('truncated' in page, false)
  }
  assert.equal(r.kind, 'received')
  assert.equal(d.kind, 'delegated')
  // 既有 state 参数仍可单独使用
  assert.deepEqual(sorted(await read('received', { state: S.FAILED })), ['r-failed'])
  assert.deepEqual(sorted(await read('delegated', { state: 'failed' })), ['d-error', 'd-failed'])
})

test('tasks filter: bucket 四个取值，received 按任务状态、delegated 按 disposition', async (t) => {
  const { read, sorted } = await harness(t)
  assert.deepEqual(sorted(await read('received', { bucket: 'needsMe' })), ['r-auth', 'r-input'])
  assert.deepEqual(sorted(await read('received', { bucket: 'working' })), ['r-submitted', 'r-working'])
  assert.deepEqual(sorted(await read('received', { bucket: 'completed' })), ['r-completed'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'completed' })), ['d-completed'])
  assert.deepEqual(sorted(await read('received', { bucket: 'failed' })), ['r-failed', 'r-rejected'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'needsMe' })), ['d-auth', 'd-input'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'working' })), ['d-pending'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'failed' })), ['d-error', 'd-failed'])
  // total 是筛选后数量
  assert.equal((await read('received', { bucket: 'failed', limit: 1 })).total, 2)
  assert.equal((await read('delegated', { bucket: 'needsMe', limit: 1 })).total, 2)
})

test('tasks filter: targetAgent（received 的 agent 列，delegated 的 target.agentId）', async (t) => {
  const { read, sorted } = await harness(t)
  assert.deepEqual(sorted(await read('received', { targetAgent: 'two' })), ['R-Canceled-UPPER', 'r-auth', 'r-rejected', 'r-submitted'])
  assert.deepEqual(sorted(await read('received', { targetAgent: 'one' })), ['r-completed', 'r-failed', 'r-input', 'r-working'])
  assert.deepEqual(sorted(await read('delegated', { targetAgent: 'claude' })), ['d-completed', 'd-error', 'd-input'])
  assert.deepEqual(sorted(await read('delegated', { targetAgent: 'codex' })), ['D-Canceled', 'd-auth', 'd-failed', 'd-pending'])
  // received 的既有 agent 参数仍然有效；与 targetAgent 不同值时交集为空
  assert.deepEqual(sorted(await read('received', { agent: 'one' })), ['r-completed', 'r-failed', 'r-input', 'r-working'])
  assert.equal((await read('received', { agent: 'one', targetAgent: 'two' })).total, 0)
  assert.equal((await read('received', { agent: 'one', targetAgent: 'one' })).total, 4)
})

test('tasks filter: since 为闭区间下界（received 用 updated，delegated 用 delegationTime）', async (t) => {
  const { read, sorted } = await harness(t)
  assert.deepEqual(sorted(await read('received', { since: M })), ['r-auth', 'r-completed', 'r-input', 'r-submitted', 'r-working'])
  assert.deepEqual(sorted(await read('received', { since: M + 1 })), ['r-auth', 'r-completed', 'r-input', 'r-working'])
  assert.deepEqual(sorted(await read('received', { since: 0 })), ALL_R)
  assert.equal((await read('received', { since: M + 10 * 3600 * 1000 })).total, 0)
  assert.deepEqual(sorted(await read('delegated', { since: M })), ['d-auth', 'd-completed', 'd-input', 'd-pending'])
  assert.deepEqual(sorted(await read('delegated', { since: M + 2000 })), ['d-auth', 'd-completed', 'd-input'])
  assert.equal((await read('delegated', { since: M + 10 * 3600 * 1000 })).total, 0)
})

test('received tasks split at the same inclusive since and exclusive before boundary', async (t) => {
  const { read } = await harness(t)
  const recent = await read('received', { agent: 'two', since: M })
  const older = await read('received', { agent: 'two', before: M, limit: 1 })
  const all = await read('received', { agent: 'two' })
  assert.ok(recent.items.some(({ updated }) => Date.parse(updated) === M))
  assert.ok(older.items.every(({ updated }) => Date.parse(updated) < M))
  assert.equal(recent.total + older.total, all.total)
  const second = await read('received', { agent: 'two', before: M, limit: 1, offset: older.nextOffset })
  assert.notEqual(second.items[0].id, older.items[0].id)
  assert.equal((await read('received', { since: M, before: M })).total, 0)
})

test('tasks filter: targetNode 以 nodeId 或别名匹配；received 不匹配本节点返回空页', async (t) => {
  const { mesh, read, sorted } = await harness(t)
  // 本节点 nodeId=node-test、alias=test
  for (const name of ['node-test', 'test', mesh.config.nodeId ?? 'node-test']) assert.deepEqual(sorted(await read('received', { targetNode: name })), ALL_R)
  const other = await read('received', { targetNode: 'someone-else' })
  assert.deepEqual(other, { kind: 'received', total: 0, items: [] })
  assert.equal((await read('received', { targetNode: 'someone-else', bucket: 'working' })).total, 0)
  assert.deepEqual(sorted(await read('delegated', { targetNode: 'bee-primary' })), ['D-Canceled', 'd-auth', 'd-failed', 'd-pending'])
  assert.deepEqual(sorted(await read('delegated', { targetNode: 'bee' })), ['D-Canceled', 'd-auth', 'd-failed', 'd-pending'])
  assert.deepEqual(sorted(await read('delegated', { targetNode: 'mac-1' })), ['d-completed', 'd-error', 'd-input'])
  assert.deepEqual(sorted(await read('delegated', { targetNode: 'macbook' })), ['d-completed', 'd-error', 'd-input'])
  assert.equal((await read('delegated', { targetNode: 'nobody' })).total, 0)
})

test('tasks filter: q 命中各字段、不区分大小写、首尾空白忽略', async (t) => {
  const { mesh, read, sorted } = await harness(t)
  // received：首条用户消息 / 任务 ID / 来源 agent / 来源 alias / 来源 node / 目标 agent / 本节点名
  assert.deepEqual(sorted(await read('received', { q: 'widget' })), ['r-working'])
  assert.deepEqual(sorted(await read('received', { q: 'BUILD the' })), ['r-working'])
  assert.deepEqual(sorted(await read('received', { q: '  broken  ' })), ['r-failed'])
  assert.deepEqual(sorted(await read('received', { q: 'r-canceled-upper' })), ['R-Canceled-UPPER'])
  assert.deepEqual(sorted(await read('received', { q: 'CLAUDE' })), ['r-failed'])
  assert.deepEqual(sorted(await read('received', { q: 'macbook' })), ['r-auth', 'r-working'])
  assert.deepEqual(sorted(await read('received', { q: 'cloud-1' })), ['r-failed', 'r-input'])
  assert.deepEqual(sorted(await read('received', { q: 'two' })), ['R-Canceled-UPPER', 'r-auth', 'r-rejected', 'r-submitted'])
  assert.deepEqual(sorted(await read('received', { q: 'node-test' })), ALL_R) // 命中目标节点名 → 全部
  assert.deepEqual(sorted(await read('received', { q: 'TEST' })), ALL_R)
  // delegated：prompt / 任务 ID / 委派 ref / 来源 / 目标
  assert.deepEqual(sorted(await read('delegated', { q: 'EXPLODED' })), ['d-error'])
  assert.deepEqual(sorted(await read('delegated', { q: 'rt-d-input' })), ['d-input'])
  assert.deepEqual(sorted(await read('delegated', { q: 'delegation:d-auth' })), ['d-auth'])
  assert.deepEqual(sorted(await read('delegated', { q: 'ORCHESTRATOR' })), ['d-pending'])
  assert.deepEqual(sorted(await read('delegated', { q: 'cloud-1' })), ['d-pending'])
  assert.deepEqual(sorted(await read('delegated', { q: 'claude' })), ['d-completed', 'd-error', 'd-input'])
  assert.deepEqual(sorted(await read('delegated', { q: 'bee-primary' })), ['D-Canceled', 'd-auth', 'd-failed', 'd-pending'])
  assert.deepEqual(sorted(await read('delegated', { q: 'MACBOOK' })), ['d-completed', 'd-error', 'd-input'])
  // 无来源信息时回落 owner 作为发起方（与控制台一致）；本机 local:<hex> owner 不参与匹配
  assert.deepEqual(sorted(await read('received', { q: 'PEER' })), ['R-Canceled-UPPER', 'r-completed', 'r-rejected', 'r-submitted'])
  const hex = `local:${'ab12'.repeat(16)}`
  mesh.store.createTask({ task: { id: 'r-local', contextId: 'c', status: { state: S.WORKING, timestamp: iso(M) } }, agent: 'one', owner: hex, binding: 'b' })
  assert.deepEqual(sorted(await read('received', { q: 'ab12ab12' })), [])
  assert.deepEqual(sorted(await read('received', { q: 'r-local' })), ['r-local'])
  // delegated：来源缺少节点信息时来源节点即本节点（委派都从本节点发出）；有来源节点的按来源匹配
  assert.deepEqual(
    sorted(await read('delegated', { q: 'test' })),
    ALL_D.filter((id) => id !== 'd-pending'),
  )
  assert.deepEqual(sorted(await read('delegated', { q: 'cloud' })), ['d-pending'])
  // 全空白 q 视为无 q
  assert.deepEqual(sorted(await read('received', { q: '   ' })), [...ALL_R, 'r-local'].sort())
  assert.deepEqual(sorted(await read('delegated', { q: '   ' })), ALL_D)
})

test('tasks filter: 参数组合取交集；空结果形状；state 与 bucket 可叠加', async (t) => {
  const { read, sorted } = await harness(t)
  assert.deepEqual(sorted(await read('received', { bucket: 'failed', targetAgent: 'one', since: M - 2 * 3600 * 1000 })), ['r-failed'])
  assert.deepEqual(sorted(await read('received', { bucket: 'needsMe', targetAgent: 'two', q: 'login', since: M })), ['r-auth'])
  assert.deepEqual(sorted(await read('received', { bucket: 'working', q: 'queued', targetNode: 'test' })), ['r-submitted'])
  assert.equal((await read('received', { bucket: 'working', state: S.FAILED })).total, 0)
  assert.deepEqual(sorted(await read('received', { bucket: 'failed', state: S.REJECTED })), ['r-rejected'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'failed', targetAgent: 'claude' })), ['d-error'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'needsMe', targetNode: 'bee', since: M })), ['d-auth'])
  assert.deepEqual(sorted(await read('delegated', { bucket: 'working', q: 'build', targetNode: 'bee-primary', targetAgent: 'codex', since: M })), ['d-pending'])
  assert.deepEqual(sorted(await read('delegated', { state: 'failed', bucket: 'failed', q: 'settle' })), ['d-failed'])
  for (const params of [{ q: 'no-such-text' }, { bucket: 'needsMe', targetAgent: 'nobody' }, { since: Number.MAX_SAFE_INTEGER }]) {
    assert.deepEqual(await read('received', params), { kind: 'received', total: 0, items: [] })
    assert.deepEqual(await read('delegated', params), { kind: 'delegated', total: 0, items: [] })
  }
})

test('tasks filter: 分页 nextOffset 连续翻页不重不漏，total 为筛选后数量', async (t) => {
  const { read, ids } = await harness(t)
  const cases = [
    ['received', {}, ALL_R.length],
    ['received', { bucket: 'working' }, 2],
    ['received', { targetAgent: 'two' }, 4],
    ['received', { q: 'e' }, null],
    ['delegated', {}, ALL_D.length],
    ['delegated', { since: M }, 4],
    ['delegated', { targetNode: 'bee' }, 4],
  ]
  for (const [kind, filter, expected] of cases) {
    const full = await read(kind, filter)
    if (expected !== null) assert.equal(full.total, expected)
    assert.equal(full.total, full.items.length)
    const seen = []
    let offset = 0
    let guard = 0
    for (;;) {
      const page = await read(kind, { ...filter, limit: 3, offset })
      assert.equal(page.total, full.total)
      assert.ok(page.items.length <= 3)
      seen.push(...ids(page))
      if (page.nextOffset === undefined) break
      assert.equal(page.nextOffset, offset + page.items.length)
      assert.equal('nextCursor' in page, false) // 未被字节预算截断
      offset = page.nextOffset
      assert.ok(++guard < 20)
    }
    assert.deepEqual(seen, ids(full), `${kind} ${JSON.stringify(filter)}`)
    assert.equal(new Set(seen).size, seen.length)
  }
  // 末页之后：空页，无 nextOffset
  assert.deepEqual(await read('received', { offset: 100 }), { kind: 'received', total: ALL_R.length, items: [] })
  assert.deepEqual(await read('delegated', { bucket: 'failed', offset: 2 }), { kind: 'delegated', total: 2, items: [] })
})

test('tasks filter: 字节预算截断时 nextCursor 与 nextOffset 同值，筛选后翻页不重不漏', async (t) => {
  const { mesh, read, ids } = await harness(t, { bigPrompt: `Z${'合'.repeat(7000)}` })
  for (let i = 0; i < 100; i++) {
    // received 用调用方别名触发预算，delegated 用 error。
    const big = '合'.repeat(7000)
    const task = {
      id: `bulk-${String(i).padStart(3, '0')}`,
      contextId: 'c',
      status: { state: S.WORKING, timestamp: iso(M + 5000 + i), message: { parts: [{ text: big }] } },
      history: userText(`Z${big}`),
      metadata: { mesh: { source: { alias: big } } },
    }
    mesh.store.createTask({ task, agent: 'one', owner: 'peer', binding: 'b' })
    const id = `bulkd-${i}`
    mesh.store.put('delegations', id, { id, created: M + 5000 + i, phase: 'dispatching', task: { ...task, id: `rt-${id}` }, target: T_BEE, error: big })
  }
  for (const [kind, expected] of [
    ['received', 102],
    ['delegated', 101],
  ]) {
    const filter = { bucket: 'working', q: 'z' }
    const seen = []
    let offset = 0
    let truncatedPages = 0
    for (;;) {
      const page = await read(kind, { ...filter, offset })
      assert.equal(page.total, expected)
      if (page.truncated) {
        truncatedPages++
        assert.deepEqual(page.truncated, budgetMark(page.items.length))
        assert.equal(page.nextCursor, page.nextOffset)
        assert.equal(page.nextOffset, offset + page.items.length)
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= OBSERVE_BYTE_BUDGET + Buffer.byteLength(JSON.stringify(page.items[0])))
      } else {
        assert.equal('nextCursor' in page, false)
      }
      seen.push(...ids(page))
      if (page.nextOffset === undefined) break
      offset = page.nextOffset
    }
    assert.ok(truncatedPages > 0, `${kind} 应触发字节预算截断`)
    assert.equal(seen.length, expected)
    assert.equal(new Set(seen).size, expected)
  }
})

test('tasks filter: 参数校验（非法 bucket / q 过长或为空串 / since 非法 / targetNode、targetAgent 为空）→ -32602', async (t) => {
  const { read } = await harness(t)
  const bad = [
    { bucket: 'done' },
    { bucket: 'NEEDSME' },
    { bucket: '' },
    { bucket: 1 },
    { q: 'x'.repeat(257) },
    { q: '' },
    { q: 5 },
    { since: -1 },
    { since: 1.5 },
    { since: '100' },
    { since: Number.MAX_SAFE_INTEGER + 1 },
    { targetNode: '' },
    { targetNode: 'n'.repeat(129) },
    { targetAgent: '' },
    { targetAgent: 3 },
  ]
  for (const kind of ['received', 'delegated']) {
    for (const params of bad) {
      await assert.rejects(async () => read(kind, params), { code: -32602 }, `${kind} ${JSON.stringify(params)}`)
    }
    assert.equal((await read(kind, { q: 'x'.repeat(256) })).total, 0) // 边界值合法
    assert.equal((await read(kind, { since: 0 })).total > 0, true)
  }
  await assert.rejects(async () => read('other'), { code: -32602 })
})

test('tasks filter: 状态→bucket 映射认 wire 形态、短名与委派 disposition，其余不属于任何桶', () => {
  const expected = [
    ['needsMe', S.INPUT_REQUIRED, S.AUTH_REQUIRED, 'input-required', 'auth-required'],
    ['working', S.WORKING, S.SUBMITTED, 'working', 'submitted', 'pending', 'TASK_STATE_PENDING', null, undefined, ''],
    ['completed', S.COMPLETED, 'completed'],
    ['failed', S.FAILED, S.REJECTED, 'failed', 'rejected'],
    [null, S.CANCELED, 'canceled', 'cancelled', 'dispatching', 'uncertain', 'execution-unknown', 'paused', 'unknown-state'],
  ]
  for (const [bucket, ...states] of expected) for (const state of states) assert.equal(stateBucket(state), bucket, `state=${state}`)
  // wire 状态集合：SQL IN 列表与映射一致，四个桶不相交
  assert.deepEqual(bucketStates('needsMe').sort(), [S.AUTH_REQUIRED, S.INPUT_REQUIRED].sort())
  assert.deepEqual(bucketStates('working').sort(), [S.SUBMITTED, S.WORKING].sort())
  assert.deepEqual(bucketStates('completed'), [S.COMPLETED])
  assert.deepEqual(bucketStates('failed').sort(), [S.FAILED, S.REJECTED].sort())
})

test('received tasks project summaries while preserving the page shape and search', async (t) => {
  const mesh = await node(t)
  const longMessage = '结果'.repeat(130)
  const longPrompt = 'First prompt '.repeat(20)
  const tasks = [
    {
      id: 'large',
      contextId: 'ctx-large',
      status: { state: S.FAILED, timestamp: iso(NOW), message: { parts: [{ text: longMessage }] } },
      history: [
        { role: 'ROLE_USER', parts: [{ text: `  ${longPrompt}` }] },
        { role: 'assistant', parts: [{ text: 'x'.repeat(2 * 1024 * 1024) }] },
        { role: 'user', parts: [{ text: 'later prompt' }] },
      ],
      metadata: { mesh: { source: { alias: 'cloud' }, selectedModel: { id: 'test-model' } } },
    },
    {
      id: 'short',
      contextId: 'ctx-short',
      status: { state: S.COMPLETED, timestamp: iso(NOW - 1), message: { parts: [{ text: ' short\n' }] } },
      history: [{ role: 'user', text: ' legacy prompt ' }],
    },
  ]
  for (const task of tasks) mesh.store.createTask({ task, agent: 'one', owner: 'peer', binding: 'b' })
  const previousItems = tasks.map((task, index) => ({
    id: task.id,
    agent: 'one',
    owner: 'peer',
    contextId: task.contextId,
    state: task.status.state,
    updated: task.status.timestamp,
    status: task.status.state,
    message: index === 0 ? longMessage : ' short\n',
    prompt: index === 0 ? longPrompt.trim().slice(0, 200) : 'legacy prompt',
    caller: index === 0 ? { agentId: null, alias: 'cloud', nodeId: null } : null,
    model: index === 0 ? 'test-model' : null,
  }))
  const expected = previousItems.map((item) => ({ ...item, message: item.message.slice(0, 200) }))
  const parse = JSON.parse
  t.mock.method(JSON, 'parse', (input, ...args) => {
    assert.ok(String(input).length < 4096, 'taskPage must not parse the entire task or history')
    return parse(input, ...args)
  })
  try {
    assert.equal(
      JSON.stringify(await mesh.host.observation.local('tasks', { kind: 'received' })),
      JSON.stringify({ kind: 'received', total: 2, items: expected }),
    )
    assert.deepEqual(mesh.store.taskPage({ q: 'first prompt' }), { total: 1, items: [expected[0]] })
    assert.deepEqual(mesh.store.taskPage({ q: 'legacy prompt' }), { total: 1, items: [expected[1]] })
    assert.deepEqual(mesh.store.taskPage({ q: 'later prompt' }), { total: 0, items: [] })
  } finally {
    t.mock.restoreAll()
  }
})
