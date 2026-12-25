// provenance: synthetic — 移植 DSH 的脚本化语音用例，使用假时钟、假上游与隔离状态。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createNoteQueue, diffWorks, REPLY_WAIT_MS, resultNoteText, TALK_WAIT_MS } from '../../../packages/channel/voice-gemini/lib/notes.js'
import { foldLedger } from './fixture.mjs'

const T = (s) => `2026-11-14T10:00:${String(s).padStart(2, '0')}.000Z`
const fold = (events) => foldLedger(events)
const created = (id, title = `任务${id}`) => ({ type: 'work_created', id, title, brief: 'b', ts: T(0) })
const started = (id) => ({ type: 'work_started', id, sessionId: `s-${id}`, ts: T(1) })
const result = (id, n, extra = {}) => ({ type: 'work_result', id, n, outcome: 'completed', preview: '做完了\n细节', notify: true, ts: T(10 + n), ...extra })
const action = (id, actionId, extra = {}) => ({ type: 'action_requested', id, actionId, by: 'exec', kind: 'approval', question: '要删吗', ts: T(20), ...extra })

describe('diffWorks', () => {
  const base = [created('w-1'), started('w-1')]

  it('只对 watchSet 里的任务出提示', () => {
    const prev = fold(base)
    const next = fold([...base, result('w-1', 1)])
    assert.equal(diffWorks(prev, next, new Set()).length, 0)
    assert.equal(diffWorks(prev, next, new Set(['w-other'])).length, 0)
    assert.equal(diffWorks(prev, next, new Set(['w-1'])).length, 1)
  })

  it('新结果：结果原文不截断给模型，要求答完整、不引去看板；台账截断的标 truncated；没变化不重复提示', () => {
    const long = '长'.repeat(5000)
    const prev = fold(base)
    const next = fold([...base, result('w-1', 1, { preview: long })])
    const notes = diffWorks(prev, next, new Set(['w-1']))
    assert.equal(notes.length, 1)
    assert.equal(notes[0].urgent, false)
    assert.match(notes[0].text, /任务「任务w-1」有结果了/)
    assert.match(notes[0].text, /答完整/)
    assert.match(notes[0].text, /不要让用户去「助手事务」/)
    assert.ok(notes[0].text.includes('长'.repeat(3000)), '不再截到 1200')
    assert.ok(notes[0].text.includes('长'.repeat(100)))
    assert.ok(notes[0].text.includes('长'.repeat(4000)), '台账里存多少就给多少，不再截到 1200')
    assert.equal(notes[0].truncated, false)
    const cut = diffWorks(prev, fold([...base, result('w-1', 1, { preview: '前半', truncated: true })]), new Set(['w-1']))
    assert.equal(cut[0].truncated, true)
    assert.equal(cut[0].title, '任务w-1')
    assert.equal(diffWorks(next, next, new Set(['w-1'])).length, 0)
  })

  it('失败给原因；静默结果（notify 为假）、手动中止不提示', () => {
    const prev = fold(base)
    const failed = fold([...base, result('w-1', 1, { outcome: 'failed', error: { message: '磁盘满了' } })])
    const [note] = diffWorks(prev, failed, new Set(['w-1']))
    assert.match(note.text, /没做成：磁盘满了/)
    const quiet = fold([...base, result('w-1', 1, { notify: false })])
    assert.equal(diffWorks(prev, quiet, new Set(['w-1'])).length, 0)
  })

  it('待决策：审批紧急；审批、选择、重启打断都念给用户，本人表态后可代为提交', () => {
    const prev = fold(base)
    const approval = fold([...base, action('w-1', 'a-1', { impact: '会删库' })])
    const [n1] = diffWorks(prev, approval, new Set(['w-1']))
    assert.equal(n1.urgent, true)
    assert.match(n1.text, /问同不同意/)
    assert.match(n1.text, /决策卡片/)
    assert.match(n1.text, /会删库/)
    assert.match(n1.text, /decision_answer，choices 填「同意」或「拒绝」/)

    const choice = fold([
      ...base,
      action('w-1', 'a-2', {
        kind: 'choice',
        question: '选哪个',
        options: [
          { key: 'a', label: '方案一' },
          { key: 'b', label: '方案二' },
        ],
        recommended: 'b',
      }),
    ])
    const [n2] = diffWorks(prev, choice, new Set(['w-1']))
    assert.equal(n2.urgent, false)
    assert.match(n2.text, /选项：方案一；方案二（推荐）/)
    assert.match(n2.text, /决策卡片/)

    const plugin = fold([...base, action('w-1', 'a-3', { by: 'plugin', kind: 'choice', question: '继续吗' })])
    const [n3] = diffWorks(prev, plugin, new Set(['w-1']))
    assert.equal(n3.urgent, true)
    assert.match(n3.text, /要不要继续/)
    assert.match(n3.text, /decision_answer，choices 填「继续」或「放弃」/)
    assert.match(n3.text, /决策卡片/)
  })

  it('同一次变化里既有新结果又有新待决策，只提示待决策；开通时已在等的不重复提示', () => {
    const prev = fold(base)
    const both = fold([...base, result('w-1', 1), action('w-1', 'a-1')])
    const notes = diffWorks(prev, both, new Set(['w-1']))
    assert.equal(notes.length, 1)
    assert.match(notes[0].key, /^wait:/)
    assert.equal(diffWorks(both, both, new Set(['w-1'])).length, 0)
  })

  it('任务在上一次快照里不存在（通话中新派出）也能提示', () => {
    const prev = fold([])
    const next = fold([...base, result('w-1', 1)])
    assert.equal(diffWorks(prev, next, new Set(['w-1'])).length, 1)
    assert.equal(diffWorks(null, next, new Set(['w-1'])).length, 1)
  })
})

