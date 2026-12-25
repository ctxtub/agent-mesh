// 控制台页面的缓存：先显示上次的内容再更新、内容没变不重传、登录过期、新版本接管后的刷新。
import assert from 'node:assert/strict'
import test from 'node:test'
import { canReload } from '../apps/web/src/app/pwa.js'
import { createTaskList, taskList } from '../apps/web/src/features/tasks/task-list.js'
import { nextPage, preloadTranscript, transcriptOf } from '../apps/web/src/features/tasks/transcripts.js'
import { api } from '../apps/web/src/lib/api.js'
import { chunkLoader, loadAhead } from '../apps/web/src/lib/lazy-route.js'
import { foregroundTracker, isLoading } from '../apps/web/src/lib/loading-bus.js'
import { createLocalResults, savedResult } from '../apps/web/src/lib/local-results.js'
import { openQuery, runQuery } from '../apps/web/src/lib/mesh-query.js'
import { holdPage, pageBusy } from '../apps/web/src/lib/page-busy.js'
import { pollJson } from '../apps/web/src/lib/request.js'
import { createRequestCache, requestCache, requestKey } from '../apps/web/src/lib/request-cache.js'
import { finishSignIn, RETURN_KEY, SIGN_IN_PARAM, signedIn, signInExpired, startSignIn } from '../apps/web/src/lib/sign-in.js'
import { taskQuery } from '../apps/web/src/model/scope.js'

const json = (body, headers = {}) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers } })

// ── 查询缓存 ──

test('请求缓存：放进去的旧结果先显示，下一次请求照常发出，不盖掉已经取到的', async () => {
  const cache = createRequestCache({ now: () => 5000 })
  cache.seed('a', ['旧'])
  assert.deepEqual(cache.peek('a'), ['旧'])
  assert.deepEqual(await cache.request('a', async () => []), [])
  cache.seed('a', ['旧'])
  assert.deepEqual(cache.peek('a'), [])
})

test('请求缓存：超出上限时丢掉最久没用的，在途和有人订阅的留下', async () => {
  const cache = createRequestCache({ max: 3 })
  cache.subscribe('watched', () => {})
  for (const key of ['a', 'b']) await cache.request(key, async () => [])
  await cache.request('a', async () => [])
  await cache.request('c', async () => [])
  assert.deepEqual(
    ['watched', 'a', 'b', 'c'].map((key) => Boolean(cache.status(key))),
    [true, true, false, true],
  )
})

test('有上次的内容时，更新不显示进度条', () => {
  const tracker = foregroundTracker()
  const { done } = tracker.enter('skills', { quiet: true })
  assert.equal(isLoading(), false)
  done()
  const other = tracker.enter('mcps')
  assert.equal(isLoading(), true)
  other.done()
  assert.equal(isLoading(), false)
})

test('反复查询：带上次的指纹去问，内容没变时返回同一个对象', async () => {
  const sent = []
  const replies = [json({ n: 1 }, { 'x-result': 't1' }), json({ unchanged: true }), json({ n: 2 }, { 'x-result': 't2' })]
  const fetchImpl = async (_path, init) => {
    sent.push(init.headers['x-known-result'])
    return replies.shift()
  }
  const ask = () => pollJson('api/poll-test', { section: 'x' }, { fetchImpl })
  const first = await ask()
  assert.equal(await ask(), first)
  assert.deepEqual(await ask(), { n: 2 })
  assert.deepEqual(sent, [undefined, 't1', 't1'])
})

// ── 页面上的一份查询 ──

/** 每个节点何时作答由用例决定；run 问一遍，next 等到状态再变一次。 */
function meshQuery(t, params) {
  const nodes = [
    { local: true, nodeId: 'home', alias: 'home' },
    { nodeId: 'peer', alias: 'peer' },
  ]
  requestCache.put(requestKey('info'), nodes)
  const replies = new Map()
  const reply = (mesh) => {
    if (!replies.has(mesh)) replies.set(mesh, Promise.withResolvers())
    return replies.get(mesh)
  }
  t.mock.method(globalThis, 'fetch', async (_path, init) => {
    const { mesh } = JSON.parse(init.body)
    const answer = await reply(mesh).promise
    replies.delete(mesh)
    return answer()
  })
  let changed = Promise.withResolvers()
  const query = {
    state: null,
    changes: 0,
    open: (mesh = 'all') => {
      query.state = openQuery('skills', params, mesh)
      return query.state
    },
    run: (mesh = 'all', options = {}) =>
      runQuery('skills', params, mesh, {
        ...options,
        update(change) {
          const next = change(query.state)
          if (next === query.state) return
          query.state = next
          query.changes++
          changed.resolve()
        },
      }),
    next: async () => {
      await changed.promise
      changed = Promise.withResolvers()
      return query.state
    },
    answer: (mesh, n) => reply(mesh).resolve(() => json({ meshes: [{ ...nodes[mesh === 'local' ? 0 : 1], ok: true, result: n }] })),
    fail: (mesh) =>
      reply(mesh).resolve(() => {
        throw new TypeError('Failed to fetch')
      }),
  }
  return query
}
const results = ({ meshes }) => meshes.map((m) => m.result)

