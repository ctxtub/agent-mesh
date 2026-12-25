// provenance: synthetic — 内存库、受控时钟和假发送函数；紧急通知由谁告诉用户、什么时候兜底、重启和旧库。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { NotifyService } from '../packages/collab/notify/lib/service.js'

const MIN = 60_000
const flush = () => new Promise((resolve) => setImmediate(resolve))

/** able 是助理现在能不能说话，direct 是个人对话的发送结果；sent 只记个人对话。 */
function setup(t, { store = new Store(':memory:'), clock = { now: Date.parse('2026-12-25T04:00:00Z') }, attend = true, hasDirect = true } = {}) {
  t.after(() => store.closed || store.close())
  const sent = []
  const group = []
  const f = { store, clock, sent, group, able: true, woken: 0, direct: async () => ({ status: 'sent' }) }
  const boot = () => {
    f.notify = new NotifyService({
      store,
      config: { enabled: true, notify: {} },
      senders: new Map([['feishu', async (message) => (group.push(message), { status: 'sent' })]]),
      ...(hasDirect ? { direct: { send: async (message) => (sent.push(message), f.direct(message)), chat: { kind: 'feishu', ref: 'owner' } } } : {}),
      primary: null,
      peer: {},
      audit: () => {},
      report: (error) => assert.fail(error),
      now: () => clock.now,
    })
    f.e = f.notify.escalations
    if (attend) f.e.attend({ able: () => f.able, wake: () => f.woken++ })
    f.e.start()
  }
  boot()
  f.woken = 0
  let n = 0
  return Object.assign(f, {
    /** 守护重启：同一个库上重建通知服务。 */
    restart: boot,
    async post(title, args = {}) {
      const { id } = await f.notify.post({ source: '脚本', title, text: `${title} 正文`, urgency: 'urgent', channels: 'all', deliveryId: `d${++n}`, ...args })
      await flush()
      return id
    },
    async after(ms) {
      clock.now += ms
      await f.e.sweep()
    },
    state: (id) => f.notify.inbox.get(id).escalation?.state,
    due: () => f.e.due().map((x) => x.title),
    titles: () => sent.map((m) => m.title),
  })
}

test('急事先交给助理，三分钟没说成才由系统发原文；普通通知不提级也不兜底', async (t) => {
  const f = setup(t)
  const normal = await f.post('普通', { urgency: 'normal' })
  const urgent = await f.post('磁盘快满了')
  assert.equal(f.woken, 1, '写进收件箱就叫助理')
  assert.deepEqual(f.due(), ['磁盘快满了'])
  await f.after(3 * MIN - 1)
  assert.equal(f.sent.length, 0)
  await f.after(1)
  assert.deepEqual(f.sent, [{ title: '磁盘快满了', text: '磁盘快满了 正文', format: 'plain', from: '脚本 · 助理暂时没能处理，这是系统直接发的原文' }])
  assert.deepEqual([f.state(normal), f.state(urgent)], [undefined, 'told'])
  assert.deepEqual(f.notify.inbox.get(urgent).channels, { feishu: 'sent', inbox: 'delivered', direct: 'sent' })
  assert.equal(f.group.length, 2, '兜底不再往群里发')
  await f.after(60 * MIN)
  assert.equal(f.sent.length, 1)
})

test('不等群的回执就叫助理', async (t) => {
  const f = setup(t)
  const gate = Promise.withResolvers()
  f.notify = new NotifyService({
    store: f.store,
    config: { enabled: true, notify: {} },
    senders: new Map([['feishu', () => gate.promise]]),
    direct: { send: async () => ({ status: 'sent' }) },
    primary: null,
    peer: {},
    audit: () => {},
    now: () => f.clock.now,
  })
  let woken = 0
  f.notify.escalations.attend({ able: () => true, wake: () => woken++ })
  f.notify.escalations.start()
  woken = 0
  const posting = f.notify.post({ source: '脚本', title: '急', text: '急', urgency: 'urgent', channels: 'all' })
  await flush()
  assert.equal(woken, 1)
  assert.equal(f.notify.escalations.due().length, 1)
  gate.resolve({ status: 'sent' })
  await posting
})

test('助理肯定说不了的马上兜底：没登记、巡查没启用或大脑起不来', async (t) => {
  const none = setup(t, { attend: false })
  await none.post('没有助理')
  assert.deepEqual(none.titles(), ['没有助理'])
  const down = setup(t)
  down.able = false
  await down.post('大脑没启动')
  assert.deepEqual(down.titles(), ['大脑没启动'])
  // 等着的时候才变成说不了，也不用等满三分钟。
  const later = setup(t)
  await later.post('急事')
  await later.after(MIN)
  assert.equal(later.sent.length, 0)
  later.able = false
  await later.after(1)
  assert.deepEqual(later.titles(), ['急事'])
})