describe('createNoteQueue', () => {
  function harness(quietMs = 1000) {
    let t = 10_000
    const sent = []
    const q = createNoteQueue({
      send: (n) => {
        sent.push(n.text)
      },
      now: () => t,
      quietMs,
    })
    return {
      q,
      sent,
      advance: (ms) => {
        t += ms
      },
    }
  }

  it('模型出声后静默够 1 秒才放，一次一条，先进先出；放出一条后等模型说完再放下一条', async () => {
    const { q, sent, advance } = harness()
    q.hold()
    q.push({ key: 'a', text: 'A' })
    q.push({ key: 'b', text: 'B' })
    advance(999)
    assert.equal(await q.release(), false)
    advance(1)
    assert.equal(await q.release(), true)
    assert.deepEqual(sent, ['A'])
    advance(REPLY_WAIT_MS - 1)
    assert.equal(await q.release(), false, '刚发完要留出模型开口的时间')
    q.hold()
    advance(1000)
    assert.equal(await q.release(), true)
    assert.deepEqual(sent, ['A', 'B'])
    assert.equal(q.waiting(), 0)
  })

  it('用户正说着、刚说完等模型开口时都不放；模型一直不开口，到点照放', async () => {
    const { q, sent, advance } = harness()
    q.push({ key: 'a', text: 'A' })
    q.hold(TALK_WAIT_MS)
    advance(30_000)
    assert.equal(await q.release(), false)
    q.hold(REPLY_WAIT_MS)
    advance(REPLY_WAIT_MS - 1)
    assert.equal(await q.release(), false)
    advance(1)
    assert.equal(await q.release(), true)
    assert.deepEqual(sent, ['A'])
  })

  it('紧急的排前面，紧急之间仍先进先出；同 key 不重复入队', async () => {
    const { q, sent, advance } = harness()
    q.push({ key: 'n1', text: 'N1' })
    q.push({ key: 'u1', text: 'U1', urgent: true })
    q.push({ key: 'n2', text: 'N2' })
    q.push({ key: 'u2', text: 'U2', urgent: true })
    assert.equal(q.push({ key: 'u1', text: 'dup' }), false)
    advance(5000)
    for (let i = 0; i < 4; i++) {
      await q.release()
      advance(REPLY_WAIT_MS)
    }
    assert.deepEqual(sent, ['U1', 'U2', 'N1', 'N2'])
  })

  it('发送失败的提示留在队首，下次再发', async () => {
    let t = 10_000
    let fail = true
    const sent = []
    const q = createNoteQueue({
      send: (n) => {
        if (fail) throw new Error('socket closed')
        sent.push(n.text)
      },
      now: () => t,
    })
    q.push({ key: 'a', text: 'A' })
    await assert.rejects(q.release(), /socket closed/)
    assert.equal(q.waiting(), 1)
    fail = false
    assert.equal(await q.release(), true)
    assert.deepEqual(sent, ['A'])
  })
})