test('页面查询：先回来的节点先显示，都答过一遍才算问全', async (t) => {
  const query = meshQuery(t, { test: 'settled' })
  assert.deepEqual(query.open(), { meshes: [], settled: false, current: false, error: '' })
  const run = query.run()
  query.answer('peer', 2)
  assert.deepEqual([results(await query.next()), query.state.settled], [[2], false])
  query.answer('local', 1)
  await run.done
  assert.deepEqual([results(query.state), query.state.settled], [[1, 2], true])
  assert.deepEqual([results(query.open()), query.open().settled], [[1, 2], true], '再打开时先显示上次的完整结果')
})

test('页面查询：回到前台或保存改动之后，再问过一遍才算这次的', async (t) => {
  const query = meshQuery(t, { test: 'current' })
  const ask = async () => {
    const run = query.run('peer')
    const { settled, current } = query.state
    query.answer('peer', 2)
    await run.done
    return [settled, current, query.state.current]
  }
  query.open('peer')
  assert.deepEqual(await ask(), [false, false, true])
  assert.equal(query.open('peer').current, true)
  requestCache.invalidate()
  assert.deepEqual(await ask(), [true, false, true])
})

test('页面查询：不要半截结果时，等全部回来一次换上', async (t) => {
  const query = meshQuery(t, { test: 'whole' })
  query.open()
  const run = query.run('all', { progressive: false })
  query.answer('peer', 2)
  query.answer('local', 1)
  await run.done
  assert.deepEqual([query.changes, results(query.state), query.state.settled], [1, [1, 2], true])
})

test('三个记录页的第一页存在本机，往后翻的页和单条不存', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => json({ meshes: [{ nodeId: 'cloud-primary', alias: 'cloud', local: true, ok: true, result: {} }] }))
  const stored = async (section, params) => {
    await api(section, params, 'cloud-primary')
    return savedResult(requestKey(section, params, 'cloud-primary')) !== undefined
  }
  assert.equal(await stored('dispatch', { limit: 200 }), true)
  assert.equal(await stored('shell', { limit: 300 }), true)
  assert.equal(await stored('audit', { domain: 'skill', limit: 200 }), true)
  assert.equal(await stored('audit', { domain: 'skill', before: 9, limit: 1000 }), false)
  assert.equal(await stored('dispatch', { limit: 200, offset: 200 }), false)
  assert.equal(await stored('dispatch', { id: 'one' }), false)
})

test('页面查询：没取到的原因留到下次取到为止，停下之后不再改状态', async (t) => {
  const query = meshQuery(t, { test: 'down' })
  query.open('peer')
  const first = query.run('peer')
  query.fail('peer')
  await first.done
  const failed = { meshes: [], settled: true, current: true, error: '连不上控制台，请检查网络后重试' }
  assert.deepEqual(query.state, failed)
  const second = query.run('peer')
  assert.deepEqual(query.state, failed, '再问的时候原因还在')
  query.answer('peer', 2)
  await second.done
  assert.deepEqual([results(query.state), query.state.error], [[2], ''])
  const { changes } = query
  const third = query.run('peer')
  third.stop()
  await third.done
  assert.equal(query.changes, changes)
})

// ── 存在这台浏览器里的结果 ──

const memoryTable = (rows = []) => {
  const data = new Map(rows)
  return {
    data,
    read: async () => [...data],
    write: async (next) => next.forEach(([key, value]) => data.set(key, value)),
    clear: async () => data.clear(),
  }
}