test('同一条只由一方说：助理占住后系统不发，系统发出后助理那轮作废，其余条目照旧', async (t) => {
  const f = setup(t)
  const a = await f.post('甲')
  assert.equal(f.e.claim([a]), true)
  await f.after(5 * MIN)
  assert.equal(f.sent.length, 0, '助理正在发')
  f.e.settle([a], 'told')
  await f.after(5 * MIN)
  assert.equal(f.sent.length, 0)

  const old = await f.post('乙')
  await f.after(2 * MIN)
  const fresh = await f.post('丙')
  await f.after(MIN)
  assert.deepEqual(f.titles(), ['乙'])
  assert.equal(f.e.lost([old, fresh]), true)
  assert.equal(f.e.claim([old, fresh]), false)
  assert.equal(f.state(fresh), 'waiting', '没说出去的不受影响')
  f.e.settle([old, fresh], 'failed')
  assert.equal(f.state(old), 'told')
  f.clock.now += 15_000
  assert.deepEqual(f.due(), ['丙'])
})

test('两边几乎同时：系统正在发时助理占不到，助理发失败后由系统接手', async (t) => {
  const f = setup(t)
  const gate = Promise.withResolvers()
  f.direct = () => gate.promise
  const id = await f.post('急事')
  f.clock.now += 3 * MIN
  const sweeping = f.e.sweep()
  assert.equal(f.e.claim([id]), false)
  gate.resolve({ status: 'sent' })
  await sweeping
  assert.equal(f.sent.length, 1)

  f.direct = async () => ({ status: 'sent' })
  const other = await f.post('另一件')
  await f.after(3 * MIN - 1)
  assert.equal(f.e.claim([other]), true)
  await f.after(1)
  assert.equal(f.sent.length, 1)
  f.e.settle([other], 'failed')
  await f.after(1)
  assert.deepEqual(f.titles(), ['急事', '另一件'])
})

test('助理没说成很快再试，间隔逐次拉长，不会每次检查都空跑', async (t) => {
  const f = setup(t)
  const id = await f.post('急事')
  const waits = []
  for (let i = 0; i < 3; i++) {
    assert.equal(f.due().length, 1)
    f.e.settle([id], 'failed')
    let waited = 0
    while (!f.due().length) {
      f.clock.now += 5000
      waited += 5000
    }
    waits.push(waited)
  }
  assert.deepEqual(waits, [15_000, 30_000, 60_000])
  // 等重试时来了新的急事，一起说。
  f.e.settle([id], 'failed')
  await f.post('又一件')
  assert.deepEqual(f.due(), ['急事', '又一件'])
})

test('兜底明确失败的隔一会儿再试，不发群；结果不确定的不重发', async (t) => {
  const f = setup(t)
  f.direct = async () => ({ status: 'failed', error: '没有权限' })
  const id = await f.post('急事')
  await f.after(3 * MIN)
  assert.equal(f.sent.length, 1)
  assert.deepEqual([f.notify.inbox.get(id).channels.direct, f.notify.inbox.get(id).pushError], ['failed', '没有权限'])
  assert.deepEqual(f.due(), [], '系统接手后助理不再说')
  await f.after(29_999)
  assert.equal(f.sent.length, 1)
  f.direct = async () => {
    throw new Error('连接中断')
  }
  await f.after(1)
  assert.equal(f.sent.length, 2)
  assert.deepEqual([f.state(id), f.notify.inbox.get(id).channels.direct, f.notify.inbox.get(id).pushError], ['unsure', 'unknown', undefined])
  await f.after(60 * MIN)
  assert.equal(f.sent.length, 2)
  assert.equal(f.group.length, 1)
})

test('不确定有没有送到的不算说过：不挡之后的同一件事，重启后也记得是系统发的', async (t) => {
  const f = setup(t, { attend: false })
  f.direct = async () => ({ status: 'unknown', error: '超时' })
  const first = await f.post('急事')
  assert.equal(f.state(first), 'unsure')
  f.restart()
  assert.deepEqual(
    f.e.bySystem().map((n) => n.id),
    [first],
  )
  f.direct = async () => ({ status: 'sent' })
  const second = await f.post('急事')
  assert.deepEqual([f.state(second), f.sent.length], ['told', 2])
})

test('交给系统的马上发，助理不再说；没有个人对话的节点留给例行巡查', async (t) => {
  const f = setup(t)
  const id = await f.post('急事')
  f.e.handOver([id])
  await flush()
  assert.deepEqual([f.state(id), f.titles(), f.due()], ['told', ['急事'], []])
  const group = setup(t, { hasDirect: false })
  const left = await group.post('急事')
  group.e.handOver([left])
  assert.deepEqual([group.state(left), group.due()], ['left', []])
})