describe('diffWorks：多问题的待决策提示', () => {
  it('逐题列出问题与选项（含多选标注），要求一题一题念完后在决策卡片作答', () => {
    const base = [created('w-1'), started('w-1')]
    const ask = action('w-1', 'a-1', {
      kind: 'ask',
      question: undefined,
      questions: [
        {
          id: 'd',
          question: '哪天？',
          options: [
            { key: 'o1', label: '今天' },
            { key: 'o2', label: '昨天' },
          ],
          recommended: 'o1',
        },
        {
          id: 't',
          question: '要哪些标签？',
          multi: true,
          options: [
            { key: 'o1', label: '餐饮' },
            { key: 'o2', label: '交通' },
          ],
        },
        { id: 'n', question: '备注？' },
      ],
    })
    const [note] = diffWorks(fold(base), fold([...base, ask]), new Set(['w-1']))
    assert.equal(note.urgent, false)
    assert.match(note.text, /第 1 题：哪天？。选项：今天（推荐）；昨天。/)
    assert.match(note.text, /第 2 题：要哪些标签？。选项：餐饮；交通，可多选。/)
    assert.match(note.text, /第 3 题：备注？。/)
    assert.match(note.text, /一题一题念给用户.*决策卡片上作答/)
    assert.doesNotMatch(note.text, /decision_answer/)
    assert.match(note.text, /决策卡片/)

    const single = action('w-1', 'a-2', {
      kind: 'ask',
      question: '选哪个？',
      questions: [
        {
          id: 'q1',
          question: '选哪个？',
          options: [
            { key: 'o1', label: 'A' },
            { key: 'o2', label: 'B' },
          ],
        },
      ],
    })
    const [one] = diffWorks(fold(base), fold([...base, single]), new Set(['w-1']))
    assert.match(one.text, /选哪个？。选项：A；B。用一两句话把问题和选项念给用户/)
    assert.match(one.text, /decision_answer，choices 填选项文字/)
    assert.doesNotMatch(one.text, /第 1 题/)
  })
})

describe('结果提示的验收', () => {
  const acceptance = '查全部日历，包含生日'

  it('没有验收要求时照常说结果，不提核实', () => {
    const text = resultNoteText('查天气', '两度')
    assert.match(text, /有结果了/)
    assert.doesNotMatch(text, /核实|要求核对/)
  })

  it('没写依据的标成初步结果；写了依据的让模型对照', () => {
    const missing = resultNoteText('查日程', '结论：没有安排', { acceptance })
    assert.match(missing, /只有初步结果，还没有核实/)
    assert.match(missing, /查全部日历，包含生日/)
    assert.match(missing, /后台会再核对/)
    const checked = resultNoteText('查日程', '**依据：** 查了主日历\n结论：没有安排', { acceptance })
    assert.match(checked, /有结果了[\s\S]*先拿「依据」对照/)
  })

  it('已经补查过的不说还在查', () => {
    for (const body of ['结论：没有安排', '依据：查了主日历\n结论：没有安排']) {
      const text = resultNoteText('查日程', body, { acceptance, supplemented: true })
      assert.doesNotMatch(text, /后台会再核对/)
      assert.match(text, /不会再自动查/)
    }
  })
})