test('本机结果：存下后下次打开能读出，单条正文只留在内存', async () => {
  const table = memoryTable()
  const before = createLocalResults({ table, version: '1.0.0' })
  before.keep('skills', ['a'])
  before.keep('mail', '正文', { lasting: false })
  assert.equal(before.get('mail'), '正文')
  await before.flush()
  const after = createLocalResults({ table, version: '1.0.0' })
  await after.load()
  assert.deepEqual(after.get('skills'), ['a'])
  assert.equal(after.get('mail'), undefined)
})

test('本机结果：别的版本或一周以前存下的不用，登录过期时全部删掉', async () => {
  const now = Date.now()
  const table = memoryTable([
    ['old-version', { version: '0.9.0', at: now, value: 1 }],
    ['old-week', { version: '1.0.0', at: now - 8 * 24 * 3600_000, value: 2 }],
    ['good', { version: '1.0.0', at: now, value: 3 }],
  ])
  const results = createLocalResults({ table, version: '1.0.0' })
  assert.deepEqual([...(await results.load())], [['good', 3]])
  results.keep('more', 4)
  await results.forget()
  await results.flush()
  assert.equal(results.get('good'), undefined)
  assert.equal(table.data.size, 0)
})

test('本机结果：存储读写失败时照常使用内存里的', async () => {
  const broken = async () => {
    throw new Error('QuotaExceededError')
  }
  const results = createLocalResults({ table: { read: broken, write: broken, clear: broken }, version: '1' })
  await results.load()
  results.keep('a', 1)
  await results.flush()
  assert.equal(results.get('a'), 1)
})

// ── 登录过期 ──

function page(href, saved = {}) {
  const storage = {
    data: new Map(Object.entries(saved)),
    getItem: (k) => storage.data.get(k) ?? null,
    setItem: (k, v) => storage.data.set(k, v),
    removeItem: (k) => storage.data.delete(k),
  }
  const visited = []
  return {
    visited,
    storage,
    location: { href, hash: new URL(href).hash, replace: (next) => visited.push(next) },
    history: { state: null, replaceState: (_state, _title, next) => visited.push(next) },
    now: 1_000_000,
  }
}

test('登录过期：带标记重新打开，登录回来后去掉标记并回到原来的页面', () => {
  const env = page('https://console.example/#/tasks/abc')
  startSignIn(env)
  const url = new URL(env.visited[0])
  assert.equal(url.searchParams.get(SIGN_IN_PARAM), '1000000')
  assert.equal(env.storage.getItem(RETURN_KEY), '#/tasks/abc')

  const back = page(`https://console.example/?${SIGN_IN_PARAM}=1000000`, { [RETURN_KEY]: '#/tasks/abc' })
  finishSignIn(back)
  assert.deepEqual(back.visited, ['https://console.example/#/tasks/abc'])
  assert.equal(back.storage.getItem(RETURN_KEY), null)
  const plain = page('https://console.example/#/skills')
  finishSignIn(plain)
  assert.deepEqual(plain.visited, [])
})

test('登录过期：自动去登录；正忙着或刚登录过时只提示', () => {
  const env = page('https://console.example/#/tasks')
  const later = { ...env, now: 1_061_000 }
  // 上一个用例刚登录过
  signInExpired({ ...env, busy: () => false })
  assert.equal(env.visited.length, 0)
  signedIn()
  signInExpired({ ...later, busy: () => true })
  assert.equal(env.visited.length, 0)
  signedIn()
  signInExpired({ ...later, busy: () => false })
  signInExpired({ ...later, busy: () => false })
  assert.equal(env.visited.length, 1, '多个请求同时过期只跳一次')
  signedIn()
})

test('不能打断的情况：有没写完的内容、有登记的事', () => {
  const doc = (...values) => ({ querySelectorAll: () => values.map((value) => ({ value })) })
  assert.equal(pageBusy(doc()), false)
  assert.equal(pageBusy(doc('', '  ')), false)
  assert.equal(pageBusy(doc('写到一半')), true)
  let calling = true
  const release = holdPage(() => calling)
  assert.equal(pageBusy(doc()), true)
  calling = false
  assert.equal(pageBusy(doc()), false)
  release()
})

