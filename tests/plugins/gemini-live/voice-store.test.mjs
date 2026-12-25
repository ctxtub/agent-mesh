// provenance: synthetic — 移植 DSH 的脚本化语音用例，使用假时钟、假上游与隔离状态。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { buildInstructions, collectRecentConversation, formatNow, formatVoiceCallMessage } from '../../../packages/channel/voice-gemini/lib/context.js'
import {
  createTranscript,
  echoStats,
  listUndeliveredCalls,
  markCallDelivered,
  newCallId,
  readCallRecord,
  writeCallRecord,
} from '../../../packages/channel/voice-gemini/lib/store.js'

const tempDirs = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bot-voice-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true })
})
const mode = (p) => fs.statSync(p).mode & 0o777

describe('字幕合并', () => {
  it('同一说话方连续片段拼成一句，换说话方或 turn_complete 断句', () => {
    const t = createTranscript()
    t.add('user', '帮我查')
    t.add('user', '一下东京')
    t.add('assistant', '好的，')
    t.add('assistant', '我去办')
    t.breakTurn()
    t.add('assistant', '结果出来了')
    t.add('user', '嗯')
    assert.deepEqual(t.turns(), [
      { role: 'user', text: '帮我查一下东京' },
      { role: 'assistant', text: '好的，我去办' },
      { role: 'assistant', text: '结果出来了' },
      { role: 'user', text: '嗯' },
    ])
    t.add('user', '   ')
    t.add('system', 'x')
    assert.equal(t.turns().length, 4)
  })
})

describe('通话记录文件', () => {
  const rec = (callId, extra = {}) => ({
    v: 1,
    callId,
    startedAt: '2026-11-14T10:00:00.000Z',
    endedAt: '2026-11-14T10:05:00.000Z',
    turns: [{ role: 'user', text: '你好' }],
    works: [],
    tools: [],
    delivered: false,
    ...extra,
  })

  it('原子写、权限正确、可读回；标记已投递；非法编号拒绝', () => {
    const dir = path.join(tmp(), 'voice')
    const id = newCallId()
    assert.match(id, /^v-[0-9a-f]{8}$/)
    writeCallRecord(dir, rec(id))
    assert.equal(mode(dir), 0o700)
    assert.equal(mode(path.join(dir, `${id}.json`)), 0o600)
    assert.deepEqual(fs.readdirSync(dir), [`${id}.json`], '不留临时文件')
    assert.equal(readCallRecord(dir, id).turns[0].text, '你好')
    assert.equal(markCallDelivered(dir, id), true)
    assert.equal(readCallRecord(dir, id).delivered, true)
    assert.equal(markCallDelivered(dir, 'v-deadbeef'), false)
    assert.throws(() => writeCallRecord(dir, rec('../evil')), /非法的通话编号/)
    assert.equal(readCallRecord(dir, '../evil'), null)
  })

  it('列出未投递且有用户发言的记录，排除指定编号和损坏文件', () => {
    const dir = path.join(tmp(), 'voice')
    assert.deepEqual(listUndeliveredCalls(dir), [])
    writeCallRecord(dir, rec('v-00000001', { startedAt: '2026-11-14T10:02:00.000Z' }))
    writeCallRecord(dir, rec('v-00000002', { startedAt: '2026-11-14T10:01:00.000Z' }))
    writeCallRecord(dir, rec('v-00000003', { delivered: true }))
    writeCallRecord(dir, rec('v-00000004', { turns: [{ role: 'assistant', text: '喂' }] }))
    writeCallRecord(dir, rec('v-00000005'))
    fs.writeFileSync(path.join(dir, 'v-00000006.json'), '{bad')
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
    assert.deepEqual(
      listUndeliveredCalls(dir, { excludeCallIds: ['v-00000005', null] }).map((r) => r.callId),
      ['v-00000002', 'v-00000001'],
    )
  })

  it('通话记录正文：对话加派出的任务，包在 voice_call 标签里', () => {
    const text = formatVoiceCallMessage(
      rec('v-00000001', {
        turns: [
          { role: 'user', text: '查东京时间' },
          { role: 'assistant', text: '我去办' },
        ],
        works: [{ id: 'w-abc', title: '东京时间' }],
        tools: [
          { name: 'work_create', summary: '派出：东京时间' },
          { name: 'memo_add', summary: '记下便签' },
        ],
      }),
    )
    assert.match(text, /^<voice_call>/)
    assert.match(text, /用户：查东京时间\n助手：我去办/)
    assert.match(text, /- w-abc：东京时间/)
    assert.match(text, /通话中做过的其他操作：\n- 记下便签\n<\/voice_call>$/)
  })
})

it('主会话只取用户对话、助手正文和以前的通话字幕，保留最新 20 条 / 6000 字', () => {
  const history = [
    { id: '1', origin: 'user', input: '问', reply: '答' },
    { id: 'v-11111111', origin: 'backflow', input: '系统提示', reply: '' },
    { id: '2', origin: 'patrol', input: '巡查', reply: '' },
  ]
  const read = () => ({ turns: [{ role: 'user', text: '喂' }] })
  const recent = collectRecentConversation(history, read)
  assert.deepEqual(recent, [
    { role: 'user', text: '问' },
    { role: 'assistant', text: '答' },
    { role: 'user', text: '喂', voice: true },
  ])
  const many = Array.from({ length: 30 }, (_, i) => ({ origin: 'user', input: String(i), reply: '' }))
  assert.equal(collectRecentConversation(many, read)[0].text, '10')
  const long = collectRecentConversation([{ origin: 'user', input: '呀'.repeat(7000) + '尾' }], read)
  assert.equal(long[0].text.length, 6000)
  assert.ok(long[0].text.endsWith('尾'))
  const prompt = buildInstructions({ nowMs: 0, timeZone: 'Asia/Shanghai', recent, persona: '我的人设', memo: '待办 A', summary: '任务 B' })
  for (const part of ['我的人设', '挂断后', '用户（语音）：喂', '待办 A', '任务 B', 'Asia/Shanghai', '简体中文', '上网', '查天气', 'work_create', '自动调度'])
    assert.ok(prompt.includes(part))
  assert.ok(!prompt.includes('只用本轮提供的工具'))
  assert.match(formatNow(0, 'wrong'), /UTC/)
})
describe('回声统计', () => {
  it('用户轮次被上一句助手的话包含算回声；没有汉字算外语', () => {
    const turns = [
      { role: 'assistant', text: '在的，随时为您服务。' },
      { role: 'user', text: '在的。' },
      { role: 'assistant', text: 'Entendido.' },
      { role: 'user', text: 'Vem a tema.' },
      { role: 'user', text: '查一下内存' },
    ]
    assert.deepEqual(echoStats(turns), { echoTurns: 1, foreignTurns: 1 })
    assert.deepEqual(echoStats([]), { echoTurns: 0, foreignTurns: 0 })
  })
})