test('去重只挡同一件事，从告诉过用户才开始算，六小时后恢复', async (t) => {
  const f = setup(t)
  const first = await f.post('登录失效', { source: 'Agent Mesh' })
  await f.post('磁盘不足', { source: 'Agent Mesh' })
  assert.deepEqual(f.due(), ['登录失效', '磁盘不足'], '同一来源的两件都说')
  const again = await f.post('登录失效', { source: 'Agent Mesh' })
  assert.equal(f.due().length, 3, '第一条还没说出去，不算说过')
  f.e.settle([first], 'told')
  assert.deepEqual(f.due(), ['磁盘不足'])
  assert.equal(f.state(again), 'repeat')
  await f.after(3 * MIN)
  assert.deepEqual(f.titles(), ['磁盘不足'], '被挡下的不兜底')

  f.clock.now += 6 * 60 * MIN - 3 * MIN - 1
  assert.equal(f.state(await f.post('登录失效', { source: 'Agent Mesh' })), 'waiting')
  assert.deepEqual(f.due(), [])
  f.clock.now += 1
  await f.post('登录失效', { source: 'Agent Mesh' })
  assert.deepEqual(f.due(), ['登录失效'])
})

test('同一件事连着两条都超时，只兜底一条', async (t) => {
  const f = setup(t)
  await f.post('登录失效')
  const second = await f.post('登录失效')
  await f.after(3 * MIN)
  assert.deepEqual(f.titles(), ['登录失效'])
  await f.after(MIN)
  assert.equal(f.state(second), 'repeat')
  assert.equal(f.sent.length, 1)
})

test('助理决定先不打扰算已处理，不兜底，也不影响之后的同一件事', async (t) => {
  const f = setup(t)
  const id = await f.post('急事')
  f.e.settle([id], 'quiet')
  await f.after(60 * MIN)
  assert.equal(f.sent.length, 0)
  await f.post('急事')
  assert.deepEqual(f.due(), ['急事'])
})

test('守护重启后接着算：等着的到点兜底，发到一半的不重发，说过的还记得', async (t) => {
  const f = setup(t)
  const waiting = await f.post('等着')
  const sending = await f.post('发到一半')
  const told = await f.post('说过了')
  f.e.claim([sending])
  f.e.claim([told])
  f.e.settle([told], 'told')
  await f.after(MIN)
  f.restart()
  assert.deepEqual([waiting, sending, told].map(f.state), ['waiting', 'told', 'told'])
  await f.post('说过了')
  assert.deepEqual(f.due(), ['等着'])
  f.clock.now += 2 * MIN
  f.restart()
  await flush()
  await f.after(0)
  assert.deepEqual(f.titles(), ['等着'])
  assert.deepEqual(
    f.e.bySystem().map((x) => x.title),
    ['等着'],
  )
  f.restart()
  await f.after(MIN)
  assert.equal(f.sent.length, 1)
  assert.equal(f.e.bySystem().length, 1, '重启后仍知道哪些是系统发的')
})

test('旧库升级：没有提级标记的通知不补发也不兜底，direct 回执照常读', async (t) => {
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-25T04:00:00Z') }
  const old = (id, channels, created = clock.now) =>
    store.put('automation-notices', id, {
      id,
      deliveryId: id,
      source: 'Agent Mesh',
      title: '旧通知',
      urgency: 'urgent',
      text: '正文',
      format: 'plain',
      status: 'unread',
      channels,
      created: new Date(created).toISOString(),
      updatedAt: new Date(created).toISOString(),
    })
  old('sent', { direct: 'sent', inbox: 'delivered' })
  old('failed', { direct: 'failed', feishu: 'failed', inbox: 'delivered' })
  old('fresh', { inbox: 'delivered' })
  const f = setup(t, { store, clock })
  f.able = false
  await f.after(10 * MIN)
  assert.deepEqual([f.sent.length, f.due(), f.e.bySystem()], [0, [], []])
  assert.deepEqual(f.notify.requireInbox().read('sent', { operator: true }).channels, { direct: 'sent', inbox: 'delivered' })
  assert.equal(f.notify.requireInbox().list().items.length, 3)
})

test('停机超过一天还没说的不再单独发', async (t) => {
  const f = setup(t)
  const id = await f.post('急事')
  f.clock.now += 24 * 60 * MIN
  f.restart()
  await f.after(0)
  assert.deepEqual([f.sent.length, f.state(id)], [0, 'left'])
})

test('没有个人对话的节点不兜底；Agent 和系统的急事群里已有的，助理不再说', async (t) => {
  const f = setup(t, { hasDirect: false })
  await f.post('脚本急事')
  const { noticeId } = await f.notify.send({ node: 'mac', agent: 'dsh' }, { title: '构建失败', text: '正文', urgency: 'urgent' })
  assert.deepEqual(f.due(), ['脚本急事'])
  assert.equal(f.state(noticeId), 'left')
  await f.after(10 * MIN)
  assert.deepEqual(f.due(), ['脚本急事'], '没有三分钟时限')
  const alone = setup(t, { hasDirect: false, attend: false })
  assert.equal(alone.state(await alone.post('急事')), undefined)
})

test('太长的原文截断并说明全文在哪', async (t) => {
  const f = setup(t, { attend: false })
  await f.post('日志', { text: '长'.repeat(5000) })
  assert.equal(f.sent[0].text, `${'长'.repeat(4000)}…\n（原文较长，全文见控制台收件箱）`)
})