test('新版本接管后：在后台、没动过或一分钟没操作时刷新，忙的时候不刷新', () => {
  const now = 1_000_000
  assert.equal(canReload({ hidden: false, touchedAt: 0, now, busy: false }), true)
  assert.equal(canReload({ hidden: false, touchedAt: now - 30_000, now, busy: false }), false)
  assert.equal(canReload({ hidden: true, touchedAt: now - 30_000, now, busy: false }), true)
  assert.equal(canReload({ hidden: true, touchedAt: 0, now, busy: true }), false)
})

// ── 提前下载 ──

test('提前下载：逐个来，失败的留到打开时再说，下载过的不重复', async () => {
  const order = []
  const loader = (name, fail) =>
    chunkLoader(async () => {
      order.push(name)
      if (fail) throw new Error('offline')
      return { default: name }
    })
  const [a, b, c] = [loader('a'), loader('b', true), loader('c')]
  await loadAhead([a, b, c], async () => order.push('idle'))
  assert.deepEqual(order, ['idle', 'a', 'idle', 'b', 'idle', 'c'])
  assert.deepEqual([a.module?.default, b.module, c.module?.default], ['a', undefined, 'c'])
  await loadAhead([a], async () => {})
  assert.equal(order.length, 6)
})

// ── 任务列表 ──

const at = (minute) => new Date(Date.UTC(2026, 10, 8, 4, minute)).toISOString()
const received = (n, state = 'completed', from = 0) =>
  Array.from({ length: n }, (_, i) => ({ id: `t-${from + i}`, agent: 'dsh', state, prompt: `任务 ${from + i}`, updated: at(-(from + i)) }))
/** 按请求参数作答的控制台：rows 是本机收到的任务，calls 记下每次请求。 */
function backend(rows) {
  const server = { rows, calls: [], down: false }
  server.request = async (section, params, mesh) => {
    server.calls.push({ ...params, mesh })
    if (server.down) throw new Error('连不上控制台')
    const { kind, limit, offset = 0, bucket } = params
    const all = kind === 'received' ? server.rows.filter((r) => !bucket || r.state === bucket) : []
    const items = all.slice(offset, offset + limit)
    const next = offset + items.length
    return [
      {
        ok: true,
        local: true,
        nodeId: 'cloud-primary',
        alias: 'cloud',
        result: { kind, items, total: all.length, ...(next < all.length ? { nextOffset: next } : {}) },
      },
    ]
  }
  return server
}
const keys = (list) => list.getState().visibleConversations.map((c) => c.key)

test('任务列表：外壳取过的结果直接显示，不筛选时参数与外壳相同', async () => {
  const server = backend(received(3))
  const query = { mesh: 'all', filter: { chip: 'all', day: '' } }
  const cache = new Map()
  for (const kind of ['delegated', 'received']) {
    const shell = taskQuery(kind, { mesh: 'all' })
    cache.set(requestKey(...shell), await server.request(...shell))
  }
  server.calls.length = 0
  const list = createTaskList(query, { request: server.request, cached: (...args) => cache.get(requestKey(...args)) })
  assert.deepEqual(keys(list), ['t-0', 't-1', 't-2'])
  assert.deepEqual([list.getState().settled, list.getState().current], [true, false])
  await list.refresh()
  assert.equal(list.getState().current, true)
  assert.deepEqual(
    server.calls.map(({ kind, limit, offset, mesh }) => [kind, limit, offset, mesh]),
    [
      ['delegated', 200, undefined, 'all'],
      ['received', 200, undefined, 'all'],
    ],
  )
})

test('任务列表：没取过时先显示挑出来的，结果回来后换上；刷新沿用已翻到的深度', async () => {
  const server = backend(received(120))
  const preview = [{ key: 'early', title: '先显示', state: 'completed', to: {}, updated: at(0) }]
  const list = createTaskList({ mesh: 'all', filter: { chip: 'completed' } }, { request: server.request, cached: () => undefined, preview: () => preview })
  assert.deepEqual([keys(list), list.getState().settled], [['early'], false])
  let notified = 0
  list.subscribe(() => notified++)
  await list.refresh()
  assert.ok(notified > 0)
  assert.deepEqual([keys(list).length, list.getState().settled, list.getState().hasMore], [50, true, true])
  await list.loadMore()
  assert.equal(keys(list).length, 100)
  // 深处的任务有了变化：排到最前，其余保留到原来的深度
  server.rows = [{ ...server.rows[80], updated: at(1) }, ...server.rows.filter((_, i) => i !== 80)]
  server.calls.length = 0
  await list.refresh()
  assert.equal(keys(list)[0], 't-80')
  assert.equal(keys(list).length, 100)
  assert.deepEqual(
    server.calls.filter((c) => c.kind === 'received').map(({ offset = 0, limit, bucket }) => [offset, limit, bucket]),
    [
      [0, 50, 'completed'],
      [50, 50, 'completed'],
    ],
  )
  // 离开筛选范围的任务随刷新消失
  server.rows = server.rows.map((row) => (row.id === 't-80' ? { ...row, state: 'failed' } : row))
  await list.refresh()
  assert.equal(keys(list).includes('t-80'), false)
})

test('任务列表：刷新失败保留原样；下一页失败标出错误，刷新时恢复', async () => {
  const server = backend(received(120))
  const list = createTaskList({ mesh: 'all', filter: { chip: 'completed' } }, { request: server.request, cached: () => undefined })
  server.down = true
  await list.refresh()
  assert.match(list.getState().error, /连不上控制台/)
  server.down = false
  await list.refresh()
  assert.deepEqual([list.getState().error, keys(list).length], ['', 50])
  server.down = true
  await list.refresh()
  assert.deepEqual([list.getState().error, keys(list).length], ['', 50])
  await list.loadMore()
  const failed = list.getState()
  assert.deepEqual([failed.sources.find((s) => s.kind === 'received').error, failed.hasMore, failed.loadingMore], ['连不上控制台', false, false])
  server.down = false
  await list.refresh()
  assert.deepEqual([list.getState().sources.some((s) => s.error), list.getState().hasMore], [false, true])
})

test('任务列表：显示着上次的内容又没取到新的，就用上次的，不再等', async () => {
  const server = backend(received(2))
  const last = new Map()
  for (const kind of ['delegated', 'received']) last.set(kind, await server.request(...taskQuery(kind, { mesh: 'all' })))
  const list = createTaskList({ mesh: 'all' }, { request: server.request, cached: (_section, { kind }) => last.get(kind) })
  server.down = true
  assert.deepEqual([keys(list), list.getState().current], [['t-0', 't-1'], false])
  await list.refresh()
  assert.deepEqual([keys(list), list.getState().current, list.getState().error], [['t-0', 't-1'], true, ''])
})

test('任务列表：换分类时先从已有的任务里挑出符合的，同一组筛选用同一个列表', () => {
  const query = { mesh: 'all' }
  const rows = [...received(1, 'failed'), ...received(1, 'completed', 1)]
  for (const kind of ['delegated', 'received'])
    requestCache.put(requestKey(...taskQuery(kind, query)), [
      { ok: true, local: true, nodeId: 'cloud-primary', alias: 'cloud', result: { items: kind === 'received' ? rows : [], total: 0 } },
    ])
  const failed = taskList({ mesh: 'all', filter: { chip: 'failed', day: '' } })
  assert.deepEqual([keys(failed), failed.getState().settled], [['t-0'], false])
  assert.equal(taskList({ mesh: 'all', filter: { chip: 'failed', day: '' } }), failed)
  const onNode = taskList({ mesh: 'cloud-primary', targetNode: 'cloud-primary', filter: { chip: 'all', day: '' } })
  assert.deepEqual(keys(onNode), ['t-0', 't-1'])
})

// ── 任务过程 ──

test('任务过程：预先取的与页面自己取的共用一次请求，再打开时从上次的位置往后取', async (t) => {
  const asked = []
  t.mock.method(globalThis, 'fetch', async (_path, init) => {
    const { taskId, after } = JSON.parse(init.body)
    asked.push(after)
    const events =
      after === 0
        ? [
            { seq: 1, event: { ts: 1 } },
            { seq: 2, event: { ts: 2 } },
          ]
        : []
    return json({ meshes: [{ ok: true, result: { nodeId: 'cloud', taskId, events, scannedTo: 2 } }] })
  })
  preloadTranscript('local', 'task-1')
  const transcript = transcriptOf('local', 'task-1')
  assert.equal(await nextPage(transcript), true)
  assert.deepEqual([transcript.events.length, transcript.cursor, transcript.loaded], [2, 2, true])
  assert.equal(await nextPage(transcriptOf('local', 'task-1')), false)
  assert.deepEqual(asked, [0, 2])
  preloadTranscript('local', 'task-1')
  assert.deepEqual(asked, [0, 2], '看过的不再预先取')
})
